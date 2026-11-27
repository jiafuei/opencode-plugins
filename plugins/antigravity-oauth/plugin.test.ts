import { describe, expect, mock, setSystemTime, test } from "bun:test";
import plugin from "./server.ts";
import { ANTIGRAVITY_DAILY_ENDPOINT as DAILY, COMPACTION_ON_DEMAND, COMPACTION_PROMPT, WIRE_MODEL_HEADER, localTimestamp } from "./wire.ts";

// Route the native-framed transports through the global fetch the tests mock.
mock.module("./transport.ts", () => {
  const viaGlobalFetch = ((url: string, init: RequestInit) => globalThis.fetch(url, init)) as typeof fetch;
  return { goFetch: viaGlobalFetch, nodeFetch: viaGlobalFetch };
});

interface StoredCredential {
  type: string;
  methodID?: string;
  access: string;
  refresh: string;
  expires: number;
  metadata?: Record<string, unknown>;
}

interface RecordedCall {
  url: string;
  init: RequestInit;
}

/** Fake plugin context capturing registrations; `send()` runs the session HTTP hooks like core does. */
function makeHarness(credential: StoredCredential | undefined, options: Record<string, unknown> = {}, context: unknown[] = []) {
  let current = credential;
  const hooks: Record<string, (evt: any) => unknown> = {};
  const transforms: Record<string, (editor: any) => void> = {};
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  let reloaded!: () => void;
  const firstReload = new Promise<void>((resolve) => (reloaded = resolve));
  const ctx = {
    options,
    integration: {
      transform: async (callback: any) => void (transforms.integration = callback),
      connection: {
        active: async () => (current ? { type: "credential", id: "cred-1", label: "", method: "oauth" } : undefined),
        resolve: async () => current,
      },
    },
    provider: {
      transform: async (callback: any) => void (transforms.provider = callback),
      reload: async () => reloaded(),
    },
    websearch: {
      transform: async (callback: any) => void (transforms.websearch = callback),
      reload: async () => {},
    },
    rpc: { register: async () => {} },
    session: {
      hook: async (name: string, callback: any) => {
        const previous = hooks[`session.${name}`];
        hooks[`session.${name}`] = async (event) => {
          await previous?.(event);
          await callback(event);
        };
      },
      context: async () => context,
    },
    event: {
      subscribe: async function* () {
        while (true) {
          while (pending.length) yield pending.shift();
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    },
  } as any;

  let setup: Promise<void> | undefined;
  const ready = () =>
    (setup ??= (async () => {
      // Startup discovery must not reach the network.
      const original = globalThis.fetch;
      globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
      try {
        await plugin.setup(ctx);
        await firstReload;
      } finally {
        globalThis.fetch = original;
      }
    })());

  return {
    ready,
    hooks,
    setCredential(next: StoredCredential | undefined) {
      current = next;
    },
    async emit(event: unknown) {
      pending.push(event);
      wake?.();
      await Bun.sleep(0);
    },
    /** Run a registered transform against a recording editor. */
    async edit(name: string, editor: Record<string, unknown>) {
      await ready();
      transforms[name]!(editor);
    },
    /** Dispatch a native Gemini request through the http.request/http.response hooks. */
    async send(sessionID: string, request: Request, kind = "primary"): Promise<Response> {
      await ready();
      const before = { sessionID, kind, request };
      await hooks["session.http.request"]!(before);
      const sent = before.request;
      const after = {
        sessionID,
        kind,
        request: sent,
        response: await fetch(sent.url, { method: sent.method, headers: sent.headers, body: await sent.clone().text() }),
      };
      await hooks["session.http.response"]!(after);
      return after.response;
    },
  };
}

/** Install a global fetch mock recording calls and scripting responses. */
function mockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { calls: RecordedCall[]; restore: () => void } {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), init });
    return await handler(String(url), init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function sseResponse(events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** A request as OpenCode's native Gemini client issues it for a model/variant overlay. */
function nativeRequest(wireModelId: string, body: Record<string, any>, headers: Record<string, string> = {}) {
  const modelId = wireModelId.replace(/-(low|medium|high)$/, "");
  return new Request(`${DAILY}/models/${modelId}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": "at-live",
      [WIRE_MODEL_HEADER]: wireModelId,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const OAUTH_AUTH: StoredCredential = {
  type: "oauth",
  methodID: "browser",
  access: "at-live",
  refresh: "rt",
  expires: Date.now() + 600_000,
  metadata: { projectId: "proj-42" },
};

async function readStream(response: Response): Promise<string> {
  return await new Response(response.body).text();
}

describe("provider registration", () => {
  test("registers the static catalog backed by the native Gemini client", async () => {
    const harness = makeHarness(undefined);
    let added: any;
    await harness.edit("provider", { add: (definition: unknown) => (added = definition) });
    expect(added.info).toMatchObject({
      id: "google-antigravity",
      integrationID: "google-antigravity",
      name: "Google Antigravity",
      activation: "auto",
      package: "@opencode/ai/providers/google",
      settings: { baseURL: DAILY },
    });
    expect(added.sourceConnection).toBeUndefined();
  });

  test("an OAuth connection binds the discovered inventory to that connection", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    await harness.ready();
    const entry = (displayName: string) => ({ displayName, maxTokens: 1_000_000, maxOutputTokens: 128_000 });
    const mock = mockFetch((url, init) => {
      expect(url).toBe(`${DAILY}/v1internal:fetchAvailableModels`);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer at-live");
      expect(JSON.parse(String(init.body))).toEqual({ project: "proj-42" });
      return Response.json({
        models: {
          "claude-x-low": entry("Claude X (Low)"),
          "claude-x-high": entry("Claude X (High)"),
          "tab-only": entry("Tab"),
          "gemini-pro-orchestrator": entry("Orchestrator"),
        },
        agentModelSorts: [{ groups: [{ modelIds: ["claude-x-high", "claude-x-low", "gemini-pro-orchestrator", "missing"] }] }],
      });
    });
    try {
      await harness.emit({ type: "credential.switched", data: { integrationID: "google-antigravity" } });
      await Bun.sleep(10);
      let added: any;
      await harness.edit("provider", { add: (definition: unknown) => (added = definition) });
      // Only the native agent picker's models are offered, without Orchestrator entries.
      expect(added.models.map((model: any) => model.id)).toEqual(["claude-x"]);
      expect(added.models[0].variants.map((variant: any) => variant.id)).toEqual(["low", "high"]);
      expect(added.sourceConnection).toMatchObject({ type: "credential", id: "cred-1" });
    } finally {
      mock.restore();
    }
  });

  test("failed discovery keeps the static catalog", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    let added: any;
    await harness.edit("provider", { add: (definition: unknown) => (added = definition) });
    expect(added.sourceConnection).toBeUndefined();
    expect(added.models.map((model: any) => model.id)).toContain("claude-opus-5-5");
  });
});

describe("OAuth methods", () => {
  const methods = async () => {
    const registered: any[] = [];
    await makeHarness(undefined).edit("integration", {
      update: () => {},
      method: { update: (input: unknown) => registered.push(input) },
    });
    return {
      browser: registered.find((entry) => entry.method.id === "browser"),
      paste: registered.find((entry) => entry.method.id === "paste"),
    };
  };
  const loginResponses = () => {
    let call = 0;
    return mockFetch(() => {
      call++;
      if (call === 1) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
      if (call === 2) return Response.json({ email: "me@example.com" });
      return Response.json({
        currentTier: { id: "free-tier" },
        cloudaicompanionProject: "project-1",
      });
    });
  };

  test("browser method binds the callback server before returning", async () => {
    const { browser } = await methods();
    const browserFetch = globalThis.fetch;
    const authorization = await browser.authorize({});
    const url = new URL(authorization.url);
    const state = url.searchParams.get("state");
    // Native flow: localhost on an ephemeral port.
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("localhost");
    expect(redirect.pathname).toBe("/oauth-callback");
    expect(authorization.mode).toBe("auto");
    const callbackUrl = `http://127.0.0.1:${redirect.port}/oauth-callback`;

    const mock = loginResponses();
    try {
      const response = await browserFetch(`${callbackUrl}?code=code-1&state=${state}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Sign-in complete");
      const credential = await authorization.callback;
      expect(credential).toMatchObject({
        type: "oauth",
        methodID: "browser",
        access: "at",
        refresh: "rt",
        metadata: { projectId: "project-1", email: "me@example.com" },
      });
    } finally {
      mock.restore();
    }

    // The callback always tears the listener down.
    await Bun.sleep(5);
    await expect(browserFetch(callbackUrl)).rejects.toThrow();
  });

  test("paste method exchanges a complete failed-redirect URL", async () => {
    const { paste } = await methods();
    const authorization = await paste.authorize({});
    const url = new URL(authorization.url);
    const state = url.searchParams.get("state");

    const mock = loginResponses();
    try {
      const credential = await authorization.callback(
        `${url.searchParams.get("redirect_uri")}?code=code-1&state=${state}&scope=profile`,
      );
      expect(credential).toMatchObject({ type: "oauth", methodID: "paste", access: "at", metadata: { projectId: "project-1" } });
    } finally {
      mock.restore();
    }
  });

  test("paste method reports invalid or stale redirect URLs", async () => {
    const { paste } = await methods();
    const authorization = await paste.authorize({});
    await expect(
      authorization.callback("http://localhost:50000/oauth-callback?code=old&state=another-attempt"),
    ).rejects.toThrow(/paste-code login failed: .*matching redirect URL from this login attempt/);
  });

  test("refresh is shared across instances and login methods, including stale callers and retries after failure", async () => {
    const { browser } = await methods();
    const { paste } = await methods();
    let attempt = 0;
    const mock = mockFetch(() =>
      ++attempt === 1
        ? Response.json({ error: "server_error" }, { status: 500 })
        : Response.json({ access_token: "fresh-at", refresh_token: "rt-new", expires_in: 3600 }),
    );
    try {
      const credential = { ...OAUTH_AUTH, refresh: "rt-old" };
      await expect(browser.refresh(credential)).rejects.toThrow("HTTP 500");

      const [refreshed, parallel] = await Promise.all([
        browser.refresh(credential),
        paste.refresh({ ...credential, methodID: "paste", metadata: { projectId: "other-project" } }),
      ]);
      expect(mock.calls).toHaveLength(2);
      expect(refreshed).toMatchObject({
        type: "oauth",
        methodID: "browser",
        access: "fresh-at",
        refresh: "rt-new",
        metadata: { projectId: "proj-42" },
      });
      expect(parallel).toEqual({ ...refreshed, methodID: "paste", metadata: { projectId: "other-project" } });
      expect(await browser.refresh(credential)).toEqual(refreshed);
      expect(mock.calls).toHaveLength(2);

      await browser.refresh({ ...credential, refresh: "separate-refresh" });
      expect(mock.calls).toHaveLength(3);
      expect(new URLSearchParams(String(mock.calls[2]!.init.body)).get("refresh_token")).toBe("separate-refresh");
    } finally {
      mock.restore();
    }
  });
});

describe("web search provider", () => {
  const provider = async (credential: StoredCredential | undefined) => {
    const harness = makeHarness(credential);
    const added: any[] = [];
    await harness.edit("websearch", { add: (definition: unknown) => added.push(definition) });
    return added[0];
  };

  test("is only offered while an OAuth connection exists", async () => {
    expect(await provider(undefined)).toBeUndefined();
  });

  test("dispatches the captured native web search operation", async () => {
    const search = await provider(OAUTH_AUTH);
    const mock = mockFetch(() =>
      Response.json({
        response: {
          candidates: [
            {
              content: { parts: [{ thoughtSignature: "opaque" }, { text: "Grounded answer. More." }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: "Example", uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/source" } },
                  { web: { uri: "https://example.org/other" } },
                ],
                groundingSupports: [
                  { segment: { text: "Grounded answer." }, groundingChunkIndices: [0] },
                  { segment: { text: "More." }, groundingChunkIndices: [0] },
                ],
              },
            },
          ],
        },
      }),
    );
    try {
      const signal = new AbortController().signal;
      const results = await search.execute({ query: "latest news" }, { signal });
      expect(mock.calls[0]!.url).toBe(`${DAILY}/v1internal:generateContent`);
      expect(mock.calls[0]!.init.signal).toBe(signal);
      const headers = new Headers(mock.calls[0]!.init.headers);
      expect(headers.get("authorization")).toBe("Bearer at-live");
      expect(headers.get("user-agent")).toBe("antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64; cl=1030252320; auth_method=consumer)");
      expect(JSON.parse(String(mock.calls[0]!.init.body))).toMatchObject({
        project: "proj-42",
        model: "gemini-3.5-flash-lite",
        userAgent: "antigravity",
        requestType: "web_search",
        request: {
          contents: [{ role: "user", parts: [{ text: "latest news" }] }],
          systemInstruction: {
            role: "user",
            parts: [{ text: expect.stringContaining("You MUST perform a web search") }],
          },
          generationConfig: { candidateCount: 1 },
          tools: [{ googleSearch: { enhancedContent: { imageSearch: { maxResultCount: 5 } } } }],
        },
      });
      expect(results).toEqual([
        {
          url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/source",
          title: "Example",
          content: "Grounded answer. More.",
          time: {},
        },
        { url: "https://example.org/other", time: {} },
      ]);
    } finally {
      mock.restore();
    }
  });

  test("surfaces native web search in-band errors", async () => {
    const search = await provider(OAUTH_AUTH);
    const mock = mockFetch(() =>
      Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota exhausted" } }),
    );
    try {
      await expect(search.execute({ query: "latest news" }, { signal: new AbortController().signal })).rejects.toThrow(
        /Cloud Code Assist error \(RESOURCE_EXHAUSTED\): quota exhausted/,
      );
    } finally {
      mock.restore();
    }
  });
});

describe("session HTTP hooks", () => {
  test("rewrites native Gemini requests into the Cloud Code Assist envelope and unwraps SSE", async () => {
    const harness = makeHarness(OAUTH_AUTH, { trajectoryAcls: true });
    const args = {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
      tools: [],
    };
    const chunk = {
      response: { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }], responseId: "resp-9" },
      traceId: "trace-9",
    };
    const mock = mockFetch((url) => (url.includes("streamGenerateContent") ? sseResponse([chunk]) : Response.json({})));
    try {
      const response = await harness.send(
        "ses-1",
        nativeRequest("claude-opus-5-5-high", args, { "x-opencode-session": "ses-1", "x-custom-trace": "trace-1" }),
      );
      // The trajectory's ACL is granted before its first agent request.
      expect(mock.calls[0]!.url).toBe(`${DAILY}/v1internal:writeTrajectoryAcls`);
      const call = mock.calls[1]!;
      expect(call.url).toBe(`${DAILY}/v1internal:streamGenerateContent?alt=sse`);
      // Only the native inference header set reaches the wire.
      const headers = new Headers(call.init.headers);
      expect([...headers.keys()].sort()).toEqual(["accept-encoding", "authorization", "content-type", "user-agent"]);
      expect(headers.get("accept-encoding")).toBe("gzip");
      expect(headers.get("authorization")).toBe("Bearer at-live");
      expect(headers.get("user-agent")).toBe("antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64; cl=1030252320; auth_method=consumer)");

      const wireBody = JSON.parse(String(call.init.body));
      expect(wireBody).toMatchObject({ project: "proj-42", model: "claude-opus-5-5-high", userAgent: "antigravity", requestType: "agent" });
      expect(wireBody.requestId).toMatch(/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/2$/);
      expect(wireBody.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
      expect(wireBody.request.labels.model_enum).toBe("MODEL_PLACEHOLDER_M402");
      expect(JSON.parse(String(mock.calls[0]!.init.body))).toEqual({ trajectoryId: wireBody.request.labels.trajectory_id });

      // Raw Gemini chunks reach the native parser.
      const output = await readStream(response);
      const dataLine = output.trim().split("\n").at(-1)!.replace(/^data:\s*/, "");
      expect(JSON.parse(dataLine)).toEqual(chunk.response);

      expect(mock.calls).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  test("unknown and upstream-disabled models fail before generation", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    await expect(harness.send("ses-1", nativeRequest("claude-opus-4-6-thinking", { contents: [] }))).rejects.toThrow(
      /not in the current model catalog/,
    );
    const mock = mockFetch(() =>
      Response.json({
        models: {
          "gemini-x-disabled": { displayName: "Gemini X", disabled: true, tagDescription: "Gemini X is Ultra-only.", maxTokens: 1, maxOutputTokens: 1 },
        },
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-x-disabled"] }] }],
      }),
    );
    try {
      await harness.emit({ type: "credential.switched", data: { integrationID: "google-antigravity" } });
      await Bun.sleep(10);
      await expect(harness.send("ses-1", nativeRequest("gemini-x-disabled", { contents: [] }))).rejects.toThrow(/Ultra-only/);
    } finally {
      mock.restore();
    }
  });

  test("OpenCode retries stay on the daily endpoint after a failure", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    let attempts = 0;
    const mock = mockFetch(() => {
      if (attempts++ === 0) return new Response("overloaded", { status: 503 });
      return sseResponse([{ response: { candidates: [{ finishReason: "STOP" }] } }]);
    });
    try {
      const send = () => harness.send("ses-fail", nativeRequest("gemini-3.8-flash-low", { contents: [], tools: [] }));
      expect((await send()).status).toBe(503);
      await readStream(await send()); // core's retry
      await readStream(await send());
      const generations = mock.calls.filter((call) => call.url.includes("streamGenerateContent"));
      expect(generations.map((call) => new URL(call.url).origin)).toEqual([DAILY, DAILY, DAILY]);
    } finally {
      mock.restore();
    }
  });

  test("side calls are off by default", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    const chunk = { response: { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }] }, traceId: "t" };
    const mock = mockFetch(() => sseResponse([chunk]));
    try {
      await readStream(await harness.send("ses-quiet", nativeRequest("gemini-3.8-flash-low", { contents: [], tools: [] })));
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(["/v1internal:streamGenerateContent"]);
    } finally {
      mock.restore();
    }
  });

  test("a rejected trajectory ACL does not block generation and is retried", async () => {
    const harness = makeHarness(OAUTH_AUTH, { trajectoryAcls: true });
    const mock = mockFetch((url) => (url.includes("writeTrajectoryAcls") ? new Response("denied", { status: 403 }) : sseResponse([])));
    try {
      await readStream(await harness.send("ses-acl", nativeRequest("gemini-3.8-flash-low", { contents: [] })));
      await readStream(await harness.send("ses-acl", nativeRequest("gemini-3.8-flash-low", { contents: [] })));
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual([
        "/v1internal:writeTrajectoryAcls",
        "/v1internal:streamGenerateContent",
        "/v1internal:writeTrajectoryAcls",
        "/v1internal:streamGenerateContent",
      ]);
    } finally {
      mock.restore();
    }
  });

  test("compaction continues the primary trajectory and execution, like the native client", async () => {
    const harness = makeHarness(OAUTH_AUTH, { trajectoryAcls: true });
    let attempts = 0;
    const mock = mockFetch((url) => {
      if (url.includes("writeTrajectoryAcls")) return new Response("{}");
      return attempts++ === 0 ? new Response("retry", { status: 503 }) : sseResponse([]);
    });
    const turn = (text: string) => ({ role: "user", parts: [{ text }] });
    const send = async (contents: unknown[]) => {
      await readStream(await harness.send("ses-compact", nativeRequest("gemini-3.8-flash-low", { contents })));
      const call = mock.calls.filter((call) => call.url.includes("streamGenerateContent")).at(-1)!;
      return { url: call.url, body: JSON.parse(String(call.init.body)) };
    };
    try {
      await send([turn("first")]);
      const before = await send([turn("first"), turn("second")]);
      const labels = before.body.request.labels;
      expect(labels.last_execution_id).toBeDefined();

      await harness.emit({ type: "session.compaction.ended", data: { sessionID: "ses-compact", reason: "auto" } });
      const window = [turn("<CONTEXT_SUMMARY>\nsummary\n</CONTEXT_SUMMARY>"), turn("second")];
      const after = await send(window);
      expect(after.body.request.contents[0]).toEqual(window[0]);
      expect(after.body.request.labels).toMatchObject({
        trajectory_id: labels.trajectory_id,
        last_execution_id: labels.last_execution_id,
      });
      expect(Number(after.body.request.labels.last_step_index)).toBeGreaterThan(Number(labels.last_step_index));
      expect(after.body.request.sessionId).toBe(before.body.request.sessionId);
      expect(new URL(after.url).origin).toBe(DAILY);
      expect(mock.calls.filter((call) => call.url.includes("writeTrajectoryAcls"))).toHaveLength(1);

      // The next new turn starts an execution as usual.
      const next = await send([...window, turn("third")]);
      expect(next.body.request.labels.last_execution_id).not.toBe(labels.last_execution_id);
    } finally {
      mock.restore();
    }
  });

  test("restores stored Gemini signatures across families without restoring Claude or interrupted state", async () => {
    const model = (id: string) => ({ providerID: "google-antigravity", id });
    const originals = [
      { id: "gemini", type: "assistant", model: model("gemini-4-argon"), finish: "stop", content: [
        { type: "text", text: "same reply", native: { thoughtSignature: "argon-text" } },
        { type: "tool", id: "call-1", name: "read", native: { thoughtSignature: "argon-call" } },
      ] },
      { id: "claude", type: "assistant", model: model("claude-opus-5-5"), finish: "stop", content: [
        { type: "text", text: "same reply", native: { thoughtSignature: "claude-text" } },
      ] },
      { id: "cut", type: "assistant", model: model("gemini-4-hydrogen"), content: [
        { type: "text", text: "partial", native: { thoughtSignature: "partial-signature" } },
      ] },
    ];
    const harness = makeHarness(OAUTH_AUTH, {}, originals);
    await harness.ready();
    const messages = () => [
      { id: "gemini", role: "assistant", content: [
        { type: "text", text: "same reply" },
        { type: "tool-call", id: "call-1", name: "read", input: {} },
      ] },
      { id: "claude", role: "assistant", content: [{ type: "text", text: "same reply" }] },
      { id: "cut", role: "assistant", content: [{ type: "text", text: "partial" }] },
    ];
    for (const id of ["gemini-4-hydrogen", "gemini-3.8-flash"]) {
      const event: any = { sessionID: "switch", model: model(id), messages: messages() };
      await harness.hooks["session.context"]!(event);
      expect(event.messages[0].content.map((part: any) => part.providerMetadata.google.thoughtSignature)).toEqual(["argon-text", "argon-call"]);
      expect(event.messages[1].content[0].providerMetadata).toBeUndefined();
      expect(event.messages[2].content[0].providerMetadata).toBeUndefined();
    }
    const claude: any = { sessionID: "switch", model: model("claude-opus-5-5"), messages: messages() };
    await harness.hooks["session.context"]!(claude);
    expect(claude.messages).toEqual(messages());
  });

  test("ordinary compaction preserves OpenCode's settings and converts failed tool results", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    await harness.ready();
    const mock = mockFetch(() => sseResponse([]));
    const args = {
      contents: [
        { role: "user", parts: [{ text: "task" }] },
        { role: "model", parts: [{ functionCall: { id: "failed-1", name: "read", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { id: "failed-1", name: "read", response: { content: "not found" } } }] },
        { role: "user", parts: [{ text: "OpenCode summary prompt" }] },
      ],
      systemInstruction: { parts: [{ text: "OpenCode instructions" }] },
      generationConfig: { temperature: 0.2, maxOutputTokens: 1234, thinkingConfig: { thinkingBudget: 0 } },
      toolConfig: { functionCallingConfig: { mode: "NONE" } },
    };
    try {
      await harness.hooks["session.compaction"]!({
        sessionID: "ses-ordinary",
        model: { providerID: "google-antigravity", id: "gemini-4-hydrogen" },
        messages: [{
          role: "tool",
          content: [{ type: "tool-result", id: "failed-1", name: "read", result: { type: "error", value: "not found" } }],
        }],
      });
      await readStream(await harness.send("ses-ordinary", nativeRequest("gemini-4-hydrogen-high", args), "compaction"));
      const body = JSON.parse(String(mock.calls.at(-1)!.init.body));
      expect(body.model).toBe("gemini-4-hydrogen-high");
      expect(body.request.generationConfig).toEqual(args.generationConfig);
      expect(body.request.systemInstruction).toEqual({ role: "user", parts: [{ text: "OpenCode instructions" }] });
      expect(body.request.toolConfig).toEqual(args.toolConfig);
      expect(body.request.contents[0]).toEqual(args.contents[0]);
      expect(body.request.contents.at(-1)).toEqual(args.contents.at(-1));
      expect(body.request.contents[2].parts[0].functionResponse.response).toEqual({ error: "not found" });
      await readStream(await harness.send("ses-ordinary", nativeRequest("gemini-4-hydrogen-high", args)));
      const agent = JSON.parse(String(mock.calls.at(-1)!.init.body));
      expect(agent.request.contents[2].parts[0].functionResponse.response).toEqual({ error: "not found" });
    } finally {
      mock.restore();
    }
  });

  test("native compaction sends the native prompt and installs the native summary window", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    const mock = mockFetch(() => sseResponse([]));
    const now = new Date("2026-11-27T02:40:56Z");
    setSystemTime(now);
    const turn = (text: string) => ({ role: "user", parts: [{ text }] });
    const message = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
    const resume = (requests: string[]) => ({
      role: "user",
      content: [{
        type: "text",
        text: `<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\nThis summary was generated at ${localTimestamp(now.getTime())}.\n\n# User Requests\nThe following were the most recent user requests in chronological order:\n${requests.map((text, index) => `${index + 1}. ${text}`).join("\n")}\n\n# Previous Session Summary:\n<summary>S</summary>\n</CONTEXT_SUMMARY>`,
        metadata: { requests },
      }],
    });
    const compact = async (messages: unknown[], retained: unknown[]) => {
      const event: Record<string, any> = {
        sessionID: "ses-native",
        messages,
        retained,
        send: async () => {
          const contents = [turn("a"), { role: "model", parts: [{ text: "ok" }] }, turn("b")];
          await readStream(await harness.send("ses-native", nativeRequest("gemini-3.8-flash-medium", { contents }), "compaction"));
          return { content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "<summary>S</summary>" }] };
        },
      };
      await harness.hooks["session.experimental.compaction.native"]!(event);
      return event.result.replacement;
    };
    try {
      await readStream(await harness.send("ses-native", nativeRequest("gemini-3.8-flash-medium", { contents: [turn("a")] })));
      const primary = JSON.parse(String(mock.calls.at(-1)!.init.body));
      const first = await compact(
        [message("user", "a"), message("assistant", "ok"), message("user", "b")],
        [message("user", "a"), message("user", "b")],
      );
      // The checkpoint is a labelled step of the primary trajectory.
      const body = JSON.parse(String(mock.calls.at(-1)!.init.body));
      expect(body).toMatchObject({ model: "gemini-3.8-flash-medium", requestType: "checkpoint" });
      const [, agentId, , trajectoryId, step] = primary.requestId.split("/");
      expect(body.requestId).toMatch(new RegExp(`^checkpoint/${agentId}/\\d+/${trajectoryId}/\\d+$`));
      expect(Number(body.requestId.split("/").at(-1))).toBeGreaterThan(Number(step));
      expect(body.request.labels.trajectory_id).toBe(trajectoryId);
      expect(body.request.sessionId).toBe(primary.request.sessionId);
      expect(body.request.contents[0]).toEqual(primary.request.contents[0]);
      expect(body.request.contents.at(-1)).toEqual({ role: "user", parts: [{ text: COMPACTION_PROMPT }] });
      // An automatic compaction keeps the request in progress after the summary.
      expect(first).toEqual([resume(["a", "b"]), message("user", "b")]);

      // Earlier requests come from the previous summary message, never the summary text itself.
      const latest = {
        role: "user",
        content: [{ type: "text", text: "c" }, { type: "media", media: { source: { type: "url", url: "https://x/c.png", mediaType: "image/png" } } }],
      };
      const second = await compact([...first, message("assistant", "ok"), latest], [latest]);
      expect(second).toEqual([resume(["a", "b", "c"]), latest]);

      // Compacting again before another user request keeps that window's latest request.
      expect(await compact([...second, message("assistant", "more")], [])).toEqual(second);

      // A user-triggered compaction adds the on-demand note, and its window is the summary alone.
      await harness.emit({ type: "session.compaction.started", data: { sessionID: "ses-native", reason: "manual" } });
      const manual = await compact([...second, message("assistant", "more")], []);
      expect(JSON.parse(String(mock.calls.at(-1)!.init.body)).request.contents.at(-1)).toEqual({
        role: "user",
        parts: [{ text: COMPACTION_PROMPT + COMPACTION_ON_DEMAND }],
      });
      expect(manual).toEqual([resume(["a", "b", "c"])]);
    } finally {
      setSystemTime();
      mock.restore();
    }
  });

  test("session deletion and credential switches reset the identity chain", async () => {
    const harness = makeHarness(OAUTH_AUTH);
    const mock = mockFetch((url) =>
      url.includes("fetchAvailableModels") ? new Response("unavailable", { status: 503 }) : sseResponse([{ response: { candidates: [] } }]),
    );
    const turn = (text: string) => ({ role: "user", parts: [{ text }] });
    try {
      const send = async (sessionID: string, contents: unknown[], access = "at-live") => {
        await readStream(await harness.send(sessionID, nativeRequest("gemini-3.8-flash-low", { contents, tools: [] }, { "x-goog-api-key": access })));
        const dispatched = mock.calls.filter((call) => call.url.includes("streamGenerateContent")).at(-1)!;
        return { envelope: JSON.parse(String(dispatched.init.body)), headers: new Headers(dispatched.init.headers) };
      };
      const first = await send("ses-a", [turn("a")]);
      const second = await send("ses-a", [turn("a"), turn("b")]);
      expect(second.envelope.request.labels.trajectory_id).toBe(first.envelope.request.labels.trajectory_id);
      expect(second.envelope.request.labels.last_execution_id).toBeDefined();

      await harness.emit({ type: "session.deleted", data: { sessionID: "ses-a" } });
      const afterDelete = await send("ses-a", [turn("a"), turn("b")]);
      expect(afterDelete.envelope.request.labels.trajectory_id).not.toBe(first.envelope.request.labels.trajectory_id);
      expect(afterDelete.envelope.request.labels.last_execution_id).toBeUndefined();

      harness.setCredential({ ...OAUTH_AUTH, access: "at-other", metadata: { projectId: "proj-other" } });
      await harness.emit({ type: "credential.switched", data: { integrationID: "google-antigravity" } });
      await Bun.sleep(10);
      const afterSwitch = await send("ses-a", [turn("a")], "at-other");
      expect(afterSwitch.envelope.project).toBe("proj-other");
      expect(afterSwitch.envelope.request.labels.trajectory_id).not.toBe(afterDelete.envelope.request.labels.trajectory_id);
      expect(afterSwitch.headers.get("authorization")).toBe("Bearer at-other");
    } finally {
      mock.restore();
    }
  });
});
