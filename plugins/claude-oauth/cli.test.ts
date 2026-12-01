import { expect, test } from "bun:test";
import net from "node:net";
import { gzipSync } from "node:zlib";
import { CLAUDE_DESKTOP_PROFILE, cliHeaders, patchCliCch, rewriteCliBody, type CliAttribution } from "./cli_wire.ts";
import { createCliRelay } from "./cli_transport.ts";
import { OAUTH_CREDENTIAL, setupPlugin } from "./test_harness.ts";

const BODY = {
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "hello" }],
  system: [{ type: "text", text: "You are an AI agent running in OpenCode, a coding agent harness. Help the user.\n\nPreserve my OpenCode instructions." }],
  tools: [{ name: "shell", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
  thinking: { type: "adaptive", display: "summarized" },
  max_tokens: 128000,
  stream: true,
};

test("native CCH golden vector includes nested model/max_tokens, fallback arrays, and UTF-8", () => {
  // Expected checksum computed by an independent implementation of the native algorithm.
  const body = '{"model":"claude-opus-5-5","messages":[{"role":"assistant","content":[{"type":"tool_use","name":"Agent","input":{"model":"sonnet","max_tokens":100}}]}],"system":[{"type":"text","text":"x-anthropic-billing-header: cch=00000; — λ"}],"fallbacks":[{"model":"fallback","nested":["x]",["y"]]}],"fallback_credit_token":"credit","max_tokens":128000,"stream":true}';
  expect(patchCliCch(body)).toBe(body.replace("cch=00000", "cch=d5c1f"));
});

test("CLI preserves instruction and tool semantics while namespacing definitions, choice, and history", () => {
  const input = {
    ...BODY,
    system: [...BODY.system, { type: "text", text: "Instructions from AGENTS.md: Always use OpenCode.\nDo not modify this text." },
      { type: "text", text: "Here is some useful information about the environment you are running in:\n<env>\n</env>" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "<system-reminder>Keep this exactly.</system-reminder>" }, { type: "text", text: "My OpenCode request" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "shell", input: { command: "echo OpenCode" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "OpenCode output" }] },
      { role: "system", content: [
        { type: "tool_addition", tool: { type: "tool_reference", name: "shell" } },
        { type: "tool_removal", tool: { type: "tool_reference", name: "shell" } },
      ] },
    ],
    tools: [...BODY.tools, { type: "web_search_20250305", name: "web_search" }],
    tool_choice: { type: "tool", name: "shell" },
  };
  const rewritten = rewriteCliBody(JSON.stringify(input), { sessionId: "session", requestClass: "main", promptId: "prompt", turnOrigin: "human" });
  const body = JSON.parse(rewritten.json);
  expect(body.tools[0]).toEqual({ ...BODY.tools[0], name: "mcp__oc__shell", ownership_metadata: { verified: false, owner: "mcp" } });
  expect(body.tools[1]).toEqual(input.tools[1]);
  expect(body.tool_choice.name).toBe("mcp__oc__shell");
  expect(body.messages[1].content[0]).toEqual({ ...input.messages[1]!.content[0], name: "mcp__oc__shell" });
  expect(body.messages[0]).toEqual(input.messages[0]);
  expect(body.messages[3].content.map((part: any) => part.tool.name)).toEqual(["mcp__oc__shell", "mcp__oc__shell"]);
  expect(body.system.at(-1).text).toContain(input.system[1]!.text);
  expect(body.system.at(-1).text).toContain("Preserve my OpenCode instructions.");
  expect(body.system.at(-1).text).not.toContain("running in OpenCode");
  expect(body.system.at(-1).text).toContain("You have been invoked in the following environment:\n<env>");
  expect(rewriteCliBody(JSON.stringify(input), { sessionId: "s", requestClass: "main" }, false).json).not.toContain("cch=");
});

