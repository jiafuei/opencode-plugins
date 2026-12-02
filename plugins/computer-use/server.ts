import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";

type Response =
  | {
      id: number;
      ok: true;
      /** Screenshot and zoom. */
      image?: string;
      width?: number;
      height?: number;
      /** Window list and focus on a full screenshot. */
      context?: string;
      /** computer.tree. */
      tree?: string;
      /** Read result or action receipt. */
      text?: string;
      /** Unique target from a successful conditional wait. */
      element?: number;
      screenshot: [number, number];
      native: [number, number];
      scale: number;
    }
  | { id: number; ok: false; error: string };

// Under WSL the helper is a Windows exe run through interop; on macOS it is a native binary.
const HELPER =
  process.env.COMPUTER_USE_HELPER ??
  `${import.meta.dir}/bin/computer-use-helper${process.platform === "darwin" ? "" : ".exe"}`;

const COORDINATES =
  "Coordinates are pixels in the most recent full screenshot of the primary display, not native display pixels.";
// macOS keeps the overlay out of screenshots; Windows can't for a per-pixel transparent window.
const OVERLAY =
  process.platform === "darwin"
    ? ""
    : " The orange glow along the screen edges and the dark banner at the top center are OpenCode's own overlay, not part of any app; clicks pass through them to what is underneath.";
const WINDOW =
  "Window title or part of it, matched like computer.focus: bring it to the front first (verified) so the input cannot land in another app";

// Separate x/y instead of an [x, y] tuple: tuple-form array schemas are rejected by some providers.
// Not Int: the helper rounds. Required numbers use Finite because Number's JSON Schema is a union that drops
// descriptions; optional numbers carry the description on the optional wrapper for the same reason.
// x/y are optional because an element ID can replace them.
const coordinate = (name: string) =>
  Schema.optional(Schema.Number).annotate({
    description: `${name} in pixels of the most recent computer.screenshot image, not native display pixels; omit when passing an element ID`,
  });
const id = (description: string) =>
  Schema.optional(Schema.Number).annotate({
    description: `Element ID from the latest computer.tree ${description}, instead of coordinates. If that tree was read with window, the window comes to the front first.`,
  });

const input = <Fields extends Record<string, Schema.Top & { readonly DecodingServices: never }>>(fields: Fields) =>
  Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(Schema.Struct(fields)));

function startHelper() {
  const proc = Bun.spawn([HELPER], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  return {
    proc,
    async readLine() {
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`computer-use helper exited with code ${await proc.exited}`);
        buffered += value;
      }
      const end = buffered.indexOf("\n");
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return line;
    },
  };
}

