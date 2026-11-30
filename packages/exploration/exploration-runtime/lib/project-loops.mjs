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

const WORKER_FALLBACK_IDLE_MS = 12_000;
const PLANNER_FALLBACK_IDLE_MS = 15_000;
const ERROR_BACKOFF_MS = 1_500;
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
  let stopped = false;

  const waitOrSleep = (role, ms) => (typeof service.waitWake === "function"
    ? service.waitWake(projectId, role, ms)
    : sleep(ms));

  /** worker 协程：持续认领 attempt 待办；领不到就挂起等待 WakeHub 唤醒或低频兜底。 */
  function startWorkerLoop(index) {
    void (async () => {
      const name = `work#${index + 1}`;
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role: "worker", name,
          });
          if (!handled && !stopped) await waitOrSleep("worker", WORKER_FALLBACK_IDLE_MS);
        } catch (error) {
          log.warn?.(`exploration-loops: ${name} 异常：${error?.message ?? String(error)}`);
          if (!stopped) await sleep(ERROR_BACKOFF_MS);
        }
      }
    })();
  }

  /** planner 协程：处理规划/汇报/意图；由 WakeHub 毫秒唤醒或 15s 兜底。 */
  function startPlannerLoop() {
    void (async () => {
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role: "planner", name: "planner",
          });
          if (!handled && !stopped) await waitOrSleep("planner", PLANNER_FALLBACK_IDLE_MS);
        } catch (error) {
          log.warn?.(`exploration-loops: planner 异常：${error?.message ?? String(error)}`);
          if (!stopped) await sleep(ERROR_BACKOFF_MS);
        }
      }
    })();
  }

  /**
   * 单例角色协程（reporter / verifier）。
   */
  function startRoleLoop(role, idleMs) {
    void (async () => {
      while (!stopped) {
        try {
          const handled = await driver.driveOne(projectId, ownerGeneration, {
            role, name: role,
          });
          if (!handled && !stopped) await waitOrSleep(role, idleMs);
        } catch (error) {
          log.warn?.(`exploration-loops: ${role} 异常：${error?.message ?? String(error)}`);
          if (!stopped) await sleep(ERROR_BACKOFF_MS);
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
  startRoleLoop("reporter", PLANNER_FALLBACK_IDLE_MS);
  startRoleLoop("verifier", PLANNER_FALLBACK_IDLE_MS);

  return {
    /** 停止全部协程（唤醒所有等待中的协程使其立即看到 stopped 退出）。 */
    stop() {
      stopped = true;
      clearInterval(renewTimer);
      service.notifyWake?.(projectId);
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
