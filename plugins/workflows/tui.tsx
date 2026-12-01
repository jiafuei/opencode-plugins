/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import type { Destination, Route } from "@opencode/plugin/tui/context";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, Show } from "solid-js";
import {
  canDiscardRun,
  isRunTerminal,
  type ControlAction,
  type RunDetailView,
  type StageView,
  type WorkerView,
} from "./workflow_shared.ts";
import { WorkflowsRpc } from "./workflows_rpc.ts";

type InspectorSelection = { runID: string; kind: "run" | "stage" | "worker"; id: string };

type ControlOption = {
  action: ControlAction | "discard";
  title: string;
  description: string;
  workerID?: string;
};

const INSPECTOR_TABS = ["Activity", "Prompt", "Output", "Gates"] as const;
type InspectorTab = (typeof INSPECTOR_TABS)[number];

function compareRuns(left: RunDetailView, right: RunDetailView): number {
  return right.createdAt - left.createdAt || left.runID.localeCompare(right.runID);
}

export function promptFooterRun(runs: readonly RunDetailView[]): RunDetailView | undefined {
  return runs.find((run) => run.status === "running") ?? runs.find((run) => run.status === "paused");
}

function formatFooterLabel(run: RunDetailView): string {
  if (run.mode === "teamwork" && run.totalStages > 0) {
    const stageNum =
      run.stageIndex !== undefined
        ? run.stageIndex + 1
        : run.currentStage
          ? run.currentStage.index + 1
          : run.stages.filter((stage) => stage.status === "completed").length;
    const stageTitle = run.currentStage?.title ?? run.currentStageTitle;
    return `${run.mode} · stage ${stageNum}/${run.totalStages}${stageTitle ? ` (${stageTitle})` : ""} · ${run.status}`;
  }
  const done = run.workerCounts.completed + run.workerCounts.skipped;
  return `${run.mode} · ${done}/${run.workerCounts.total} workers · ${run.status}`;
}

export function availableControls(run: RunDetailView, worker?: WorkerView): ControlOption[] {
  const options: ControlOption[] = [];
  const targetWorker = worker ? run.workers.find((item) => item.workerID === worker.workerID) : undefined;

  if (run.status === "running") {
    options.push({
      action: "pause",
      title: `Pause: ${run.goal}`,
      description: "Pause the workflow run and prevent further scheduling until resumed.",
    });
  }
  if (run.status === "paused") {
    options.push({
      action: "resume",
      title: `Resume: ${run.goal}`,
      description: "Resume the paused workflow run.",
    });
  }
  if (!isRunTerminal(run.status)) {
    options.push({
      action: "stop",
      title: `Stop: ${run.goal}`,
      description: "Stop the workflow run and interrupt active workers.",
    });
  }
  if (run.status === "running" && targetWorker?.status === "running") {
    options.push({
      action: "steer",
      title: `Steer: ${targetWorker.title}`,
      description: "Deliver steering guidance to this running worker at the next safe boundary.",
      workerID: targetWorker.workerID,
    });
  }
  if (
    !isRunTerminal(run.status) &&
    run.mode === "teamwork" &&
    run.currentStageID &&
    targetWorker?.status === "failed" &&
    targetWorker.stageID === run.currentStageID
  ) {
    options.push({
      action: "skip_worker",
      title: `Skip failed worker: ${targetWorker.title}`,
      description: "Mark this failed worker skipped so the active stage can proceed.",
      workerID: targetWorker.workerID,
    });
  }
  if (canDiscardRun(run.status)) {
    options.push({
      action: "discard",
      title: `Discard: ${run.goal}`,
      description: "Permanently delete this terminal workflow run's stored state (requires confirmation).",
    });
  }
  return options;
}

function transcriptSelection(
  runs: readonly RunDetailView[],
  params?: Record<string, unknown>,
): { run: RunDetailView; worker: WorkerView } | undefined {
  if (!params || typeof params.runID !== "string" || typeof params.workerID !== "string") return undefined;
  const run = runs.find((item) => item.runID === params.runID);
  const worker = run?.workers.find((item) => item.workerID === params.workerID);
  return run && worker?.sessionID ? { run, worker } : undefined;
}

