# Workflows design

Architecture and structural enforcement model for `@jiafuei/opencode-workflows`. For installation and usage, see [README.md](README.md).

## Structural enforcement in the plugin

Rather than relying on model compliance with prose instructions, `WorkflowStore` (`workflow_store.ts`) enforces invariants transactionally in `bun:sqlite` (`BEGIN IMMEDIATE` transactions) and translates violations into structured `Tool.Error` responses carrying `code`, `allowedActions`, and a corrective `hint`:

- **Swarm mode (`swarm`)**: No stage cursors or gates. Workers run in a bounded pool up to `min(requestedConcurrency, pluginMaxConcurrency)` (`1`–`16`). Once all workers reach terminal states, the run settles to `completed`, `failed`, or `stopped`.
- **Teamwork mode (`start`)**: Ordered stages (`[plan, implement, verify, review]` by default, or custom `stages`) with explicit gates:
  - `dispatch`, `verify`, and `advance` only accept the active stage (`STAGE_MISMATCH` otherwise).
  - `advance` checks that no workers in the active stage are `pending`, `running`, or `failed`, that `completedWorkers >= minCompletedWorkers`, that `requireVerification` has a fresh passing `verify` record, and that `requireSummary` has a non-empty `summary` (`GATE_BLOCKED` otherwise).
  - Re-dispatching workers into a stage marks prior verifications in that stage `stale = 1` so verification must be re-run before advancing.
  - `advance` on the final stage rejects with `FINAL_STAGE` (directing `workflows.complete`); `complete` before the final stage rejects with `PREMATURE_COMPLETE`.

## Worker execution and steering

`WorkflowRunner` (`workflow_runner.ts`) schedules pending workers in a per-run concurrency pool:

- Each worker runs in its own session (`Workflow: <title>`) with metadata `{ workflowRunID, workflowWorkerID, workflowStageID? }`.
- Worker sessions inherit the parent session's `external_directory` and `deny` permission rules plus `{ action: "workflows", resource: "*", effect: "deny" }` to prevent recursive workflow spawning.
- Workers inherit the parent session's model (`worker.model ?? run.parentModel`) unless overridden.
- Steering (`action: "steer"`) records the instruction in SQLite, sends a live `delivery: "steer"` prompt to the active worker session when running, and delivers any remaining queued steering items as follow-up turns before completion.
- Transient provider/runtime failures use `retryDecision` (`RETRY_DELAYS_MS = [5s, 10s, 20s, 30s, 40s]`) with `abortableSleep`, while untyped `UnknownError` replies fail immediately.

## Startup recovery and lifecycle

- `store.recoverInterruptedRuns()` runs during plugin setup without blocking on agent or model catalog endpoints.
- Active `swarm` runs interrupted by a restart transition pending/running workers and the run to `stopped`.
- Active `teamwork` runs mark interrupted pending/running workers `failed` and pause the run so an operator or agent can inspect, skip (`skip_worker`), or dispatch replacements.
- `session.deleted` events stop non-terminal runs belonging to the deleted parent session and interrupt their active child sessions.

## Server and TUI RPC

`WorkflowsRpc` (`workflows_rpc.ts`) exposes `snapshot`, `getRun`, `control`, and `discard` methods plus `updated` and `removed` events. The TUI plugin (`tui.tsx`) waits for server activation via `ctx.client.plugin.list` and `plugin.updated` before fetching the initial snapshot, subscribes to location-scoped updates, and exposes valid controls and read-only worker transcripts.
