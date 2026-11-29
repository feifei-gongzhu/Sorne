---
kind: library
---

# @deepseek-ai/exploration-runtime

## Summary

The cordis plugin that puts the Sorne exploration domain behind the native harness surfaces. It opens the exploration-domain controlled store over an injected data directory (`config.dataDir` override, default `<dshHomePath>/exploration`), mounts the `exploration` service on the host context, routes every tool call inside a bound project session — root, MCP, and nested PTC — through the business tool gateway on `tools/pre-execute` (settling on `tools/result`), and ships the four Sorne role presets (planner/orchestrator/worker/verifier) as agent presets whose role plugins apply the role prompt, tool catalog, and restrictions to joining agents.

## Service API

The plugin provides `ctx.exploration`:

- `bind(agent, { projectId, actor, role, attemptId?, fencingToken? })` / `unbind(agent)` / `bindingOf(agent)` / `setAttempt(agent, { attemptId, fencingToken })` — the dsh Agent → business project session binding. Each bind issues the domain session via exploration-domain `issueSession` (process-internal channel; `project_id`/`actor`/`role` come from the binding, per §11.1). A binding with an attempt id is attempt mode (full gateway registration); without one it is project mode (scope gate only).
- `ready` / `close()` — open (migrations 0001–0014 apply inside the first handle) and close the controlled store. `mountedRoles()` reports which role plugins mounted.
- `createScheduler()` projects pending user messages, plans, attempts, intents, verification jobs, and unhandled Worker reports into durable role work items. Worker reports use their own `worker_report:<id>` run reference, so a recent coordination run for the same intent cannot delay delivery to the Orchestrator; only a persisted `handle_report` action changes the report's handling status. Once a work wave has no active attempts, runnable intents, unhandled reports, or active plan, the scheduler also emits `coverage_gap` work for an unshelved product, version, entry, component, or technology child that no intent has ever targeted, plus an isolated root host or service with no children. Historical `targets` relations count as prior coverage, and a shelving decision suppresses the branch only until newer descendant activity appears. The Orchestrator then either requests a targeted plan or records an asset-branch shelving decision; the scheduler never chooses the exploration direction itself.
- `catalog` — the role catalog: role → tool-name lists (from the Sorne role files), the wired entries, and `ROLE_ORIGINS` (the `exploration-*` business-record run tags; role sessions carry no session-header origin — the session layer only accepts `'subagent'`/undefined — so the role identity rides the `agentPreset` header field).
- `domain` — pass-through calls into exploration-domain (`toolGateway`, `reportProgress`, `dispatchAttempt`, `evaluateTarget`, `createProject`, `getProjectScope`, `getRecord`, `sweepExecutionState`); semantics come from the domain modules verbatim.
- `restrictNetworkTools(agentCtx)` — deny `web_fetch`/`web_search` on an agent- or preset-scoped context via `tools.restrict({ deny })`, filtered to currently registered names; the gateway deny below remains the enforcement guarantee.

## Tool gateway

The plugin registers one `tools/pre-execute` listener (prepended, ahead of extensible policy) and one `tools/result` listener:

- Unbound agents pass through untouched. Bound agents deny `web_fetch`/`web_search` outright (the native side has no network sandbox, approval, or domain authorization), then either run the scope gate (project mode) or register and start a tool call through exploration-domain `toolGateway` (attempt mode: scope, prerequisites, lease, fencing token, unknown-retry guard, concurrency cap, budget). Domain errors keep their §20.1 codes (`SCOPE_DENIED`, `SCOPE_UNRESOLVED`, `LEASE_EXPIRED`, …) as structured deny info.
- Settlement maps the final result: success → `complete succeeded` with touched targets; `ABORTED` → `mark_unknown`; `ABORTED_BEFORE_DISPATCH` → `cancel`; any other failure → `complete failed` with the failure message. A start-stage rejection cancels the planned row before denying.

## Role presets

