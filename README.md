# Sorne

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（Cordis 全插件宿主）构建的**工程化多 Agent 自主渗透测试工作台**。

Sorne 不是简单的「单 Agent 套壳调工具」，而是将 **确定性调度引擎、强授权网关、结构化渗透知识图谱（PTT 意图树 / 资产树 / 证据链 / 共享凭据池）与发现-复验分离流水线** 结合在一起，面向授权 Web 与应用层渗透测试提供可审计、可断点恢复、可人工核验的完整闭环。

> **合规与安全声明**：本项目仅用于**已获得明确书面授权**的安全评估、靶场研究与内部防御演练。严禁对任何未授权目标发起探测或利用；使用前请务必在工作台正确配置授权范围（`allow / deny`）。

---

## 核心特性

- **六角色异步协同流水线**
  - `main`：人机对话操舵接口，响应用户补充需求与约束。
  - `goals`：把测试需求与边界拆解为明确交付目标与禁测约束。
  - `planner`（单飞常驻）：读取 PTT 意图树、资产树、覆盖缺口（`coverage_gap`）与 Worker 汇报，产出带依据（`basis_refs`）的高优探索意图。
  - `worker × N`（1–16 并发槽位）：持租约（`lease` + 单调 `fencing_token`）经安全网关执行 HTTP / 命令探测，写回资产、原始抓包、观察、凭据与候选漏洞。
  - `verifier`（独立 PoC 复验者）：在干净上下文里独立重放 PoC；复现确凿则清除待复核标记，无法复现/误报则自动推翻为 `falsified`。
  - `reporter`：拉取完整证据与关联上下文，输出面向安全与研发工程师的结构化 Markdown 修复报告。
- **授权范围与执行权硬门控**
  - 支持 URL、域名、IP、CIDR 与路径前缀级的 `allow / deny` 规则，所有 `http_request` 与 `bash` 动作在执行前强制校验，越界直接拦截（`SCOPE_DENIED`）。
  - 执行租约、单意图派发上限与交付物证明（`deliverables_proof`）协同防止僵尸任务重复发包和空口宣称完成。
- **共享凭据 / 有效会话池（一等公民 + 可视化）**
  - 项目级持久化存储 `Cookie / Bearer / Header / Basic / 账号`，跨 Worker 与 Verifier 自动共享。
  - `http_request(credential_id=...)` 自动按**同源主机校验**注入认证头（跨主机拒绝、过期/撤销拒绝，落库自动脱敏）。
  - 前端提供「凭据池」标签页，支持概览统计、脱敏预览、按需查看明文、一键复制、状态流转（有效 / 过期 / 撤销）与手工录入。
- **因果发现链与攻击链主干导图**
  - 统一「旧 → 新（因 → 果）」有向因果图，自动补齐 `Intent --produced--> Observation` 与 `basis_refs → Intent` 边，在「导图 → 攻击链主干」和「结果 → 发现路径」中横向还原完整多跳串联链路。
- **分层降噪资产树**
  - 按 `主机 → 产品 → 版本 / 线上技术栈 / 按 URL 目录分组的入口` 自动建模，将白盒源码/仓库线索单独分区为「源码 / 情报参考」。
  - 节点直接聚合**已确认漏洞数**与**主机活跃凭据数**，支持 `全部 / 有漏洞 / 线上攻击面 / 源码参考` 一键筛选。
- **原始 HTTP 请求与响应查看器**
  - 所有 HTTP 抓包原文按 SHA-256 落盘为不可变 Blob；漏洞详情页提供「查看原始响应」一键跳转，支持切换**原始响应体 / 响应头 / 原始请求**，自动识别并解码 `GBK / GB2312 / GB18030 / UTF-8`，内置 JSON 格式化与复制。

---

## 系统架构与五阶段实战闭环