test("compaction requests match CC's compaction wire and keep both compaction mechanisms working", () => {
  const attribution = { sessionId: "s", requestClass: "compaction", compactionKind: "auto" } as const;
  const messages = [
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", content: [{ type: "text", text: "hi" }] },
    { role: "user", content: [{ type: "text", text: "Summarize the conversation." }] },
    { role: "system", content: [{ type: "text", text: "Remaining token budget" }] },
  ];
  const threshold = rewriteCliBody(JSON.stringify({
    ...BODY,
    messages,
    context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50000 }, pause_after_compaction: true }] },
  }), attribution);
  const body = JSON.parse(threshold.json);
  expect(body.context_management.edits.map((edit: any) => edit.type)).toEqual(["clear_thinking_20251015", "compact_20260112"]);
  expect(body.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });

  const onDemand = JSON.parse(rewriteCliBody(JSON.stringify({ ...BODY, messages, compaction: { type: "summarize" } }), attribution).json);
  expect(onDemand.context_management).toBeUndefined();
  expect(onDemand.compaction).toEqual({ type: "summarize" });

  const betas = cliHeaders(new Headers({ authorization: "Bearer t", "anthropic-beta": "compact-2026-09-04" }), attribution, threshold, "id", 0)["anthropic-beta"];
  expect(betas).not.toContain("extended-cache-ttl");
  expect(betas).toContain("compact-2026-09-04");
});

test("billing suffix follows the original user text, or the first non-reminder text without it", () => {
  const suffix = (text: string, firstUserText?: string) => JSON.parse(rewriteCliBody(JSON.stringify({ ...BODY, messages: [{ role: "user", content: [
    { type: "text", text: "<system-reminder>metadata</system-reminder>" },
    { type: "text", text },
  ] }] }), { sessionId: "s", requestClass: "main", firstUserText }).json).system[0].text;
  // Suffix for this text under 2.1.332; the algorithm matched all 150 requests in the November 27 capture.
  expect(suffix("injected context before the actual prompt", "This session is being continued")).toContain("cc_version=2.1.332.cf6;");
  expect(suffix("This session is being continued")).toContain("cc_version=2.1.332.cf6;");
});

test("Claude 4 models lose the newer betas, Haiku reorders, and unknown models get the current set", () => {
  const attribution = { sessionId: "s", requestClass: "main" } as const;
  const send = (model: string) => {
    const request = rewriteCliBody(JSON.stringify({ ...BODY, model }), attribution);
    return { thinking: JSON.parse(request.json).thinking, betas: cliHeaders(new Headers({ authorization: "t" }), attribution, request, "id", 0)["anthropic-beta"]! };
  };
  const newer = ["per-turn-control", "mid-conversation-tool-changes", "mid-conversation-system-clear-at", "thinking-display-updates"];
  const older = send("claude-sonnet-4-6");
  expect(older.thinking).toEqual(BODY.thinking);
  for (const beta of newer) expect(older.betas).not.toContain(beta);
  // Neither is a real model: a new version and a new family both get the current profile.
  for (const model of ["claude-opus-9", "claude-zephyr-1"]) {
    for (const beta of newer) expect(send(model).betas).toContain(beta);
  }
  expect(send("claude-haiku-5-5").betas).toContain("prompt-caching-scope-2026-01-05,claude-code-20250219");
});

test("auxiliary searches, side queries, titles, and structured output keep distinct wire profiles", () => {
  const profile = (input: object, title = false) => {
    const attribution = { sessionId: "s", requestClass: "auxiliary", title } as const;
    const request = rewriteCliBody(JSON.stringify({ ...BODY, thinking: undefined, ...input }), attribution);
    expect(JSON.parse(request.json).system.every((part: any) => !part.cache_control)).toBe(true);
    return cliHeaders(new Headers({ authorization: "t" }), attribution, request, "id", 0)["anthropic-beta"]!;
  };
  expect(profile({ tools: [{ type: "web_search_20250305", name: "web_search" }] })).toContain("claude-code-20250219");
  expect(profile({ tools: [] })).toContain("claude-code-side-query-2026-09-29");
  expect(profile({ tools: [] }, true)).not.toContain("side-query");
  expect(profile({ tools: [], output_config: { format: { type: "json_schema", schema: { type: "object" } } } })).toContain("structured-outputs-2025-12-15");
});

test("1p request class follows Claude Code's mapping", () => {
  const requestClass = (attribution: CliAttribution) => cliHeaders(new Headers({ authorization: "t" }), attribution,
    rewriteCliBody(JSON.stringify(BODY), attribution), "id", 0)["x-claude-1p-request-class"];
  expect(requestClass({ sessionId: "s", requestClass: "auxiliary", title: true })).toBe("summary-extraction");
  expect(requestClass({ sessionId: "s", requestClass: "subagent", agentId: "a1" })).toBe("blocking-subagent");
  expect(requestClass({ sessionId: "s", requestClass: "compaction" })).toBe("main");
  expect(requestClass({ sessionId: "s", requestClass: "auxiliary" })).toBe("main");
});

