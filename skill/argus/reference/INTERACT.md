# Interaction

Real Chrome input events (mouse, keyboard, wheel) dispatched via CDP. Element targeting flags are shared with DOM commands ([DOM.md](./DOM.md#element-targeting-shared-by-dom--interaction-commands)): `--selector`, `--testid`, `--ref`, `--text`, `--all`, `--wait`.

## Click / Hover

```bash
argus click app --selector "button.submit"
argus click app --testid "submit-btn"
argus click app --ref e5
argus click app --pos 100,200                       # viewport coords
argus click app --selector "#btn" --pos 10,5        # offset from element top-left
argus click app --selector ".item" --all
argus click app --selector "#btn" --button right    # left|middle|right
argus click app --selector ".delayed" --wait 5s     # poll for selector first
argus hover app --selector ".menu-item"
argus hover app --pos 520,300                       # bare viewport point (canvas apps)
```

## Wait For The Result (`--until`)

Actions wait *after* themselves; reads (`probe`, `eval`, `dom info`, `screenshot`, `logs`, `net`, …) take the same `--until`/`--settle` and wait *before* reading ([EVAL.md](./EVAL.md#wait-then-read---until----settle-on-reads)). Never `sleep` between them.

Two post-action waits replace `sleep`: `--until <expr>` asserts a state (a miss fails), `--settle` waits until the page stops moving (a miss warns). Use `--settle` when you don't know what to wait for, `--until` when you do; both may be combined (settle runs first).

### `--settle`

After the action: the document is `complete` (never the one a navigation left), no request has been open for 500ms (counted from the action at the earliest; streams and requests open >10s are ignored), then the page's optional `window.__argus.settle()` hook resolves to anything but `false`, then two animation frames. `goto`, `reload` and a cross-document `page back/forward` settle by default (unless `--wait domcontentloaded|none` asked to return before load); `--no-settle` skips it but still waits for the new document to parse (its inline scripts ran), so a next step cannot hit the old page or a half-built one. `--settle-timeout` (default 10s) bounds the whole wait. A page that never settles prints `settle: network still busy (2 open requests) after 10s; continuing` and still exits 0; JSON adds `settle: { settled, elapsedMs, network: "quiet"|"busy"|"unknown"|"unsupported", pending?, page: "ready"|"loading"|"busy" }`. `unsupported` means the watcher predates `GET /net/activity` (restart it on the current build) or runs with net capture off; the other phases still apply. `unknown`: the activity probe kept failing, so quiet was never confirmed (not settled).

```bash
argus click app --testid save --settle
argus goto app /checkout                     # settles by default
argus reload app --no-settle                 # return once the new document is parsed, before load
```

Apps with their own idle notion (animations, an internal queue) register it once, so every `--settle` and `wait --settle` honors it:

```js
window.__argus = { settle: async () => { await store.waitIdle(); return true } } // false = not yet, polled again
```

### `--until`

Every action (`click`, `hover`, `drag`, `fill`, `keydown`, `scroll-to`, `reload`, `goto`, `page back/forward`) takes `--until <expr>`: after the action, poll that page expression every 250ms until it is truthy. Throws count as "not yet", so `reload --until "appctl.ready()"` works while the app is still booting. Budget: `--until-timeout <duration>` (default 15s). Use it instead of `sleep`.

```bash
argus click app --testid open-settings --until "document.querySelector('.settings-panel')" --json
argus reload app --until "typeof window.appctl !== 'undefined'" --until-timeout 60s
argus keydown app Escape --until "!document.querySelector('.modal')"
```

- JSON success adds `until: { matched: true, value, iterations, elapsedMs }`.
- A miss exits 1 with `{ ok: false, error: { code: "wait_timeout" }, action, until: { matched: false, lastState, last, lastError? } }`. The action **did** run, so inspect `last` before repeating it. `lastState` names where the last poll stuck: `navigation_pending` (the page never left the document from before the action — the navigation did not start or commit, e.g. a `beforeunload` prompt), `target_missing` (selected iframe never re-created), `target_not_ready` (no execution context yet), `falsy`, `threw`, or `error`.
- Navigating actions (`reload`, `goto`, a cross-document `page back/forward`) are safe against the old page: Chrome acknowledges a reload while the old document still runs, so their polls carry the pre-action document identity (frame id + loader id, `navigatedFrom` in the action's JSON) and the watcher answers `navigation_pending` ("not yet") until a new document commits — for a selected iframe, until the host page committed *and* the iframe was re-created. No `window.__marker` trick needed. Not covered: `back/forward --wait none` (whether the entry replaces the document is unknown) and a `click` that navigates (add `--wait-nav load`).
- With an extension iframe selected, `reload --until` polls inside that iframe once it is re-created; a missing or booting iframe counts as "not yet".
- `-q`/`--quiet` prints nothing on success.

## Drag

```bash
argus drag app --selector "#piece" --by 120,0
argus drag app --selector "canvas" --pos 320,240 --by 80,-30       # start offset inside element
argus drag app --pos 200,300 --to 500,300                          # absolute viewport start/end
argus drag app --ref e7 --by 0,-180 --duration 600ms --steps 30
```

`mousePressed → N × mouseMoved → mouseReleased`, default 250ms / 12 steps. Works for canvas/WebGL games. Exactly one of `--to` / `--by`.

## Fill

```bash
argus fill app --selector "#username" "Bob"
argus fill app --name "title" "Hello"                # --name = --selector "[name=title]"
argus fill app --ref e7 --value "Bob"
argus fill app --selector "#desc" --value-file ./description.txt
echo "hello" | argus fill app --selector "#input" --value-stdin      # or "-" as the value
argus fill app --selector "input[type=text]" --all "reset"
argus fill app --testid name.input "Bob"             # custom element (<wa-input>, <sl-input>): fills the control in its open shadow root
```

Targets `input`, `textarea`, `select`, and `contenteditable`; fires `input`/`change` like a user edit. A custom element is filled through the first such control in its open shadow root (events are `composed`, so the host hears them), else through its own `value` property; anything else fails with `target <x> is not fillable` / `… custom element without a fillable control`.

## Keyboard

```bash
argus keydown app --key Enter
argus keydown app Escape                             # positional key = --key
argus keydown app --key a --selector "#input"        # focus first
argus keydown app Digit1                             # code names work as keys too: KeyA, Numpad5, ArrowUp
argus keydown app --code KeyG --selector "canvas"   # canvas key handler; a non-focusable canvas gets the key via the document
argus keydown app --code KeyG --print-event          # show resolved key/code/keyCode
argus keydown app --code Backquote --shift           # dispatches key "~", code Backquote
argus keydown app --key a --shift --ctrl             # or --modifiers shift,ctrl,alt,meta (--cmd = --meta)
```

- `--key` takes a `KeyboardEvent.key` value (`a`, `1`, `Enter`, `ArrowUp`) **or** a `KeyboardEvent.code` name (`KeyA`, `Digit1`, `Numpad5`) and sends the matching key/code/keyCode (`Digit1` → key `1`, keyCode 49; `Numpad5` → key `5`, keyCode 101, numpad location). `--code` takes code names only. Case-insensitive; aliases `Esc`, `Return`, `Del`, `Up/Down/Left/Right`, `Ctrl`, `Cmd`, `Option`. Codes: `KeyA–Z`, `Digit0–9`, `Numpad0–9`, `NumpadAdd/Subtract/Multiply/Divide/Decimal/Enter/Equal/Comma`, `F1–24`, `Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, `Space`, arrows, `Home/End/PageUp/PageDown/Insert`, `Shift/Control/Alt/MetaLeft|Right`, `CapsLock`, `NumLock`, `ScrollLock`, `Pause`, `PrintScreen`, `ContextMenu`, US punctuation row (`Backquote`, `Minus`, `Equal`, `BracketLeft/Right`, `Backslash`, `Semicolon`, `Quote`, `Comma`, `Period`, `Slash`).
- Unknown names fail with the closest matches: `Unknown key: "Digt1". Did you mean: Digit1?`
- One `keyDown` + one `keyUp`, matching what real presses produce: printable keys (and `Enter`) carry text and fire `keypress`/`input`; non-printing keys go as `rawKeyDown`. `--key Enter` submits a focused form.
- **Focus rule**: Chrome drops keys aimed at an unfocused page but still acks CDP. `keydown` therefore activates a hidden page first (same sticky lock as `page show`) and reports `activated: true`; release with `argus page hide app`. If activation fails it errors `target_not_focused` instead of lying.
- **Element focus**: Without a selector, keys go to the current active element and bubble to its document/window. `--selector` focuses the element first. A target that cannot take focus (a canvas without `tabindex`, a plain div) gets what a click on it gives: focus is released to the document, the key lands on `<body>` and bubbles to window/document listeners (where most games listen), and the reply says `focused: false` (human mode prints a note). Handlers attached to the canvas element itself only fire when it is focusable (`tabindex="0"`). `activated` reports page activation separately.

## Wait For Navigation

`click` and `keydown` accept `--wait-nav [load|domcontentloaded|none]` (bare flag = `load`) and `--nav-timeout <duration>` (default 10s).

```bash
argus click app --selector "a.next" --wait-nav --json
argus keydown app --key Enter --selector "#search" --wait-nav domcontentloaded --nav-timeout 5s
```

Response gains `navigation: { navigated, url, epoch }`. No navigation is **not** an error: `navigated: false` after the timeout (human output: `(no navigation)`). Only the top frame counts. The `epoch` is opened before the interaction, so `argus logs app --since-epoch <epoch>` reads exactly what followed ([LOGS.md](./LOGS.md)).

## Scroll

```bash
argus scroll-to app --selector "#footer"
argus scroll-to app --to 0,1000
argus scroll-to app --selector ".panel" --by 0,500
argus dom scroll app --selector ".feed" --by 0,300     # real wheel input
```

## Dialogs

A pending `alert`/`confirm`/`prompt`/`beforeunload` blocks CDP (`dialog_blocking`). Handle it with `argus dialog status|accept|dismiss|prompt --text …` ([PAGE.md](./PAGE.md#dialogs)).