export default Plugin.define({
  id: "computer-use",
  setup: async (ctx) => {
    let helper: ReturnType<typeof startHelper> | undefined;
    let queue: Promise<unknown> = Promise.resolve();
    let nextID = 0;
    // Sessions that used the computer and are still running. Hide immediately when all of them stop.
    const using = new Set<string>();

    async function exchange(request: Record<string, unknown>) {
      if (!helper || helper.proc.exitCode !== null) helper = startHelper();
      helper.proc.stdin.write(`${JSON.stringify({ id: ++nextID, ...request })}\n`);
      helper.proc.stdin.flush();
      const response = JSON.parse(await helper.readLine()) as Response;
      if (!response.ok) throw new Error(response.error);
      return response;
    }

    async function send(request: Record<string, unknown>) {
      const response = await exchange(request);
      if (response.element !== undefined) return { output: { element: response.element } };
      if (response.text !== undefined) return { output: response.text };
      const [width, height] = response.screenshot;
      const space = `native ${response.native[0]}x${response.native[1]}, scale ${response.scale.toFixed(4)}`;
      if (response.tree !== undefined)
        return {
          output: `Accessibility tree. @(x,y wxh) bounds are in the ${width}x${height} screenshot space of the primary display (${space}). A new tree or successful target wait replaces these IDs.\n\n${response.tree}`,
        };
      const contract = `Screenshot ${width}x${height} of the primary display (${space}). Coordinates are pixels in this ${width}x${height} image.`;
      const text =
        request.action === "zoom"
          ? `Zoom of screenshot region ${JSON.stringify(request.region)}, shown at ${response.width}x${response.height}. Coordinates stay in full-screenshot space: ${contract}`
          : response.context === undefined
            ? contract
            : `${contract}\n\n${response.context}`;
      return {
        output: text,
        content: [{ type: "file" as const, uri: `data:image/jpeg;base64,${response.image}`, mime: "image/jpeg" }],
      };
    }

    // One desktop, one pointer: helper requests run strictly one after another, even when the model issues parallel
    // calls.
    function enqueue<T>(work: () => Promise<T>) {
      const result = queue.then(work);
      queue = result.catch(() => {});
      return result;
    }

    function call(request: Record<string, unknown>, context: { sessionID: string; signal: AbortSignal }) {
      using.add(context.sessionID);
      return enqueue(() => {
        context.signal.throwIfAborted();
        return send(request);
      });
    }

    const subscription = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: subscription.signal })) {
        if (
          event.type !== "session.execution.succeeded" &&
          event.type !== "session.execution.interrupted" &&
          event.type !== "session.execution.failed"
        )
          continue;
        if (!using.delete(event.data.sessionID) || using.size > 0) continue;
        enqueue(async () => {
          if (helper?.proc.exitCode === null) await exchange({ action: "hide" });
        }).catch((error) => console.error("computer-use: hiding the overlay failed:", error));
      }
    })().catch((error) => {
      if (!subscription.signal.aborted) console.error("computer-use: watching sessions failed:", error);
    });

    await ctx.tool.transform((tools) => {
      tools.namespace({
        name: "computer",
        description: "Control the primary desktop. Await known actions in sequence in one execute call. Action receipts report the frontmost window and keyboard focus; input sent does not mean the UI has settled. After a dialog opens, scrolling, or validation, wait for the next named target or inspect a fresh screenshot before clicking. Use zoom for detail, tree for control IDs, and read for text.",
      });
      const common = {
        options: { namespace: "computer", codemode: true },
        output: Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(Schema.String)),
      } as const;
      tools.add({
        name: "screenshot",
        ...common,
        options: { ...common.options, pinned: true },
        description: `Capture the primary display, with the frontmost window, the element that has keyboard focus, and the open windows front to back (exact titles for computer.focus, including minimized and covered ones).${OVERLAY} ${COORDINATES}`,
        input: { type: "object", additionalProperties: true },
        execute: (_, context) => call({ action: "screenshot" }, context),
      });
      tools.add({
        name: "zoom",
        ...common,
        description: `Show a region of the screen at higher detail, e.g. to read small text. The region and all later coordinates stay in full-screenshot space; zooming does not change what coordinates mean. ${COORDINATES}`,
        input: input({
          x0: Schema.Finite.annotate({ description: "left in screenshot pixels" }),
          y0: Schema.Finite.annotate({ description: "top in screenshot pixels" }),
          x1: Schema.Finite.annotate({ description: "right in screenshot pixels" }),
          y1: Schema.Finite.annotate({ description: "bottom in screenshot pixels" }),
        }),
        execute: ({ x0, y0, x1, y1 }, context) => call({ action: "zoom", region: [x0, y0, x1, y1] }, context),
      });
      tools.add({
        name: "tree",
        ...common,
        description:
          'Read the accessibility tree of the foreground window, or of any window by title (also one in the background), as text: one element per line as [id] role "name" value="…" @(x,y wxh) states, indented by nesting; bounds are in screenshot pixels and only on elements without listed children. For the foreground window, an open menu or popup outside it follows. Use it to target small or crowded controls exactly by element ID with computer.click, computer.move, computer.scroll and computer.drag, or to read text with computer.read. Apps that draw their own UI (games, canvas apps) expose little or nothing; use the screenshot there.',
        input: input({
          find: Schema.optional(Schema.String).annotate({
            description: "Text you can see on screen, such as a button label, a link, or a field name. Lists only elements whose name or value contains it (case-insensitive), each with its parent's name. Prefer this over the full tree when you know what to target.",
          }),
          window: Schema.optional(Schema.String).annotate({
            description: "Window title or part of it, matched like computer.focus; omit for the foreground window. Pointer actions on elements from this tree bring the window to the front first; computer.click with invoke=true activates supported controls without explicitly raising it.",
          }),
        }),
        execute: (args, context) => call({ action: "tree", ...args }, context),
      });
      tools.add({
        name: "read",
        ...common,
        description:
          'Read the full text of one element from the latest computer.tree: the whole page text of a browser Document, the buffer of a terminal or editor (elements with the "text" state), or the complete text of an item cut off with "…(truncated; computer.read [id])". Long text is paged: the result ends with the offset to pass for the next page. Does not act, and keeps the tree\'s IDs valid.',
        input: input({
          element: Schema.Finite.annotate({ description: "Element ID from the latest computer.tree" }),
          offset: Schema.optional(Schema.Number).annotate({ description: "Character offset to start from, as given at the end of the previous page. Defaults to 0." }),
        }),
        execute: ({ element, offset }, context) =>
          call({ action: "read", element: Math.round(element), offset: offset === undefined ? undefined : Math.max(0, Math.round(offset)) }, context),
      });
      tools.add({
        name: "click",
        ...common,
        description: `Move the pointer to an element or a coordinate and click, or activate an element through accessibility with invoke.`,
        input: input({
          element: id("to click at its center"),
          x: coordinate("x"),
          y: coordinate("y"),
          button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
          count: Schema.optional(Schema.Literals([1, 2, 3])).annotate({ description: "1 = click, 2 = double, 3 = triple" }),
          invoke: Schema.optional(Schema.Boolean).annotate({
            description: "Activate through accessibility without moving the pointer. The app may raise its window or move keyboard focus to the control; target the editor explicitly before typing. Requires an element ID and a single left-click. Unsupported controls return an error.",
          }),
        }),
        execute: (args, context) => call({ action: "click", ...args }, context),
      });
      tools.add({
        name: "move",
        ...common,
        description: `Move the pointer to an element or a coordinate without clicking, e.g. to hover and open tooltips or hover menus.`,
        input: input({ element: id("to hover at its center"), x: coordinate("x"), y: coordinate("y") }),
        execute: (args, context) => call({ action: "move", ...args }, context),
      });
      tools.add({
        name: "drag",
        ...common,
        description: `Press the left button at the start point, drag to the end point, and release. Use for moving or resizing windows, selecting text, drag and drop. Each end is an element ID or a coordinate.`,
        input: input({
          start_element: id("to start the drag at"),
          start_x: coordinate("start x"),
          start_y: coordinate("start y"),
          end_element: id("to drop on"),
          end_x: coordinate("end x"),
          end_y: coordinate("end y"),
        }),
        execute: (args, context) => call({ action: "drag", ...args }, context),
      });
      tools.add({
        name: "scroll",
        ...common,
        description: `Scroll the mouse wheel over an element or a point.`,
        input: input({
          element: id("to scroll over"),
          x: coordinate("x"),
          y: coordinate("y"),
          direction: Schema.Literals(["up", "down", "left", "right"]),
          amount: Schema.Finite.annotate({ description: "Wheel clicks, usually 3 lines each; 5 is a good default" }),
        }),
        execute: (args, context) => call({ action: "scroll", ...args, amount: Math.round(args.amount) }, context),
      });
      tools.add({
        name: "type",
        ...common,
        description: `Type text at the keyboard focus. Without element or window, the text goes to whatever app is frontmost. Use computer.key for Enter, Tab, and shortcuts. Returns no screenshot, only the frontmost window and the element that had keyboard focus; call screenshot to check the visual outcome.`,
        input: input({
          text: Schema.String.annotate({ description: "Any Unicode text; works regardless of keyboard layout" }),
          element: Schema.optional(Schema.Number).annotate({ description: "Element ID from the latest computer.tree of the field to focus before typing" }),
          window: Schema.optional(Schema.String).annotate({ description: WINDOW }),
        }),
        execute: (args, context) => call({ action: "type", ...args }, context),
      });
      tools.add({
        name: "focus",
        ...common,
        description: `Bring a top-level window to the front (restoring it if minimized), by title: case-insensitive, an exact title first, else the first window whose title contains the text. If nothing matches, the error lists the open windows' titles; computer.screenshot lists them too. Errors when the OS keeps another app in front.`,
        input: input({ title: Schema.String.annotate({ description: "Window title or part of it" }) }),
        execute: ({ title }, context) => call({ action: "focus", title }, context),
      });
      tools.add({
        name: "key",
        ...common,
        description: `Press a key or key chord. Keys go to the frontmost app unless window is given.`,
        input: input({
          keys: Schema.String.annotate({
            description: `Keys joined with "+", modifiers first, e.g. "Return", "Escape", "Tab", "super" (Windows key), "ctrl+s", "alt+Tab", "Down"; on macOS use cmd for shortcuts, e.g. "cmd+space" (Spotlight), "cmd+c", "cmd+tab". Names are case-insensitive: ctrl, alt/option, shift, super/win/cmd (Windows key on Windows, Command on macOS), Return/Enter, Escape/Esc, Tab, BackSpace, Delete, Home, End, Page_Up, Page_Down, Up, Down, Left, Right, Space, ${process.platform === "darwin" ? "" : "Insert, "}F1-F12, or a single character.`,
          }),
          repeat: Schema.optional(Schema.Number).annotate({ description: "Press the chord this many times (default 1)" }),
          window: Schema.optional(Schema.String).annotate({ description: WINDOW }),
        }),
        execute: ({ repeat, ...args }, context) =>
          call({ action: "key", ...args, repeat: Math.max(1, Math.round(repeat ?? 1)) }, context),
      });
      tools.add({
        name: "wait",
        ...common,
        description: "Wait for one enabled control with this exact accessible name (case-insensitive) and a visible, stationary center. Returns {element} for click/type and replaces the previous tree IDs. Throws on ambiguity or timeout. Alternatively, pass seconds for a fixed delay and a focus receipt.",
        output: Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(Schema.Union([Schema.String, Schema.Struct({ element: Schema.Int })]))),
        input: Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(Schema.Union([
          Schema.Struct({ seconds: Schema.Finite }),
          Schema.Struct({
            find: Schema.NonEmptyString,
            window: Schema.optional(Schema.String).annotate({ description: "Scope to a window by title; it need not exist yet. Omit for the foreground UI." }),
            timeoutMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))).annotate({ description: "Timeout in milliseconds (default 3000, maximum 60000)." }),
          }),
        ]))),
        execute: (args, context) => "find" in args
          ? call({ action: "wait_for", find: args.find, window: args.window, timeout_ms: args.timeoutMs ?? 3000 }, context)
          : call({ action: "wait", seconds: Math.max(0, args.seconds) }, context),
      });
    });

    return async () => {
      subscription.abort();
      helper?.proc.kill();
    };
  },
});