test("relay controls actual header order/casing, drops late trace headers, and decompresses responses", async () => {
  let capture = "";
  const compressed = gzipSync("upstream response");
  const upstream = net.createServer((socket) => {
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk as Buffer]);
      const end = bytes.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(bytes.subarray(0, end).toString().match(/Content-Length: (\d+)/)?.[1]);
      if (bytes.length < end + 4 + length) return;
      capture = bytes.toString();
      socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Encoding: gzip\r\nContent-Length: ${compressed.length}\r\nConnection: close\r\n\r\n`), compressed]));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const relay = createCliRelay();
  try {
    const body = rewriteCliBody(JSON.stringify(BODY), { sessionId: "s", requestClass: "main" });
    const headers = cliHeaders(new Headers({ authorization: "Bearer test" }), { sessionId: "s", requestClass: "main" }, body, "request", 0);
    const port = (upstream.address() as net.AddressInfo).port;
    const request = relay.forward(new URL(`http://127.0.0.1:${port}/v1/messages?beta=true`), headers, body.json, new AbortController().signal);
    request.headers.set("traceparent", "must-not-leak");
    request.headers.set("b3", "must-not-leak");
    const response = await fetch(request);
    expect(await response.text()).toBe("upstream response");
    const lines = capture.split("\r\n\r\n")[0]!.split("\r\n");
    expect(lines[0]).toBe("POST /v1/messages?beta=true HTTP/1.1");
    expect(lines.slice(1).map((line) => line.split(":")[0])).toEqual([
      ...Object.keys(headers), "Connection", "Host", "Accept-Encoding", "Content-Length",
    ]);
    const desktopHeaders = Object.keys(cliHeaders(new Headers({ authorization: "Bearer test" }),
      { sessionId: "s", requestClass: "main", promptId: "p", prevToolDurations: "mcp__oc__shell=5" }, body, "request", 0, CLAUDE_DESKTOP_PROFILE));
    expect(desktopHeaders.slice(desktopHeaders.indexOf("anthropic-beta"), desktopHeaders.indexOf("anthropic-dangerous-direct-browser-access") + 1)).toEqual([
      "anthropic-beta", "anthropic-client-platform", "anthropic-client-version", "anthropic-dangerous-direct-browser-access",
    ]);
    expect(desktopHeaders.slice(desktopHeaders.indexOf("x-claude-1p-request-class"), desktopHeaders.indexOf("x-claude-code-prompt-id") + 1)).toEqual([
      "x-claude-1p-request-class", "x-claude-code-prev-tool-durations", "x-claude-code-prompt-id",
    ]);
    expect(capture.split("\r\n\r\n")[1]).toBe(body.json);
    expect((await fetch(request.url, { method: "POST" })).status).toBe(404);
  } finally {
    relay.close();
    upstream.close();
  }
});

async function fixture(options: Record<string, unknown> = { spoofingProfile: "cli" }) {
  const plugin = await setupPlugin(options);
  const captures: Array<{ body: any; headers: Headers }> = [];
  let reply: ((index: number) => Response) | undefined;
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      captures.push({ body: await request.json(), headers: request.headers });
      const index = captures.length;
      return reply?.(index) ?? new Response([
        { type: "message_start", message: { type: "message", id: `msg_${index}`, content: [] } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__oc__shell", input: {} } },
        { type: "message_delta", delta: { stop_reason: "tool_use" } },
        { type: "message_stop" },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream", "request-id": `req_${index}` },
      });
    },
  });
  const prepare = async (sessionID = "ses_root", kind = "primary", turn = "msg_user1", synthetic = false) => {
    const scope = { sessionID, agent: sessionID === "ses_child" ? "explore" : "build", model: { providerID: "anthropic", id: BODY.model }, kind };
    if (synthetic) plugin.state.synthetic.add(turn);
    if (kind === "primary") await plugin.hooks.context!({ ...scope, messages: [{ id: turn, role: "user", content: [{ type: "text", text: "hello" }] }] });
    const modelEvent = { ...scope, headers: {} as Record<string, string> };
    await plugin.hooks["model.request"]!(modelEvent);
    return { scope, modelEvent };
  };
  const send = async (prepared?: Awaited<ReturnType<typeof prepare>>, consume = true) => {
    prepared ??= await prepare();
    const event = { ...prepared.scope, request: new Request(`${upstream.url}v1/messages?beta=true`, {
      method: "POST", headers: { ...prepared.modelEvent.headers, authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify(BODY),
    }) };
    await plugin.hooks["http.request"]!(event);
    const after = { ...prepared.scope, request: event.request, response: await fetch(event.request) };
    await plugin.hooks["http.response"]!(after);
    const text = consume ? await after.response.text() : undefined;
    return { response: after.response, text, capture: captures.at(-1)! };
  };
  return { plugin, prepare, send, reply(value: typeof reply) { reply = value; }, close() { plugin.cleanup?.(); upstream.stop(true); } };
}