```text
用户需求 / 授权范围 ──▶ main / goals（边界与目标拆解）
                             │
                             ▼
                     planner（单飞常驻）
           读取 PTT 意图树 + 资产树 + 覆盖缺口 + 凭据池
                             │  按优先级派发带依据的 Intent
                             ▼
                  worker × N（1–16 并发槽位）
           持租约经 gateway.mjs 范围网关执行探测与利用
           沉淀：资产树 / 原始抓包 / 观察 / 凭据池 / 漏洞
                    │                        │
                    ▼                        ▼
        verifier（独立 PoC 复验）    reporter（结构化报告）
        干净上下文重放，去伪存真      面向研发输出复现与修复方案
```

1. **阶段 1 · 明确边界与资产画像**：建项自动解析授权范围写入 `scope` 规则，探测结果沉淀为分层资产树，静止后自动巡检未覆盖分支（`coverage_gap`）。
2. **阶段 2 · 攻击面优先级排序**：`planner` 按优先级调度——先打凭据/配置泄露与匿名越权破局，再打已识别产品/框架高危 CVE，最后深挖核心业务功能点。
3. **阶段 3 · 单点突破与漏洞串联**：登录态写入共享凭据池供全项目复用，前序观察通过 `basis_refs` 催生后续深化意图，形成一环套一环的多跳攻击链。
4. **阶段 4 · 独立复验闭环**：Worker 报洞初始落 `confirmed + review='pending'`，独立 `verifier` 重放 PoC 确认后置 `review='clear'`，误报自动推翻为 `falsified`。
5. **阶段 5 · 复盘输出与证据核验**：`reporter` 生成带顶部元信息表与修复判据的精炼报告；前端在「结果」详情页同时打通**发现路径导图 + 完整报告 + 原始 HTTP 报文查看器**，支持一键导出 JSON。

---

## 核心代码目录

```text
packages/
├── exploration/
│   ├── exploration-domain/    # SQLite 持久事实库（41 个迁移）、记录/资产/凭据/验证状态机与测试
│   ├── exploration-runtime/   # 确定性调度器、常驻协程、角色驱动、安全网关、HTTP API 与提示词
│   └── project-workspace/     # Web 工作台前端（动态/导图/资产/需求/结果/凭据池/授权范围/设置）
├── client/ui-sidebar/         # 侧栏项目导航（ProjectNav）
└── bundle/web-app/            # Web 应用装配与 exploration 预设补丁
```

---

## 快速开始

### 环境要求

- Node.js `>= 24.9`
- pnpm（启用 workspaces）

### 安装与启动

```sh
git clone -b feat/dsh-exploration https://github.com/feifei-gongzhu/Sorne.git
cd Sorne
pnpm install
pnpm --filter @deepseek-ai/dsh-client-project-workspace run bundle
node --import tsx/esm apps/cli/src/bin.ts web --port 3080
```

启动后访问终端输出的地址（例如 `http://127.0.0.1:3080/?token=...`）：

1. 在右上角 **设置 → 模型** 中配置 OpenAI 兼容通道（Base URL、API Key 与各角色模型；`verifier` 未单独配置时默认复用 `worker` 模型）；
2. 在左侧栏点击 **新建项目**，填写目标说明、授权范围（URL / 域名 / IP / CIDR）、交付要求；
3. 系统会自动建项、生成授权规则并开始规划与执行，可在 **动态 / 导图 / 资产 / 结果 / 凭据池** 实时观测并随时暂停、恢复或补充要求。

---

## 常用开发与验证命令

```sh
# 域层与运行时单元测试
node --test packages/exploration/exploration-domain/test/*.test.mjs \
            packages/exploration/exploration-runtime/test/*.test.mjs

# 前端工作台类型检查、单测与打包
pnpm exec tsc -p packages/exploration/project-workspace/tsconfig.json --noEmit
pnpm exec vitest run packages/exploration/project-workspace/tests/
node --test packages/exploration/project-workspace/tests/timeline.test.mjs
pnpm --filter @deepseek-ai/dsh-client-project-workspace run bundle

# 全仓类型检查
pnpm run typecheck
```

---

## 致谢

本项目基于开源项目 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Cordis 插件架构构建，并保留原有上游文档与基础组件以供参考。