The four role presets are declared in the web-app bundle (`presets/exploration.patch.yml`, where the agent-preset registry lives); the runtime row mounts in the dsh-base bundle. Each preset (`exploration-planner`, `exploration-orchestrator`, `exploration-worker`, `exploration-verifier`) mounts one role plugin (the package's `role-*` subpath export) that applies on the preset scope and gives joining agents:

- the role prompt, registered under `deployment:persona-prefix` — the slot an agent preset shadows the deployment persona with (system-prompt index.ts:191-195; child-agent.ts:211-216 same pattern);
- the role's wired business tools via `ctx.tools.register(definition, { when })`, gated to bound agents (`requiresAttempt` entries to attempt mode);
- `web_fetch`/`web_search` and, when registered, the subagent delegation tools denied on the scope.

Role sessions are created WITHOUT a session-header `origin` — the session layer only accepts `'subagent'`/undefined (session index.ts:126-127), so the role identity rides the `agentPreset` header field (`exploration-*` preset id) and `ROLE_ORIGINS` tags business-side records; no role session ever carries `origin: 'subagent'`, which the session API refuses to reuse (session-controller agent.ts:305-311).

## Configuration

- `dataDir` — explicit data directory override. Default `<dshHomePath>/exploration` via the app-boot-provided `dshHomePath` injection; the plugin throws instead of falling back to environment variables or a home directory.
- `coverageGapCooldownMs` — minimum delay before an unresolved or planning-requested asset coverage gap may wake the Orchestrator again. The shipped product composition sets six hours. A `coverage.gap_handled` feed event records every completed gap review and supplies the cooldown timestamp.

## Model Experience

### Role prompts and the business tool catalog

#### What the model sees

An agent joining one of the four exploration presets sees that role's prompt in place of the deployment persona (the Sorne planner/orchestrator/worker/verifier system prompts, verbatim from the Sorne role files) plus that role's wired business tools as ordinary tool schemas — the shared read family (`read_record`, `read_open`, `read_children`, `read_search`, `read_follow`, `read_parent`, `read_evidence_slice`, `bookmark_save`, `bookmark_read`), the role's submission tools (`submit_plan`, `submit_decision`, `submit_findings`, `submit_result`), and the role's recording/scheduling tools — 12–18 schemas per role depending on role. Agents without a project binding pass the `when` gate and see none of them, and the gateway replaces blocked calls with one fixed sentence carrying the project id, the role, and the tool name or the domain error message, so only binding-dependent identifiers vary inside stable sentence frames.

#### Token effect

Zero-direct for agents that do not join an exploration preset: the plugin contributes no global prompt section, and unbound agents fail the `when` gate. A preset agent carries its role prompt (replacing the persona prefix, not adding to it) plus its role's tool schemas (name, description, small argument schema per call listing) and at most one fixed denial sentence per blocked call; successful business results return the domain receipt as indented JSON, whose size follows the record it describes.

#### KV Cache effect

Each role's tool set is registered once when its preset activates and stays prefix-stable across the steps of every agent joining that preset; the role prompt shadows only the persona-prefix section, so the rest of the assembled system prompt keeps its order. Denial texts and tool results are per-call content that appends to the transcript without replacing earlier request tokens; nothing in this package mutates or removes previously sent prefix content.

## Known Limitations and Deferred Work

- **Collection-execution tools not wired** — the Sorne worker's probe machinery (`http_request` with `executeHttpProbe`, `store_evidence` with the probe cache and auto evidence fixing, `extract_from_evidence`) stays catalog data (`DEFERRED_TOOLS`); the native collection-execution segment owns it. The prompts keep those references in adapted wording where the original named the transition-layer tools.
- **`report_progress` completion review not wired** — the wired entry calls exploration-domain `reportProgress` only; the deliverables-proof completion review lives in the Sorne worker loop and follows with the native run layer.
- **Run-level supply machinery not ported** — the role prompts reference the opening supply (`planner_view`, `orchestratorOverview`, verification job, intent `target_and_scope`); injecting those as opening context belongs to the native run layer. `submit_plan` derives its `input_boundary` from a `planner_view` snapshot taken at submit time, not from the opening view the plan was drafted against.
- **Preset mounting is web-app-scoped** — the role presets ship in the web-app bundle because the agent-preset registry only mounts there; CLI-only profiles get the gateway (base row) without the presets.
- **PTC root `run_code` rows are recorded as ordinary calls** — attempt-mode PTC sessions register the root `run_code` call itself through the gateway in addition to its nested dispatches; per-call accounting therefore counts the transport call alongside nested tool calls.