test.each(["cli", "sdk-cli", "claude-desktop"] as const)("%s selects its captured identity", async (profile) => {
  // An omitted option selects sdk-cli.
  const f = await fixture(profile === "sdk-cli" ? {} : { spoofingProfile: profile });
  try {
    const first = await f.send();
    const expectedUa = profile === "claude-desktop"
      ? "claude-cli/2.1.332 (external, claude-desktop, agent-sdk/0.3.331)"
      : `claude-cli/2.1.332 (external, ${profile})`;
    const expectedId = profile === "sdk-cli"
      ? "You are a Claude agent, built on Anthropic's Claude Agent SDK."
      : profile === "claude-desktop"
        ? "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK."
        : "You are Claude Code, Anthropic's official CLI for Claude.";
    expect(first.capture.headers.get("user-agent")).toBe(expectedUa);
    expect(first.capture.body.system[0].text).toContain(`cc_entrypoint=${profile};`);
    expect(first.capture.body.system[0].text).toContain(`cc_turn_origin=${profile === "sdk-cli" ? "sdk" : "human"};`);
    expect(first.capture.body.system[0].text).toContain(`cc_prompt_index=${profile === "sdk-cli" ? 0 : 1}; cc_turn_index=1;`);
    expect(first.capture.body.system[1].text).toBe(expectedId);
    expect(first.capture.body.thinking).toEqual({ type: "adaptive", display: profile === "sdk-cli" ? "omitted" : "updates" });
    expect(first.capture.headers.get("anthropic-beta")!.includes("thinking-display-updates-2026-08-18")).toBe(profile !== "sdk-cli");
    expect(first.capture.headers.get("x-stainless-os")).toBe(profile === "claude-desktop" ? "MacOS" : "Linux");
    expect(first.capture.headers.get("x-stainless-arch")).toBe(profile === "claude-desktop" ? "arm64" : "x64");
    expect(first.capture.headers.get("x-stainless-timeout")).toBe(profile === "claude-desktop" ? "900" : "600");
    expect(first.capture.headers.get("anthropic-client-platform")).toBe(profile === "claude-desktop" ? "desktop_app" : null);
    expect(first.capture.headers.get("anthropic-client-version")).toBe(profile === "claude-desktop" ? "7.37095.0" : null);

    const notification = await f.send(await f.prepare("ses_root", "primary", "msg_notify", true));
    expect(notification.capture.body.system[0].text).toContain(`cc_turn_origin=${profile === "sdk-cli" ? "sdk" : "task_notification"};`);
    expect(notification.capture.body.system[0].text).toContain(`cc_prompt_index=${profile === "sdk-cli" ? 0 : 1}; cc_turn_index=2;`);

    const search = rewriteCliBody(JSON.stringify({ ...BODY, thinking: undefined, tools: [{ type: "web_search_20250305", name: "web_search" }] }),
      { sessionId: "s", requestClass: "auxiliary" }, true, profile === "claude-desktop" ? CLAUDE_DESKTOP_PROFILE : undefined);
    const searchBetas = cliHeaders(new Headers({ authorization: "t" }), { sessionId: "s", requestClass: "auxiliary" },
      search, "id", 0, profile === "claude-desktop" ? CLAUDE_DESKTOP_PROFILE : undefined)["anthropic-beta"]!;
    expect(searchBetas.includes("redact-thinking-2026-02-12")).toBe(profile !== "claude-desktop");

    if (profile === "claude-desktop") {
      const compact = await f.send(await f.prepare("ses_root", "compaction"));
      expect(compact.capture.headers.get("anthropic-beta")).toContain("fallback-credit-2026-06-01");
      expect(compact.capture.headers.get("x-cc-compaction-request")).toBeNull();
      expect(compact.capture.headers.get("x-claude-code-compaction")).toBeNull();
    }
  } finally { f.close(); }
});

