# Computer use

Lets OpenCode's model see and control your desktop through the `tools.computer` Code Mode namespace. The Rust helper
(`native/`) captures the screen and drives the mouse and keyboard.

Supported setups: Windows with the OpenCode server in WSL2, and macOS with OpenCode running natively. Only the
primary display is used.

## Tools

Await actions in order in one `execute` call. Return the observation needed for the next decision:

```js
await tools.computer.key({ window: "Firefox", keys: "ctrl+l" })
await tools.computer.type({ text: "example.com" })
await tools.computer.key({ keys: "Return" })
return await tools.computer.screenshot({})
```

| Tool | Input |
|---|---|
| `computer.screenshot` | — also lists the frontmost window, keyboard focus and the open windows |
| `computer.zoom` | `x0`, `y0`, `x1`, `y1` — a region at full resolution, for reading small text |
| `computer.tree` | `find?`, `window?` — accessibility tree of the foreground window, or of any window by title, as text with element IDs; `find` lists only matching elements |
| `computer.read` | `element`, `offset?` — full text of one tree element, paged |
| `computer.click` | `element` or `x`, `y`; `button?` (`left`/`right`/`middle`), `count?` (1–3), `invoke?` (default false) |
| `computer.move` | `element` or `x`, `y` — hover |
| `computer.drag` | `start_element` or `start_x`, `start_y`; `end_element` or `end_x`, `end_y` — left-button drag |
| `computer.scroll` | `element` or `x`, `y`; `direction` (`up`/`down`/`left`/`right`), `amount` (wheel clicks) |
| `computer.type` | `text`, `element?`, `window?` — Unicode, layout-independent; focuses `element` / raises `window` first |
| `computer.focus` | `title` — bring a window to the front (exact title, else substring) |
| `computer.key` | `keys` chord like `"ctrl+s"`, `"super"`, `"Return"` (case-insensitive, xdotool-style names), `repeat?`, `window?` |
| `computer.wait` | `find`, `window?`, `timeoutMs?` → `{ element }`; or `seconds` → focus receipt |

Actions return a short text receipt with the frontmost window and keyboard focus. Only `screenshot` and `zoom`
return images. If the app is still loading or animating, call `wait` before observing or acting on the new UI.
Coordinates are pixels in the latest full screenshot; the plugin handles display scaling.

After a transition, wait for the next control instead of reusing its old coordinates:

```js
const save = await tools.computer.wait({ window: "Export", find: "Save", timeoutMs: 3000 })
await tools.computer.click({ element: save.element })
```

`find` matches an exact accessible name, ignoring case. The helper samples locally until the same enabled control
has unchanged bounds and its center hits the control or a child. Multiple reachable matches are an error. On a
timeout, inspect a fresh tree or screenshot: the control may be clipped, covered, or unavailable to accessibility
hit testing. A successful wait or new tree replaces the previous element IDs. A fixed delay keeps them.

To activate a control in a background window, read `computer.tree({ window: "App title" })`, then call
`computer.click({ element: 42, invoke: true })` with its element ID. This uses Windows UI Automation's InvokePattern
or macOS AXPress without raising the window or moving the pointer. The app may still bring itself forward. Invocation
only supports a single left-click activation by element ID, without coordinates; unsupported controls return an error,
never a foreground mouse-click fallback. Read the target window's tree again to inspect background changes.

Screenshots are the main way the model sees the screen. The accessibility tree (`computer.tree`) helps it target
small or crowded controls exactly and read text: it lists the controls of a window with IDs that the click, move,
drag, scroll, and type tools accept. Some apps expose little or nothing there:

- Apps that draw their own UI (games, canvas apps, some custom toolkits) have no useful tree; the model falls back to
  screenshots and x/y.
- Browsers and Electron apps (Chrome, Edge, Firefox, Slack, Discord, VS Code) start their accessibility support on
  first access, so the first tree can be slow or empty; a later call shows more.
- On macOS, minimized windows and windows on other Spaces can't be focused or read.

See [DESIGN.md](DESIGN.md) for how the tools, tree, and helper work.

## Overlay

While OpenCode drives the computer, the primary display gets a glowing orange border and a banner at the top saying
what it is doing, e.g. `OpenCode is using your computer · Typing in Slack`. The overlay appears with the first action
and hides after 10 seconds without another, or when every session that used the computer stops. Typed text is never
shown. The overlay is click-through and never takes focus. On Windows it appears in the model's screenshots, and the
model is told it is OpenCode's own overlay.

## Build the helper (Windows / WSL)

From WSL, with the Windows Rust toolchain (MSVC target). Replace `<username>` with your Windows user folder name:

```sh
cd plugins/computer-use/native
"/mnt/c/Users/<username>/.cargo/bin/cargo.exe" build --release --target-dir 'C:\Users\<username>\AppData\Local\Temp\computer-use-target'
mkdir -p ../bin && cp "/mnt/c/Users/<username>/AppData/Local/Temp/computer-use-target/release/computer-use-helper.exe" ../bin/
```

The source can stay on the Linux filesystem; only the target directory lives on the Windows side. The plugin runs
`bin/computer-use-helper.exe` through WSL interop. Set `COMPUTER_USE_HELPER` to use a different path.

Restart OpenCode after rebuilding. While a helper started from `bin/` is still running, Windows keeps launching the
cached old image for that `\\wsl.localhost` path, even after the file is replaced.

## Build the helper (macOS)

On the Mac, with a Rust toolchain:

```sh
cd plugins/computer-use/native
cargo build --release
mkdir -p ../bin && cp target/release/computer-use-helper ../bin/
```

The plugin runs `bin/computer-use-helper` on macOS.

### Permissions

The helper needs **Screen Recording** and **Accessibility**. macOS grants both to the app that launched OpenCode (your
terminal, e.g. Terminal, iTerm2, Ghostty), not to the helper itself. On the first tool call the helper triggers the
system prompts and every call returns an error naming the missing permission. To grant them:

1. System Settings → Privacy & Security → Screen Recording: enable your terminal app.
2. System Settings → Privacy & Security → Accessibility: enable your terminal app.
3. Quit and reopen the terminal app, then start OpenCode again.

## Load in OpenCode

Add the plugin directory by absolute path to the `plugins` array in `opencode.json`:

```json
{ "plugins": ["/absolute/path/to/opencode-plugins/plugins/computer-use"] }
```

Consider gating the tools with `"permission": { "computer_*": "ask" }`.
