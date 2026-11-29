# Sorne

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（Cordis 全插件宿主）构建的**工程化多 Agent 自主渗透测试框架**。

Sorne 的核心设计目标是解决长程自主渗透中的两个根本难题：
1. **上下文失控与幻觉**：如何在数百轮探测、数千条 HTTP 抓包中保持有界、精准、可回溯的上下文，而不靠把聊天记录越塞越长；
2. **渗透执行不可控与高误报**：如何用确定性状态机、授权网关、共享会话池与独立复验闭环，把大模型推理约束在真实可核验的渗透工程流程里。

> **合规与安全声明**：本项目仅用于已获得明确书面授权的安全评估与内部防御演练，严禁对未授权目标执行探测或利用。

---

## 一、上下文处理架构（Context Engineering）

传统单 Agent 渗透方案往往把所有命令输出与 HTTP 响应不断追加到单一对话历史里，几十轮后上下文即被噪声淹没、早期关键线索被截断、跨任务状态互相污染。Sorne 在域层与运行时之间引入了一套**基于持久事实库的有界上下文引擎**：

### 1. 有界上下文信封（`context-envelope`）
- **历史不自动入模**：主群动态与全量抓包**不会**自动灌进 LLM 上下文；每次角色运行启动时，由 `buildContextEnvelope` 按 Token 预算与优先级现场组装一份有界信封：
  1. 授权边界与禁测约束（`deny` 在前、`allow` 次之、`hints` 在后）
  2. 当前目标、任务意图（`intent`）与前置依赖
  3. 关联依据（`basis_refs`）与最近状态变化（`change-log`）
  4. 未覆盖资产缺口（`coverage_gap`，仅面向 `planner`）
- **可解引用指针约定**：当某一段超出 Token 预算被裁剪时，信封**必须**记录省略原因并输出可解引用编号（`refs`），严禁只给模糊计数；模型需要细节时通过阅读工具按 ID 精准取回。

### 2. 分层记忆与按需主动阅读（Active Reading + Working Memory）
- **按需钻取工具族**：所有角色通过统一只读工具（`read_record` / `read_open` / `read_children` / `read_search` / `read_follow` / `read_parent` / `read_evidence_slice` / `read_blob` / `read_asset_tree`）按需读取记录与原始响应切片，并用 `bookmark_save / bookmark_read` 持久化阅读书签。
- **运行级工作记忆隔离（MemWalker 轨迹）**：每次阅读轨迹按 `runId` 隔离写入有界 `working_memory`（最近优先、超界截断并显式标注丢弃条数），运行结束自动释放，避免不同 `attempt` 之间串味。
- **规划待办跨唤醒保留**：`planner` 通过 `todo_write` 维护跨轮次规划清单，下次唤醒自动注入，防止重复派发已验证步骤。

### 3. PTT 意图树压缩与分支摘要（PTT + `branch_summaries`）
- **PTT（Penetration Testing Tree）分层投影**：将项目的目标、意图层级与锚点计数渲染为紧凑树状视图——`running` 状态置顶、已完成分支自动折叠；超预算时主动降级但保留各状态计数，不静默丢信息。
- **事件驱动的摘要失效**：当有新的观察、假设、事实或漏洞提交时，域层在同一事务内自动将受影响的 `branch_summaries` 标记为 `stale`，由 `planner` 按需刷新，避免每轮重扫全量历史记录。

### 4. 跨任务状态外置与上下文隔离
- **无状态 Worker + 持久黑板**：Worker 之间不共享聊天上下文，而是通过 SQLite 持久事实库共享结构化状态：
  - **资产树（`assets`）**：统一规范化产品族、版本、入口目录与线上技术栈；
  - **共享凭据 / 会话池（`project_credentials`）**：只向提示词注入脱敏摘要（`CRED-... | 权限 | 类型 | 目标站点`），**不向模型倾倒明文 Cookie/Token**；发包时由工具按 `credential_id` 同源自动注入；
  - **发现与复验隔离**：`verifier` 永远在全新干净上下文中启动，不继承发现者（`worker`）的对话推理偏见，仅依据不可变证据清单（`evidence_manifest`）独立重放 PoC。

---

## 二、渗透测试基础框架（Pentest Framework）

### 1. 确定性内核与大模型解耦

系统分为三层，**确定性调度与安全门控完全不依赖大模型**：
- **域层（`packages/exploration/exploration-domain`）**：SQLite 持久事实库（41 个单调迁移），所有状态变更走 `runSerial` 串行事务 + 幂等提交（`submissions`）+ 同事务 `outbox` 事件流；HTTP 抓包原文按 SHA-256 落盘为不可变 `blobs`。
- **运行时（`packages/exploration/exploration-runtime`）**：确定性调度器（`scheduler.mjs` + `project-loops.mjs` 常驻协程 + `runtime_owners` generation CAS 所有权租约）驱动各角色；模型异常（429/5xx/超时）走独立配置级指数退避，绝不误标成功或触发重试风暴。
- **可视化工作台（`packages/exploration/project-workspace`）**：提供 `动态 / 导图 / 资产 / 需求 / 结果 / 凭据池 / 授权范围` 七大视图，支持人工操舵与原始报文验收。

### 2. 六角色异步流水线