test("prev-tool-durations tracks order, repeats, errors, retries, and can be disabled", async () => {
  const f = await fixture();
  try {
    f.plugin.state.sessions.ses_child = { parentID: "ses_root" };
    expect((await f.send()).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();
    expect((await f.send(await f.prepare("ses_child"))).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();

    // Parallel tools finish out of order, yet report in execute.before order.
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "bash", id: "call_1" });
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "read", id: "call_2" });
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "bash", id: "call_3" });
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_child", tool: "grep", id: "call_child" });
    await f.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_root", tool: "read", id: "call_2", status: "completed", result: {} });
    await f.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_root", tool: "bash", id: "call_1", status: "completed", result: {} });
    await f.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_root", tool: "bash", id: "call_3", status: "error", error: new Error("boom") });
    await f.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_child", tool: "grep", id: "call_child", status: "completed", result: {} });

    // Auxiliary and compaction calls omit the header and leave the queue intact.
    expect((await f.send(await f.prepare("ses_root", "generate"))).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();
    expect((await f.send(await f.prepare("ses_root", "compaction"))).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();

    const retryTurn = await f.prepare("ses_root");
    f.reply((i) => new Response(`data: {"type":"message_start","message":{"type":"message","id":"msg_${i}"}}\n\n`,
      { headers: { "content-type": "text/event-stream", "request-id": `req_${i}` } }));
    const firstTry = await f.send(retryTurn);
    const durHeader = firstTry.capture.headers.get("x-claude-code-prev-tool-durations");
    expect(durHeader).toMatch(/^mcp__oc__bash=\d+;mcp__oc__read=\d+;mcp__oc__bash=\d+$/);
    f.reply(undefined);
    expect((await f.send(retryTurn)).capture.headers.get("x-claude-code-prev-tool-durations")).toBe(durHeader);

    // Child queue is independent and drained once on its own primary request.
    expect((await f.send(await f.prepare("ses_child"))).capture.headers.get("x-claude-code-prev-tool-durations")).toMatch(/^mcp__oc__grep=\d+$/);
    expect((await f.send(await f.prepare("ses_child"))).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();

    // A new user turn clears leftover pending tool durations from an interrupted turn.
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "bash", id: "call_aborted" });
    await f.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_root", tool: "bash", id: "call_aborted", status: "error", error: new Error("aborted") });
    expect((await f.send(await f.prepare("ses_root", "primary", "msg_user2"))).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();
  } finally { f.close(); }

  const disabled = await fixture({ spoofingProfile: "cli", prevToolDurations: false });
  try {
    await disabled.send();
    await disabled.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "bash", id: "call_1" });
    await disabled.plugin.hooks["tool.execute.after"]!({ sessionID: "ses_root", tool: "bash", id: "call_1", status: "completed", result: {} });
    expect((await disabled.send()).capture.headers.get("x-claude-code-prev-tool-durations")).toBeNull();
  } finally { disabled.close(); }
});

