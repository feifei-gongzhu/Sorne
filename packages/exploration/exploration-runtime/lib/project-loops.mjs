/**
 * 常驻协程驱动（对齐 ARTEX engine.go:763-767）。
 *
 * ARTEX 为每个任务启动 1 个 planner 协程 + N 个 worker 协程，各自无限循环：
 *   - plannerLoop：边沿通知 + 心跳唤醒 → 处理规划/汇报
 *   - workerLoop：领不到活就 800ms 后重试，永远独立于 planner
 * 因此单个慢角色（等模型 10 分钟）不会阻塞其他角色。
 *
 * 本模块实现同样的模型：每个项目启动
 *   1 个 planner 协程 + N 个 worker 协程（N = resource_policy.max_active_attempts）
 * 各自独立循环、独立等待、独立重试。确定性维护（所有权、入队、清扫）仍由
 * scheduler.tick 负责——两条路径职责分离，与 ARTEX 的 Engine 分工一致。
 */

const WORKER_IDLE_MS = 800;
const PLANNER_IDLE_MS = 2_000;
const OWNER_RENEW_MS = 60_000;

/**
 * 创建一个项目的常驻协程组。
 * @param {{
 *   service: object,
 *   driver: object,
 *   projectId: string,
 *   ownerGeneration: number,
 *   ownerId: string,
 *   slots: number,
 *   logger?: object,
 * }} input
 */
export function createProjectLoops({ service, driver, projectId, ownerGeneration, ownerId, slots, logger = null }) {
  const log = logger ?? service.pctx?.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
  // 单一停止标志：本组内所有协程（1 planner + N worker + reporter）共享同一个开关。
  // 原来每个协程各持一个 controller.cancel，但 cancel 只是把全局 stopped 置真，
  // 语义等价于 stop()，却让人误以为可以单独停某一个——已移除这层误导。
  let stopped = false;

  /** worker 协程：持续认领 attempt 待办；领不到就短暂休眠。 */
  function startWorkerLoop(index) {
    void (async () => {
      const name = `work#${index + 1}`;
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role: "worker", name,
          });
          // handled=false 表示这次没领到活：短暂休眠后重试（对齐 ARTEX 800ms）。
          if (!handled) await sleep(WORKER_IDLE_MS);
        } catch (error) {
          log.warn?.(`exploration-loops: ${name} 异常：${error?.message ?? String(error)}`);
          await sleep(WORKER_IDLE_MS);
        }
      }
    })();
  }

  /** planner 协程：处理规划/汇报/意图；节奏比 worker 慢，避免空转。 */
  function startPlannerLoop() {
    void (async () => {
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role: "planner", name: "planner",
          });
          if (!handled) await sleep(PLANNER_IDLE_MS);
        } catch (error) {
          log.warn?.(`exploration-loops: planner 异常：${error?.message ?? String(error)}`);
          await sleep(PLANNER_IDLE_MS);
        }
      }
    })();
  }

  /**
   * 单例角色协程（reporter / main）：这类待办低频（漏洞报告、人机接口消息），
   * 串行处理即可，但要保证「有待办就一定有人认领」——否则 reporter 的
   * report_request 会像此前那样永久挂在 pending 里。
   */
  function startRoleLoop(role, idleMs) {
    void (async () => {
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role, name: role,
          });
          if (!handled) await sleep(idleMs);
        } catch (error) {
          log.warn?.(`exploration-loops: ${role} 异常：${error?.message ?? String(error)}`);
          await sleep(idleMs);
        }
      }
    })();
  }

  /** 所有权续租：常驻协程可能跑很久，租约必须持续刷新。 */
  const renewTimer = setInterval(() => {
    void service.ready
      .then((store) => store.runSerial((db) => db
        .prepare(`UPDATE runtime_owners SET expires_at = ?
                   WHERE project_id = ? AND owner_id = ? AND generation = ?`)
        .run(new Date(Date.now() + 10 * 60_000).toISOString(), projectId, ownerId, ownerGeneration)))
      .catch(() => { /* 续租失败由 tick 重新评估 */ });
  }, OWNER_RENEW_MS);
  if (typeof renewTimer.unref === "function") renewTimer.unref();

  for (let i = 0; i < Math.max(1, slots); i += 1) startWorkerLoop(i);
  startPlannerLoop();
  // reporter 必须有自己的协程：报告的 report_request 待办此前没有任何角色认领，
  // 会一直挂在 pending（V-0013 从 08:43 挂到 09:50 无人处理）。
  // main 不在此列：它是人机接口，只在用户对话时唤起，不参与自动调度。
  startRoleLoop("reporter", PLANNER_IDLE_MS);
  startRoleLoop("verifier", PLANNER_IDLE_MS);

  return {
    /** 停止全部协程（等待在跑的 loop 看到 stopped 后自然退出）。 */
    stop() {
      stopped = true;
      clearInterval(renewTimer);
    },
  };
}

/** 可中断的休眠。 */
function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}