```text
用户需求 / 授权范围 ──▶ main（人机操舵）/ goals（目标与约束拆解）
                             │
                             ▼
                     planner（单飞常驻）
        读 PTT 意图树 + 资产树 + 覆盖缺口 + 共享凭据池 + Worker 汇报
                             │  按优先级派发带 basis_refs 的 Intent
                             ▼
                  worker × N（1–16 并发槽位）
          持租约(lease + fencing_token) 经 gateway.mjs 发包/执行
          写回：资产 + 原始抓包(SHA-256) + 观察 + 凭据池 + 候选漏洞
                    │                        │
                    ▼                        ▼
        verifier（独立 PoC 复验）    reporter（结构化报告）
        干净上下文重放，去伪存真      面向研发输出复现与修复方案
```

### 3. 五阶段实战闭环

1. **阶段 1 · 明确边界与资产画像**：建项自动提取 URL / 域名 / IP / CIDR 生成 `scope` 规则（`allow / deny`）；Worker 探测结果沉淀为分层资产树（`主机 → 产品 → 版本 / 线上技术栈 / 按 URL 目录分组入口`），白盒源码/仓库情报单独分区；波次静止后自动巡检未覆盖分支（`coverage_gap`）。
2. **阶段 2 · 攻击面优先级排序**：`planner` 基于 PTT 与资产树按优先级调度（高优先打凭据/配置泄露与匿名越权，其次已识别组件/框架高危 CVE，最后深挖核心业务逻辑与越权），调度器按 `priority DESC, created_seq` 派发并对单条意图设硬上限，防止低价值意图占满队首。
3. **阶段 3 · 单点突破与漏洞串联（Chaining）**：任一 Worker 获取有效登录态后通过 `save_credential` 写入项目共享凭据池，后续 Worker 与 Verifier 直接通过 `http_request(credential_id=...)` 同源复用；前序观察经 `basis_refs` 催生新一轮深化意图，形成多跳组合攻击链，并在「导图 → 攻击链主干」与「结果 → 发现路径」中横向还原完整因果链路（`线索 → 催生意图 → 产出观察 → 支撑漏洞`）。
4. **阶段 4 · 独立 PoC 自动化复验**：Worker 上报漏洞强制同批附带观察证据，初始落 `confirmed + review='pending'`；调度器自动创建 `verification_jobs` 派发给独立 `verifier` 重放 PoC——稳定复现则清除 `review='clear'`，无法复现/误报则自动 `overturn` 推翻为 `falsified`。
5. **阶段 5 · 复盘输出与原始证据核验**：`reporter` 按固定顶部元信息表与 5 节结构生成面向研发的精炼修复报告；前端「结果 → 漏洞详情」同时提供**多跳发现路径导图 + 完整报告 + 原始 HTTP 请求/响应查看器**（自动校验 SHA-256、自动识别解码 GBK/UTF-8、支持 JSON 格式化与一键导出）。

### 4. 核心工程与安全护栏

- **强授权范围网关（`gateway.mjs` + `scope.mjs`）**：发包与命令执行前逐跳校验目标主机、CIDR 与路径前缀，缺目标或越界默认拒绝（fail-closed）。
- **租约与隔离令牌（`lease` + `fencing_token`）**：过期或被取消的 Worker 失去工具写权限，防止僵尸运行污染状态。
- **交付物证明（`deliverables_proof`）**：声明了交付物的意图在宣告完成时必须提交可核验的真实记录 ID，阻断模型虚报完成。
- **同源凭据隔离与脱敏**：共享凭据按 `target_origin` 主机绑定，跨主机注入直接抛出 `SCOPE_DENIED`，请求落库与日志回显自动脱敏。

---

## 三、核心目录与快速启动

```text
packages/
├── exploration/
│   ├── exploration-domain/    # SQLite 持久事实库（41 迁移）、上下文信封、PTT、资产树、凭据池、验证事务
│   ├── exploration-runtime/   # 确定性调度器、角色协程、安全网关、因果图与 HTTP API、角色提示词
│   └── project-workspace/     # Web 工作台前端（动态 / 导图 / 资产 / 需求 / 结果 / 凭据池 / 授权范围）
├── client/ui-sidebar/         # 侧栏项目导航
└── bundle/web-app/            # Web 装配与 exploration 预设
```

### 运行（Node.js `>= 24.9` + pnpm）

```sh
git clone -b feat/dsh-exploration https://github.com/feifei-gongzhu/Sorne.git
cd Sorne
pnpm install
pnpm --filter @deepseek-ai/dsh-client-project-workspace run bundle
node --import tsx/esm apps/cli/src/bin.ts web --port 3080
```

### 常用验证命令

```sh
# 域层 + 运行时单测（含凭据池、独立复验、因果图、范围网关、上下文信封与 PTT）
node --test packages/exploration/exploration-domain/test/*.test.mjs \
            packages/exploration/exploration-runtime/test/*.test.mjs

# 前端类型检查、单测与打包
pnpm exec tsc -p packages/exploration/project-workspace/tsconfig.json --noEmit
pnpm exec vitest run packages/exploration/project-workspace/tests/
node --test packages/exploration/project-workspace/tests/timeline.test.mjs
pnpm --filter @deepseek-ai/dsh-client-project-workspace run bundle
```