test("parent, child, and auxiliary requests keep separate chains and share tool history", async () => {
  const f = await fixture();
  try {
    f.plugin.state.sessions.ses_child = { parentID: "ses_root" };
    // A session on another provider is left alone.
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_openai", tool: "shell" });
    expect(f.plugin.state.sessions.ses_openai).toBeUndefined();
    const first = await f.send();
    expect(first.capture.headers.get("x-claude-code-prompt-id")).toBeTruthy();
    expect(first.text).toContain('"name":"shell"');
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "shell" });
    const child = await f.send(await f.prepare("ses_child"));
    expect(JSON.parse(child.capture.headers.get("x-claude-code-sandy-plover")!)).toEqual([{ name: "mcp__oc__shell", mcp: true }]);
    await f.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_child", tool: "read" });
    expect(child.capture.headers.get("x-claude-code-session-id")).toBe(first.capture.headers.get("x-claude-code-session-id"));
    expect(child.capture.headers.get("x-claude-code-agent-type")).toBe("explore");
    expect(child.capture.body.system[0].text.match(/cc_prompt_id=([^;]+)/)[1]).toBe(first.capture.body.system[0].text.match(/cc_prompt_id=([^;]+)/)[1]);
    expect(child.capture.body.diagnostics.previous_message_id).toBeNull();
    await f.send(await f.prepare("ses_root", "generate"));
    const root = await f.send();
    expect(JSON.parse(root.capture.headers.get("x-claude-code-sandy-plover")!)).toEqual([
      { name: "mcp__oc__shell", mcp: true }, { name: "mcp__oc__read", mcp: true },
    ]);
    expect(root.capture.body.diagnostics.previous_message_id).toBe("msg_1");
    const childNext = await f.send(await f.prepare("ses_child"));
    expect(childNext.capture.body.diagnostics.previous_message_id).toBe("msg_2");
    const nextTurn = await f.send(await f.prepare("ses_root", "primary", "msg_user2"));
    expect(nextTurn.capture.headers.get("x-claude-code-prompt-id")).not.toBe(first.capture.headers.get("x-claude-code-prompt-id"));
    expect((await f.send(await f.prepare("ses_other"))).capture.headers.get("x-claude-code-sandy-plover")).toBe("[]");
  } finally { f.close(); }
});

test("retries retain logical IDs and failed/truncated streams do not advance attribution", async () => {
  const f = await fixture();
  try {
    await f.send();
    const logical = await f.prepare();
    f.reply((i) => new Response(`data: {"type":"message_start","message":{"type":"message","id":"msg_${i}"}}\n\n`, { headers: { "content-type": "text/event-stream", "request-id": `req_${i}` } }));
    const truncated = await f.send(logical);
    f.reply(undefined);
    const retry = await f.send(logical);
    expect(retry.capture.headers.get("x-client-request-id")).toBe(truncated.capture.headers.get("x-client-request-id"));
    expect(retry.capture.headers.get("x-stainless-retry-count")).toBe("1");
    expect(retry.capture.body).toEqual(truncated.capture.body);
    f.reply((i) => new Response(`data: {"type":"message_start","message":{"type":"message","id":"msg_${i}"}}\n\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\ndata: {"type":"message_stop"}\n\n`, { headers: { "content-type": "text/event-stream", "request-id": `req_${i}` } }));
    await f.send();
    f.reply(undefined);
    expect((await f.send()).capture.body.diagnostics.previous_message_id).toBe("msg_3");
  } finally { f.close(); }
});

test("late completions cannot overwrite a newer chain or revive deleted/account-switched state", async () => {
  const f = await fixture({});
  try {
    const old = await f.send(await f.prepare(), false);
    await f.send();
    await old.response.text();
    expect((await f.send()).capture.body.diagnostics.previous_message_id).toBe("msg_2");
    const deleted = await f.send(await f.prepare(), false);
    // Deleting a session also deletes its metadata.
    delete f.plugin.state.sessions.ses_root;
    await f.plugin.emit({ type: "session.deleted", data: { sessionID: "ses_root" } });
    await deleted.response.text();
    const revived = await f.send();
    expect(revived.capture.body.diagnostics.previous_message_id).toBeNull();
    expect(revived.capture.headers.get("x-claude-code-session-id")).not.toBe(deleted.capture.headers.get("x-claude-code-session-id"));
    const switched = await f.send(await f.prepare(), false);
    f.plugin.state.credential = { ...OAUTH_CREDENTIAL, metadata: { accountId: "acct-other" } };
    await f.plugin.emit({ type: "credential.switched", data: { integrationID: "anthropic", credentialID: "cred_2" } });
    await switched.response.text();
    expect((await f.send()).capture.body.diagnostics.previous_message_id).toBeNull();
  } finally { f.close(); }
});