function elapsed(worker: WorkerView): string {
  if (!worker.startedAt) return "-";
  const seconds = Math.max(0, Math.floor(((worker.endedAt ?? Date.now()) - worker.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function formatModel(model?: WorkerView["model"]): string {
  if (!model) return "parent model";
  return `${model.providerID}/${model.modelID}${model.variant ? ` (${model.variant})` : ""}`;
}

function formatInspectorText(
  run: RunDetailView | undefined,
  stage: StageView | undefined,
  worker: WorkerView | undefined,
  tab: InspectorTab,
): string {
  if (!run) return "No selection";

  if (worker) {
    if (tab === "Prompt") return worker.prompt;
    if (tab === "Output") {
      return worker.output ?? (worker.error ? `Error: ${worker.error}` : "No output yet");
    }
    if (tab === "Gates") {
      return run.mode === "swarm"
        ? "Swarm runs do not use stage gates."
        : formatGatesSection(run, run.stages.find((item) => item.id === worker.stageID));
    }
    const steeringLines = worker.steering.length
      ? `\n\nSteering:\n${worker.steering.map((item) => `- [${item.status}] ${item.text}`).join("\n")}`
      : "";
    const tokenLine = worker.tokens
      ? `${worker.tokens.total} (in ${worker.tokens.input}, out ${worker.tokens.output}, reasoning ${worker.tokens.reasoning}, cache read ${worker.tokens.cacheRead}, write ${worker.tokens.cacheWrite})`
      : "0";
    return [
      `Worker: ${worker.title} (${worker.workerID})`,
      `Status: ${worker.status}`,
      worker.role ? `Role: ${worker.role}` : undefined,
      `Activity: ${worker.activity ?? worker.status}`,
      `Agent: ${worker.agent}`,
      `Model: ${formatModel(worker.model)}`,
      `Session: ${worker.sessionID ?? "not started"}`,
      `Elapsed: ${elapsed(worker)}`,
      `Tokens: ${tokenLine}`,
      worker.error ? `Error: ${worker.error}` : undefined,
    ]
      .filter(Boolean)
      .join("\n") + steeringLines;
  }

  if (stage) {
    const stageWorkers = run.workers.filter((item) => item.stageID === stage.id);
    if (tab === "Prompt") {
      if (!stageWorkers.length) return `Stage ${stage.title}\n\nNo workers dispatched in this stage yet.`;
      return stageWorkers.map((item) => `## ${item.title} (${item.workerID})\n${item.prompt}`).join("\n\n");
    }
    if (tab === "Output") {
      const parts: string[] = [];
      if (stage.summary) parts.push(`Stage Summary:\n${stage.summary}`);
      for (const item of stageWorkers) {
        if (item.output) parts.push(`## ${item.title}\n${item.output}`);
        else if (item.error) parts.push(`## ${item.title} (error)\n${item.error}`);
      }
      return parts.join("\n\n") || "No output for this stage yet";
    }
    if (tab === "Gates") return formatGatesSection(run, stage);
    const workerSummary = stageWorkers.length
      ? stageWorkers.map((item) => `- [${item.status}] ${item.title}: ${item.activity ?? item.status}`).join("\n")
      : "No workers in this stage.";
    return [
      `Stage: ${stage.title} (${stage.id})`,
      `Kind: ${stage.kind}`,
      `Status: ${stage.status}`,
      stage.summary ? `Summary: ${stage.summary}` : undefined,
      "",
      "Workers:",
      workerSummary,
    ]
      .filter((line) => line !== undefined)
      .join("\n");
  }

  if (tab === "Prompt") {
    const workersSection = run.workers.length
      ? run.workers.map((item) => `## ${item.title} (${item.workerID})\n${item.prompt}`).join("\n\n")
      : "No workers dispatched yet.";
    return `Goal: ${run.goal}\nParent model: ${formatModel(run.parentModel)}\n\n${workersSection}`;
  }
  if (tab === "Output") {
    const parts: string[] = [];
    if (run.summary) parts.push(`Run Summary:\n${run.summary}`);
    for (const item of run.stages) {
      if (item.summary) parts.push(`Stage ${item.title}:\n${item.summary}`);
    }
    for (const item of run.workers) {
      if (item.output) parts.push(`## ${item.title}\n${item.output}`);
      else if (item.error) parts.push(`## ${item.title} (error)\n${item.error}`);
    }
    return parts.join("\n\n") || (run.error ? `Error: ${run.error}` : "No output yet");
  }
  if (tab === "Gates") return formatGatesSection(run);

  const stageLine =
    run.mode === "teamwork" && run.totalStages > 0
      ? `Stage: ${(run.stageIndex ?? run.currentStage?.index ?? 0) + 1}/${run.totalStages}${run.currentStageTitle ? ` (${run.currentStageTitle})` : ""}`
      : undefined;
  return [
    `Goal: ${run.goal}`,
    `Mode: ${run.mode}`,
    `Status: ${run.status}`,
    stageLine,
    `Workers: ${run.workerCounts.completed}/${run.workerCounts.total} completed, ${run.workerCounts.running} running, ${run.workerCounts.failed} failed, ${run.workerCounts.pending} pending`,
    `Concurrency: ${run.concurrency}`,
    run.error ? `Error: ${run.error}` : undefined,
    run.summary ? `Summary: ${run.summary}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

function formatGatesSection(run: RunDetailView, stage?: StageView): string {
  if (run.mode === "swarm") {
    return [
      "Swarm runs do not use stage gates.",
      `Workers: ${run.workerCounts.completed}/${run.workerCounts.total} completed, ${run.workerCounts.running} running, ${run.workerCounts.failed} failed`,
    ].join("\n");
  }
  const sections: string[] = [];
  if (stage) {
    sections.push(
      [
        `Stage Config: ${stage.title} (${stage.id})`,
        `Status: ${stage.status}`,
        `Min completed workers: ${stage.minCompletedWorkers}`,
        `Require verification: ${stage.requireVerification ? "yes" : "no"}`,
        `Require summary: ${stage.requireSummary ? "yes" : "no"} (${stage.summary ? "present" : "missing"})`,
      ].join("\n"),
    );
  }
  if (run.gates) {
    const gates = run.gates;
    sections.push(
      [
        `Active Stage Gate (${gates.stageID})`,
        `Ready: ${gates.ready ? "yes" : "no"}`,
        `Workers: ${gates.completedWorkers}/${gates.minCompletedWorkers} completed (${gates.runningWorkers} running, ${gates.pendingWorkers} pending, ${gates.failedWorkers} failed)`,
        `Verification: ${gates.requireVerification ? (gates.hasFreshPassingVerification ? "fresh pass recorded" : "required (missing or stale)") : "not required"}`,
        `Summary required: ${gates.requireSummary ? "yes" : "no"}`,
        gates.blockingReasons.length
          ? `Blocking:\n${gates.blockingReasons.map((reason) => `- ${reason}`).join("\n")}`
          : "Blocking: none",
      ].join("\n"),
    );
  }
  const verifications = stage
    ? run.verifications.filter((item) => item.stageID === stage.id)
    : run.verifications;
  if (verifications.length) {
    sections.push(
      `Verifications:\n${verifications
        .map(
          (item) =>
            `- [${item.passed ? "PASS" : "FAIL"}${item.stale ? " STALE" : ""}] ${item.stageID}: ${item.command}\n  ${item.output}`,
        )
        .join("\n")}`,
    );
  }
  return sections.join("\n\n") || "No gate information available.";
}

function Dashboard(props: {
  ctx: Plugin.Context;
  runs: () => RunDetailView[];
  back: (run?: RunDetailView) => void;
  transcript: (run: RunDetailView, worker: WorkerView) => void;
  initial?: InspectorSelection;
  controls: (run: RunDetailView, worker?: WorkerView) => void;
  steer: (run: RunDetailView, worker: WorkerView) => void;
}) {
  const theme = () => props.ctx.theme;
  const selectedFg = () => theme().text.action.primary.focused;
  const selectedBg = () => theme().background.action.primary.focused;
  const first = () => props.runs()[0];
  const [selection, setSelection] = createSignal<InspectorSelection | undefined>(
    props.initial ?? (first() ? { runID: first()!.runID, kind: "run", id: first()!.runID } : undefined),
  );
  const [tab, setTab] = createSignal<InspectorTab>("Activity");
  const [narrowInspector, setNarrowInspector] = createSignal(false);

  const activeSelection = (): InspectorSelection | undefined => {
    const current = selection();
    if (current && props.runs().some((run) => run.runID === current.runID)) return current;
    const head = first();
    return head ? { runID: head.runID, kind: "run", id: head.runID } : undefined;
  };
  const selectedRun = () => {
    const current = activeSelection();
    return current ? props.runs().find((run) => run.runID === current.runID) : undefined;
  };
  const selectedStage = () => {
    const current = activeSelection();
    return current?.kind === "stage" ? selectedRun()?.stages.find((stage) => stage.id === current.id) : undefined;
  };
  const selectedWorker = () => {
    const current = activeSelection();
    return current?.kind === "worker" ? selectedRun()?.workers.find((worker) => worker.workerID === current.id) : undefined;
  };
  const inspector = () => formatInspectorText(selectedRun(), selectedStage(), selectedWorker(), tab());

  const dimensions = useTerminalDimensions();
  const narrow = () => dimensions().width < 100;
  const isSelected = (kind: InspectorSelection["kind"], runID: string, id: string) => {
    const s = activeSelection();
    return s?.runID === runID && s?.kind === kind && s?.id === id;
  };

  const rows = (): InspectorSelection[] =>
    props.runs().flatMap((run) => {
      const items: InspectorSelection[] = [{ runID: run.runID, kind: "run", id: run.runID }];
      if (run.mode === "teamwork") {
        const stageIDs = new Set(run.stages.map((stage) => stage.id));
        for (const stage of run.stages) {
          items.push({ runID: run.runID, kind: "stage", id: stage.id });
          for (const worker of run.workers) {
            if (worker.stageID === stage.id) items.push({ runID: run.runID, kind: "worker", id: worker.workerID });
          }
        }
        for (const worker of run.workers) {
          if (!worker.stageID || !stageIDs.has(worker.stageID)) {
            items.push({ runID: run.runID, kind: "worker", id: worker.workerID });
          }
        }
      } else {
        for (const worker of run.workers) {
          items.push({ runID: run.runID, kind: "worker", id: worker.workerID });
        }
      }
      return items;
    });

  let treeScroll: { scrollTop: number; viewport: { height: number }; scrollTo: (top: number) => void } | undefined;
  const move = (offset: number) => {
    if (narrow() && narrowInspector()) return;
    const all = rows();
    if (!all.length) return;
    const current = activeSelection();
    const index = Math.max(
      0,
      all.findIndex((item) => item.runID === current?.runID && item.kind === current?.kind && item.id === current?.id),
    );
    const next = Math.max(0, Math.min(all.length - 1, index + offset));
    setSelection(all[next]);
    if (!treeScroll) return;
    if (next < treeScroll.scrollTop) treeScroll.scrollTo(next);
    else if (next >= treeScroll.scrollTop + treeScroll.viewport.height) {
      treeScroll.scrollTo(next - treeScroll.viewport.height + 1);
    }
  };

  const openTranscript = () => {
    const run = selectedRun();
    const worker = selectedWorker();
    if (run && worker?.sessionID) props.transcript(run, worker);
  };

  props.ctx.keymap.layer(() => ({
    commands: [
      { bind: "up", title: "select", group: "Workflows", run: () => move(-1) },
      { bind: "down", title: "select", group: "Workflows", run: () => move(1) },
      ...INSPECTOR_TABS.map((name, index) => ({
        bind: String(index + 1),
        title: name,
        group: "Workflows",
        run: () => {
          setTab(name);
        },
      })),
      {
        bind: "tab",
        title: "switch pane",
        group: "Workflows",
        run: () => {
          if (narrow()) setNarrowInspector(!narrowInspector());
        },
      },
      {
        bind: "return",
        title: "inspect/open",
        group: "Workflows",
        run: () => {
          if (narrow() && !narrowInspector()) setNarrowInspector(true);
          else openTranscript();
        },
      },
      {
        bind: "c",
        title: "controls",
        group: "Workflows",
        run: () => {
          const run = selectedRun();
          if (run) props.controls(run, selectedWorker());
        },
      },
      {
        bind: "s",
        title: "steer",
        group: "Workflows",
        run: () => {
          const run = selectedRun();
          const worker = selectedWorker();
          if (run?.status === "running" && worker?.status === "running") props.steer(run, worker);
        },
      },
      { bind: "t", title: "transcript", group: "Workflows", run: openTranscript },
      { bind: "q,escape", title: "back", group: "Workflows", run: () => props.back(selectedRun()) },
    ],
  }));

  const workerRow = (runID: string, worker: WorkerView, prefix: string) => {
    const sel = () => isSelected("worker", runID, worker.workerID);
    const statusFg = () =>
      worker.status === "failed"
        ? theme().text.feedback.error.base
        : worker.status === "running"
          ? theme().text.feedback.warning.base
          : worker.status === "completed"
            ? theme().text.feedback.success.base
            : theme().text.muted;
    const role = worker.role ? `[${worker.role}] ` : "";
    const meta = ` — ${role}${worker.agent}/${worker.model?.modelID ?? "parent"} · ${elapsed(worker)} · tokens ${worker.tokens?.total ?? 0}`;
    return (
      <text
        wrapMode="none"
        bg={sel() ? selectedBg() : undefined}
        onMouseDown={() => setSelection({ runID, kind: "worker", id: worker.workerID })}
      >
        <span style={{ fg: sel() ? selectedFg() : theme().text.muted }}>{prefix}</span>
        <span style={{ fg: sel() ? selectedFg() : statusFg() }}>{worker.status}</span>
        <span style={{ fg: sel() ? selectedFg() : theme().text.base }}> {worker.title}</span>
        <span style={{ fg: sel() ? selectedFg() : theme().text.muted }}>{meta}</span>
      </text>
    );
  };

  return (
    <box flexDirection="column" padding={1} gap={1} flexGrow={1} minHeight={0}>
      <text wrapMode="none" flexShrink={0} fg={theme().text.base}>
        <b>Workflows</b>  {narrow() ? (narrowInspector() ? "Inspector" : "Tree") : "Tree + Inspector"}
      </text>
      <Show
        when={props.runs().length > 0}
        fallback={<text fg={theme().text.muted}>No workflow runs for this project.</text>}
      >
        <box flexDirection="row" gap={1} flexGrow={1} minHeight={0}>
          <Show when={!narrow() || !narrowInspector()}>
            <box
              width={narrow() ? "100%" : "48%"}
              flexDirection="column"
              borderStyle="single"
              borderColor={theme().border.base}
              padding={1}
              minHeight={0}
            >
              <scrollbox
                ref={(element) => (treeScroll = element)}
                flexGrow={1}
                flexBasis={0}
                minHeight={0}
                verticalScrollbarOptions={{ visible: true }}
                horizontalScrollbarOptions={{ visible: false }}
              >
                <For each={props.runs()}>
                  {(run) => {
                    const runSel = () => isSelected("run", run.runID, run.runID);
                    const runStatusFg = () =>
                      run.status === "completed"
                        ? theme().text.feedback.success.base
                        : run.status === "failed"
                          ? theme().text.feedback.error.base
                          : run.status === "running" || run.status === "paused"
                            ? theme().text.feedback.warning.base
                            : theme().text.muted;
                    const stageIDs = new Set(run.stages.map((stage) => stage.id));
                    return (
                      <box flexDirection="column">
                        <text
                          wrapMode="none"
                          bg={runSel() ? selectedBg() : undefined}
                          onMouseDown={() => setSelection({ runID: run.runID, kind: "run", id: run.runID })}
                        >
                          <b>
                            <span style={{ fg: runSel() ? selectedFg() : runStatusFg() }}>
                              {run.status.toUpperCase()}
                            </span>
                          </b>
                          <span style={{ fg: runSel() ? selectedFg() : theme().text.muted }}> [{run.mode}]</span>
                          <span style={{ fg: runSel() ? selectedFg() : theme().text.base }}> {run.goal}</span>
                        </text>
                        <Show
                          when={run.mode === "teamwork"}
                          fallback={
                            <For each={run.workers}>{(worker) => workerRow(run.runID, worker, "  +- ")}</For>
                          }
                        >
                          <For each={run.stages}>
                            {(stage) => {
                              const stageSel = () => isSelected("stage", run.runID, stage.id);
                              const stageFg = () =>
                                stage.status === "completed"
                                  ? theme().text.feedback.success.base
                                  : stage.status === "active"
                                    ? theme().text.feedback.warning.base
                                    : theme().text.muted;
                              return (
                                <box flexDirection="column">
                                  <text
                                    wrapMode="none"
                                    bg={stageSel() ? selectedBg() : undefined}
                                    onMouseDown={() =>
                                      setSelection({ runID: run.runID, kind: "stage", id: stage.id })
                                    }
                                  >
                                    <span style={{ fg: stageSel() ? selectedFg() : theme().text.muted }}>  +- </span>
                                    <span style={{ fg: stageSel() ? selectedFg() : stageFg() }}>[{stage.status}]</span>
                                    <span style={{ fg: stageSel() ? selectedFg() : theme().text.base }}>
                                      {" "}
                                      {stage.title}
                                    </span>
                                  </text>
                                  <For each={run.workers.filter((worker) => worker.stageID === stage.id)}>
                                    {(worker) => workerRow(run.runID, worker, "  |  +- ")}
                                  </For>
                                </box>
                              );
                            }}
                          </For>
                          <For
                            each={run.workers.filter((worker) => !worker.stageID || !stageIDs.has(worker.stageID))}
                          >
                            {(worker) => workerRow(run.runID, worker, "  +- ")}
                          </For>
                        </Show>
                      </box>
                    );
                  }}
                </For>
              </scrollbox>
            </box>
          </Show>
          <Show when={!narrow() || narrowInspector()}>
            <box
              width={narrow() ? "100%" : "52%"}
              flexDirection="column"
              borderStyle="single"
              borderColor={theme().border.base}
              padding={1}
              minHeight={0}
            >
              <box flexDirection="row" gap={2} flexShrink={0}>
                <For each={INSPECTOR_TABS}>
                  {(name) => (
                    <text
                      fg={tab() === name ? theme().text.action.primary.base : theme().text.muted}
                      onMouseDown={() => setTab(name)}
                    >
                      {tab() === name ? `[${name}]` : name}
                    </text>
                  )}
                </For>
              </box>
              <scrollbox
                flexGrow={1}
                flexBasis={0}
                minHeight={0}
                verticalScrollbarOptions={{ visible: true }}
                horizontalScrollbarOptions={{ visible: false }}
              >
                <text fg={theme().text.muted}>{inspector()}</text>
              </scrollbox>
            </box>
          </Show>
        </box>
      </Show>
      <box flexDirection="column" borderStyle="single" borderColor={theme().text.action.primary.base} paddingX={1}>
        <text fg={theme().text.base}>
          <b>Keyboard shortcuts</b>
        </text>
        <text wrapMode="none" fg={theme().text.base}>
          <span style={{ fg: theme().text.action.primary.base }}>[Up/Down]</span> select  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[Enter]</span> inspect/open  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[Tab]</span> switch pane  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[1-4]</span> inspector tabs
        </text>
        <text wrapMode="none" fg={theme().text.base}>
          <span style={{ fg: theme().text.action.primary.base }}>[c]</span> controls  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[s]</span> steer  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[t]</span> transcript  {" "}
          <span style={{ fg: theme().text.action.primary.base }}>[q/Esc]</span> back
        </text>
      </box>
      <text
        fg={theme().text.action.primary.base}
        onMouseDown={() => {
          const run = selectedRun();
          if (run) props.controls(run, selectedWorker());
        }}
      >
        [Open controls for selection]
      </text>
      <Show when={selectedWorker()?.sessionID}>
        <text fg={theme().text.action.primary.base} onMouseDown={openTranscript}>
          [Open read-only transcript]
        </text>
      </Show>
    </box>
  );
}

function Transcript(props: { ctx: Plugin.Context; worker: WorkerView; back: () => void }) {
  const sessionID = props.worker.sessionID!;
  const theme = () => props.ctx.theme;
  void props.ctx.data.session.message.sync(sessionID);
  props.ctx.keymap.layer(() => ({
    commands: [{ bind: "q,escape", title: "back", group: "Workflows", run: props.back }],
  }));
  const body = (message: ReturnType<Plugin.Context["data"]["session"]["message"]["list"]>[number]): string => {
    if (message.type === "assistant") {
      return (
        message.content
          .map((part) =>
            part.type === "tool"
              ? `[tool ${part.name}] ${part.state.status}`
              : part.type === "reasoning"
                ? `[reasoning] ${part.text}`
                : part.text,
          )
          .join("\n") + (message.error ? `\n[error] ${message.error.message}` : "")
      );
    }
    if (message.type === "shell") return `$ ${message.command} (${message.status})`;
    if (message.type === "idle") return `[idle: ${message.outcome}]`;
    return "text" in message ? String(message.text) : `[${message.type}]`;
  };
  return (
    <box flexDirection="column" padding={1} flexGrow={1} minHeight={0}>
      <text flexShrink={0} fg={theme().text.base}>
        <b>Workflows transcript: {props.worker.title}</b> (read-only)
      </text>
      <scrollbox
        flexGrow={1}
        flexBasis={0}
        minHeight={0}
        verticalScrollbarOptions={{ visible: true }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <For each={props.ctx.data.session.message.list(sessionID)}>
          {(message) => (
            <box flexDirection="column" marginTop={1}>
              <text fg={theme().text.muted}>{message.type}</text>
              <text fg={theme().text.base}>{body(message)}</text>
            </box>
          )}
        </For>
      </scrollbox>
      <text flexShrink={0} fg={theme().text.muted} marginTop={1}>
        q/Escape returns to the selected worker inspector. No prompt input is available.
      </text>
    </box>
  );
}

function TranscriptNotFound(props: { ctx: Plugin.Context; back: () => void }) {
  props.ctx.keymap.layer(() => ({
    commands: [{ bind: "q,escape,return", title: "back", group: "Workflows", run: props.back }],
  }));
  return (
    <box flexDirection="column" padding={1}>
      <text fg={props.ctx.theme.text.feedback.warning.base}>
        <b>Workflow transcript not found</b>
      </text>
      <text fg={props.ctx.theme.text.muted}>
        The run, worker, or worker session is no longer available. Press Enter, q, or Escape to go back.
      </text>
    </box>
  );
}

export default Plugin.define({
  id: "workflows",
  setup(ctx) {
    const rpc = ctx.client.rpc(WorkflowsRpc);
    const location = () => ({ directory: (ctx.location ?? ctx.data.location.default()).directory });
    const [runs, setRuns] = createSignal<RunDetailView[]>([]);
    const [previous, setPrevious] = createSignal<Route>();

    const failure = (error: unknown) =>
      ctx.ui.toast.show({
        variant: "error",
        title: "Workflows",
        message:
          error instanceof Error
            ? error.message
            : typeof error === "object" && error && "message" in error
              ? String(error.message)
              : String(error),
      });

    const navigate = (destination: Destination) => {
      const current = ctx.ui.router.current();
      if (current.type !== "plugin" || !current.name.startsWith("workflows")) setPrevious({ ...current });
      ctx.ui.dialog.clear();
      ctx.ui.router.navigate(destination);
    };
    const openDashboard = (data?: InspectorSelection) => navigate({ type: "plugin", name: "workflows", data });

    const toastOutcome = (label: string, status: "accepted" | "ignored" | "rejected", error?: string) => {
      ctx.ui.toast.show({
        variant: status === "accepted" ? "success" : status === "ignored" ? "warning" : "error",
        title: `${label} ${status}`,
        message: error ?? "Workflow control processed",
      });
    };

    const sendControl = async (input: {
      runID: string;
      action: ControlAction;
      workerID?: string;
      message?: string;
    }) => {
      const result = await rpc.control(input, { location: location() });
      toastOutcome(input.action, result.status, result.error);
    };

    const steer = async (run: RunDetailView, worker: WorkerView) => {
      const message = await ctx.ui.dialog.prompt({
        title: `Steer: ${worker.title}`,
        placeholder: "Guidance delivered at the next safe turn",
      });
      if (message?.trim()) {
        await sendControl({
          runID: run.runID,
          action: "steer",
          workerID: worker.workerID,
          message: message.trim(),
        });
      }
    };

    const discard = async (run: RunDetailView) => {
      const confirmed = await ctx.ui.dialog.confirm({
        title: `Discard ${run.goal}?`,
        message: "This permanently deletes the persisted workflow data. Its worker sessions are kept.",
        label: { confirm: "Discard permanently" },
      });
      if (!confirmed) return;
      const result = await rpc.discard({ runID: run.runID }, { location: location() });
      toastOutcome("discard", result.status, result.error);
      if (result.status === "accepted") {
        setRuns((current) => current.filter((item) => item.runID !== run.runID));
      }
    };

    const controls = async (selected: RunDetailView, selectedWorker?: WorkerView) => {
      const run = runs().find((item) => item.runID === selected.runID) ?? selected;
      const worker = selectedWorker ? run.workers.find((item) => item.workerID === selectedWorker.workerID) : undefined;
      const options = availableControls(run, worker).map((option) => ({
        title: option.title,
        description: option.description,
        value: option,
      }));
      const choice = await ctx.ui.dialog.select({
        title: "Workflow controls",
        placeholder: "Select a workflow action",
        options,
      });
      if (!choice) return;
      if (choice.action === "steer") return steer(run, worker!);
      if (choice.action === "discard") return discard(run);
      await sendControl({
        runID: run.runID,
        action: choice.action,
        workerID: choice.workerID,
      });
    };

    const upsert = (run: RunDetailView) => {
      const prior = runs().find((item) => item.runID === run.runID);
      setRuns((current) => [run, ...current.filter((item) => item.runID !== run.runID)].sort(compareRuns));
      if (run.status === "completed" && prior?.status !== "completed") {
        ctx.ui.toast.show({ variant: "success", title: "Workflow completed", message: run.goal });
      }
      if (run.status === "failed" && prior?.status !== "failed") {
        ctx.ui.toast.show({ variant: "error", title: "Workflow failed", message: run.error ?? run.goal });
      }
      if (run.status === "paused" && prior?.status !== "paused") {
        ctx.ui.toast.show({ variant: "warning", title: "Workflow paused", message: run.goal });
      }
    };

    const ours = (event: { location?: { directory: string } }) => event.location?.directory === location().directory;
    const unsubscribe: Array<() => void> = [
      rpc.events.on("updated", (event) => {
        if (ours(event)) upsert(event.data.run);
      }),
      rpc.events.on("removed", (event) => {
        if (ours(event)) setRuns((current) => current.filter((run) => run.runID !== event.data.runID));
      }),
    ];

    let startupPending = true;
    const initializeWhenActive = async () => {
      if (!startupPending) return;
      const { data } = await ctx.client.plugin.list({ location: location() });
      if (!startupPending) return;
      const server = data.find((plugin) => plugin.id === "workflows");
      if (!server) return;
      startupPending = false;
      if (server.state.status === "failed") throw new Error(server.state.error);
      const result = await rpc.snapshot({}, { location: location() });
      setRuns([...result.runs].sort(compareRuns));
    };

    unsubscribe.push(
      ctx.data.on("plugin.updated", (event) => {
        if (ours(event)) void initializeWhenActive().catch(failure);
      }),
    );
    void initializeWhenActive().catch(failure);

    const back = (run?: RunDetailView) => {
      ctx.ui.router.navigate(previous() ?? (run ? { type: "session", sessionID: run.parentSessionID } : { type: "home" }));
    };

    unsubscribe.push(
      ctx.ui.router.register({
        name: "workflows",
        render: ({ data }) => (
          <Dashboard
            ctx={ctx}
            runs={runs}
            back={back}
            initial={data?.runID ? (data as InspectorSelection) : undefined}
            transcript={(run, worker) =>
              navigate({
                type: "plugin",
                name: "workflows-transcript",
                data: { runID: run.runID, workerID: worker.workerID },
              })
            }
            controls={(run, worker) => void controls(run, worker).catch(failure)}
            steer={(run, worker) => void steer(run, worker).catch(failure)}
          />
        ),
      }),
      ctx.ui.router.register({
        name: "workflows-transcript",
        render: ({ data }) => {
          const selection = transcriptSelection(runs(), data);
          const backToInspector = () =>
            ctx.ui.router.navigate({
              type: "plugin",
              name: "workflows",
              data: selection
                ? { runID: selection.run.runID, kind: "worker", id: selection.worker.workerID }
                : undefined,
            });
          return selection ? (
            <Transcript ctx={ctx} worker={selection.worker} back={backToInspector} />
          ) : (
            <TranscriptNotFound ctx={ctx} back={backToInspector} />
          );
        },
      }),
      ctx.ui.slot({
        append: "app",
        render() {
          ctx.keymap.layer(() => ({
            mode: "global",
            commands: [
              {
                id: "workflows.open",
                title: "Workflows",
                group: "Project",
                slash: { name: "workflows" },
                palette: true,
                run() {
                  void rpc
                    .snapshot({}, { location: location() })
                    .then((result) => setRuns([...result.runs].sort(compareRuns)))
                    .catch(failure);
                  openDashboard();
                },
              },
            ],
          }));
          return null;
        },
      }),
      ctx.ui.slot({
        append: "prompt.footer.status",
        render(input) {
          const visible = () => promptFooterRun(runs().filter((run) => run.parentSessionID === input.sessionID));
          return (
            <Show when={visible()}>
              {(run: () => RunDetailView) => (
                <text
                  fg={
                    run().status === "paused"
                      ? ctx.theme.text.feedback.warning.base
                      : ctx.theme.text.feedback.info.base
                  }
                  onMouseDown={() => openDashboard({ runID: run().runID, kind: "run", id: run().runID })}
                >
                  WF {formatFooterLabel(run())}
                </text>
              )}
            </Show>
          );
        },
      }),
    );

    return () => {
      startupPending = false;
      for (const stop of unsubscribe) stop();
    };
  },
});
