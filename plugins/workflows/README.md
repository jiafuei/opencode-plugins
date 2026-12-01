# OpenCode Workflows

Parallel `/swarm` fan-outs and staged `/teamwork` workflows for OpenCode, exposed as a Code Mode `workflows` namespace with plugin-enforced stage gates, SQLite persistence, an embedded `workflows` skill, slash commands, and a `/workflows` TUI inspector.

## Install

```sh
opencode plugin add @jiafuei/opencode-workflows
```

To customize plugin options, edit the entry in `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "@jiafuei/opencode-workflows",
      "options": {
        "maxConcurrency": 4
      }
    }
  ]
}
```

Restart OpenCode after installation or option changes.

| Option | Default | Purpose |
| --- | --- | --- |
| `maxConcurrency` (`max_concurrency`) | `4` | Maximum concurrent worker sessions per run (`1`–`16`) |
| `dbPath` (`db_path`) | Project data dir | Optional custom SQLite database file path |
| `storageDir` (`storage_dir`) | Project data dir | Optional directory for `workflows.sqlite` |

## Two workflow modes

- **`/swarm <request>`**: Runs independent tasks in parallel worker sessions via `workflows.swarm`, respecting bounded concurrency without stage gates.
- **`/teamwork <request>`**: Drives a goal through ordered stages (`plan -> implement -> verify -> review` by default, or custom `stages`) via `workflows.start`, `workflows.dispatch`, `workflows.verify`, `workflows.advance`, and `workflows.complete`. The plugin enforces stage order, active-stage dispatch, minimum completed workers, fresh passing verification, and non-empty summaries.

## Code Mode tools (`workflows` namespace)

All 9 tools register with `codemode: true` under the `workflows` namespace (`swarm` and `start` are pinned):

| Tool | Purpose |
| --- | --- |
| `workflows.swarm` | Create and run parallel tasks (`wait` defaults to `true`) |
| `workflows.start` | Start a staged teamwork run (default `[plan, implement, verify, review]` or custom `stages`) |
| `workflows.dispatch` | Add worker tasks to a running swarm or the active teamwork stage |
| `workflows.wait` | Wait for all or selected `workerIDs` with optional `timeoutMs` |
| `workflows.verify` | Record a verification check (`command`, `passed`, `output`) on the active stage |
| `workflows.advance` | Validate active-stage gates and advance to the next stage |
| `workflows.complete` | Validate final-stage gates and mark the teamwork run completed |
| `workflows.control` | Control a run or worker (`pause`, `resume`, `stop`, `steer`, `skip_worker`) |
| `workflows.status` | Inspect one run (`runID`) or list recent runs |

Use `opencode.models()` in Code Mode before specifying a custom `model` (`{ providerID, modelID, variant? }`) on any task. An embedded `workflows` skill (registered via `ctx.skill.transform`) provides runnable examples for both flows.

## Dashboard (`/workflows`)

Open `/workflows` in the TUI to inspect active and past runs:

- **Tree**: Runs, teamwork stages, and workers (status, agent/model, elapsed time, token total).
- **Tabs (`1`–`4`)**: `Activity`, `Prompt`, `Output`, `Gates`.
- **Keys**: arrows select, `Enter` opens inspector or transcript, `Tab` switches narrow panes, `c` opens valid controls (`pause`, `resume`, `stop`, `steer`, `skip_worker`, confirmed `discard`), `s` steers a running worker, `t` opens the read-only worker session transcript, `q`/Escape returns.

## Recovery & storage

- Run, stage, worker, verification, and event state is stored in `${XDG_DATA_HOME:-~/.local/share}/opencode/workflows/<project-key>/workflows.sqlite` using `bun:sqlite` WAL mode.
- On server startup, interrupted `swarm` runs settle to `stopped` (or finalize if paused with no active workers), and interrupted `teamwork` runs mark in-flight workers `failed` and pause the run so it can be inspected or resumed.
- Deleting a parent session interrupts its active workers and stops its non-terminal runs.

See [DESIGN.md](DESIGN.md) for the state machine, gate rules, and RPC contract.