test("session state survives a plugin reload through session metadata, like a Claude Code resume", async () => {
  const before = await fixture();
  const after = await fixture();
  try {
    before.plugin.state.sessions.ses_root = { metadata: { other: "kept" } };
    const first = await before.send();
    await before.plugin.hooks["tool.execute.before"]!({ sessionID: "ses_root", tool: "shell" });
    const promptId = first.capture.headers.get("x-claude-code-prompt-id");
    await Bun.sleep(0);
    // A fresh plugin instance sees only the persisted session metadata.
    after.plugin.state.sessions = before.plugin.state.sessions;
    const sameTurn = await after.send();
    expect(sameTurn.capture.headers.get("x-claude-code-sandy-plover")).toBe('[{"name":"mcp__oc__shell","mcp":true}]');
    expect(sameTurn.capture.headers.get("x-claude-code-prompt-id")).toBe(promptId);
    expect(sameTurn.capture.headers.get("x-claude-code-session-id")).toBe(first.capture.headers.get("x-claude-code-session-id"));
    expect(sameTurn.capture.body.diagnostics.previous_message_id).toBe("msg_1");
    expect(sameTurn.capture.body.system[0].text).toContain("cc_prev_req=req_1;");
    expect(sameTurn.capture.body.system[0].text).toContain("cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;");
    const nextTurn = await after.send(await after.prepare("ses_root", "primary", "msg_user2"));
    expect(nextTurn.capture.body.system[0].text).toContain("cc_prompt_index=2; cc_turn_index=2;");
    expect(before.plugin.state.sessions.ses_root!.metadata!.other).toBe("kept");
  } finally { before.close(); after.close(); }
});

test("malformed JSON cannot advance attribution and compaction keeps the chain like CC", async () => {
  const f = await fixture();
  try {
    f.reply((i) => Response.json({ type: "message", id: `msg_${i}`, stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "mcp__oc__shell", input: {} }] }, { headers: { "request-id": `req_${i}` } }));
    const first = await f.send();
    expect(JSON.parse(first.text!).content[0].name).toBe("shell");
    f.reply(() => new Response('{"type":"message","id":"broken"', { headers: { "content-type": "application/json", "request-id": "req_broken" } }));
    await expect(f.send()).rejects.toThrow(SyntaxError);
    f.reply(undefined);
    expect((await f.send()).capture.body.diagnostics.previous_message_id).toBe("msg_1");
    // Captured September 30: the compaction repeats the last main request's position, the next main request
    // continues from that request and reports the compaction once.
    await f.plugin.emit({ type: "session.compaction.started", data: { sessionID: "ses_root", reason: "manual" } });
    const compaction = await f.send(await f.prepare("ses_root", "compaction"));
    expect(compaction.capture.headers.get("x-claude-code-compaction")).toBe("manual");
    expect(compaction.capture.body.diagnostics.previous_message_id).toBe("msg_1");
    await f.plugin.emit({ type: "session.compaction.ended", data: { sessionID: "ses_root", reason: "manual" } });
    const compacted = await f.send();
    expect(compacted.capture.headers.get("x-claude-code-context-compacted")).toBe("manual");
    expect(compacted.capture.body.diagnostics.previous_message_id).toBe("msg_3");
    expect(compacted.capture.headers.get("x-claude-code-session-id")).toBe(first.capture.headers.get("x-claude-code-session-id"));
    expect((await f.send()).capture.headers.get("x-claude-code-context-compacted")).toBeNull();
    // Native compaction can send before core announces an auto compaction.
    const auto = await f.send(await f.prepare("ses_root", "compaction"));
    expect(auto.capture.headers.get("x-claude-code-compaction")).toBe("auto");
  } finally { f.close(); }
});

test("cancelling a relayed response closes the upstream streaming connection", async () => {
  let closed!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
  const sockets = new Set<net.Socket>();
  const upstream = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => { sockets.delete(socket); closed(); });
    socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n6\r\nhello\n\r\n"));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const relay = createCliRelay();
  try {
    const port = (upstream.address() as net.AddressInfo).port;
    const controller = new AbortController();
    const request = relay.forward(new URL(`http://127.0.0.1:${port}/v1/messages`), { Authorization: "Bearer test" }, "{}", controller.signal);
    const response = await fetch(request);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await Promise.race([upstreamClosed, Bun.sleep(1000).then(() => { throw new Error("upstream stream stayed open"); })]);
  } finally {
    relay.close();
    for (const socket of sockets) socket.destroy();
    upstream.close();
  }
});
