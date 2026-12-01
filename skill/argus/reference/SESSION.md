# Scripts And Session Transport

## `argus run` (CLI lines)

Run several commands against one watcher in one process, written exactly as you would type them after `argus`. One `-e` per command keeps it on one bash line — the default for "do three things to a page":

```bash
argus run app -e 'click --testid play --settle' -e 'probe score=appctl.score' -e 'screenshot --out a.png'
# verify a change:
argus run app -e 'reload' -e 'wait --global appctl.ready' -e 'probe url=location.href err=!!window.lastError' -e 'screenshot --out after.png'
# diagnostics: every step runs, one report
argus run app --keep-going -e 'logs --levels error --since 1m' -e 'net --failed-only' -e 'probe ready=!!window.app'
```

Longer scripts go in a heredoc or `--file`:

```bash
argus run app <<'EOF'
# one command per line; the watcher id may be left out; a leading `argus` is ignored
goto /login
fill --selector "#user" "demo"
click --testid submit --settle
eval "location.pathname"
screenshot --out ./after-login.png
EOF
```

```
✓ 1 goto /login (640ms) → {"url":"http://localhost:3000/login",…}
✓ 2 fill --selector "#user" "demo" (35ms) → {"matches":1,"filled":1}
✓ 3 click --testid submit --settle (812ms) → {"matches":1,"clicked":1,"settle":{"settled":true,…}}
✗ 4 eval "nope.x" (2ms): ReferenceError: nope is not defined [eval_exception]
3/5 steps ok; stopped at step 4
```

Quoting is shell-like (`'…'` literal, `"…"` with `\"` escapes, trailing `\` continues a line). Exception: an `eval`/`eval-until`/`wait` line with more operands than `[id] [expression]` keeps its raw text, up to the first unquoted `-x`/`--flag`, as one expression (`eval await app.use("x") --timeout 40s`); an undeclared flag or a word after the flags still fails, with an error that names the quoted spelling. Each step runs with `--json` forced on, as in `session`; the summary shows a bounded preview of its result. Stops at the first failure (exit 1) unless `--keep-going`. `-e` lines run first, then `--file <path>`; stdin is read only when neither is given. `--json` prints `{ ok, watcher, steps: [{ step, cmd, line, ok, durationMs, result | error }] }` (`cmd` is the canonical command path, aliases resolved) (plus `error.code: "run_step_failed"` when a step failed). Commands `session` refuses (below) are refused here too. Every step targets the run's watcher, including commands whose watcher argument is not the first positional. Per-step watchdog: 120s; use `--keep-going` for diagnostics so one failing read does not hide the rest; a step that hits it ends the run (its abandoned work cannot be joined) and the process exits once the report is written.

## `argus session` (JSONL)

`argus session <id>` serves many commands from one process over stdin/stdout. Each one-shot `argus` call pays Node startup plus watcher discovery (~100–200ms); a session pays it once. Use it when a harness issues dozens of sequential commands against one watcher.

```bash
argus session app
argus session app --request-timeout 30s      # default 120s; 0 disables
argus session app --reconnect                # survive watcher restarts under the same id
echo '{"id":1,"cmd":"eval","args":{"expression":"location.href"}}' | argus session app
```

Every request runs the same Commander action as the CLI with `--json` forced on, so `result` matches `argus <cmd> --json` byte for byte.

## Framing

stdin: one JSON object per line. stdout: one JSON object per line, nothing else (human output → stderr). First line, before any request is read:

```json
{ "type": "ready", "protocolVersion": 1, "argusVersion": "0.5.10", "watcher": { "id": "app", "host": "127.0.0.1", "port": 51733 } }
```

### Request

| Field     | Type             | Notes                                                             |
| --------- | ---------------- | ----------------------------------------------------------------- |
| `id`      | string \| number | Echoed on the response. Omit only if you match by order.          |
| `cmd`     | string           | Command path, space-separated; aliases work (`js`, `ext`, `wait`) |
| `args`    | object           | Named arguments (exclusive with `argv`)                           |
| `argv`    | string[]         | Raw CLI tokens (exclusive with `args`)                            |
| `timeout` | string \| number | Per-request watchdog (`"30s"` or ms); `0` disables                |

```json
{"id": 1, "cmd": "eval", "args": {"expression": "location.href"}}
{"id": 2, "cmd": "eval-until", "args": {"expression": "window.APP_READY", "totalTimeout": "30s"}}
{"id": 3, "cmd": "click", "args": {"selector": "button.submit", "waitNav": "load"}}
{"id": 4, "cmd": "drag", "argv": ["--selector", "canvas", "--pos", "320,240", "--by", "80,-30"]}
{"id": 5, "cmd": "screenshot", "args": {"out": "./shot.png"}}
{"id": 6, "cmd": "dom tree", "args": {"selector": "body", "depth": 2}}
{"id": 7, "cmd": "storage local set", "args": {"key": "theme", "value": "dark"}}
{"id": 8, "cmd": "page show", "args": {"policy": "background"}}
{"id": 9, "cmd": "page hide", "args": {"activate": false}}
```

`args` resolve against the command's own definition:

- Options by camelCase, long flag, or short flag (`totalTimeout`, `total-timeout`, `q`).
- Positionals by declared name (`key`/`value`, `role`, `expression`) in declaration order; the watcher id is injected.
- An option beats a positional of the same name.
- Repeatable options take arrays (`{"arg": ["level=10", "mode=fast"]}`); switches take booleans (`{"await": false}` → `--no-await`).

### Response

```json
{"id": 1, "ok": true, "result": {"ok": true, "result": "https://app.example/", "type": "string", "exception": null}, "durationMs": 8}
{"id": 2, "ok": false, "error": {"message": "Total timeout exceeded (30s)", "code": "session_command_failed"}, "exitCode": 1, "durationMs": 30014}
```

- `result` is the command's `--json` document. On failure, `error` carries its `{ message, code }` and `result` (when the command wrote one) keeps the full `ok: false` document, e.g. `action`/`until` after a missed `--until`. NDJSON streams (`eval --interval`) come back as an array with `"stream": true`; non-JSON output as a string with `"raw": true`.
- `stderr` is included when the command wrote any (also mirrored live to the session's stderr).
- Control: `{"cmd": "ping"}` → `{"pong": true, "watcher": "app"}`; `{"cmd": "quit"}` answers then exits 0.

## Semantics

- **Ordering**: submission order; pipelining is fine. Every request waits for all earlier requests, except dialog controls below. Match responses by `id`.
- **Dialog controls** (`dialog status|accept|dismiss|prompt`): a click or eval that opens `alert`/`confirm`/`prompt` does not return until the dialog closes. A dialog control queued right behind it skips the wait as soon as the page shows a dialog, so its response arrives **before** the response of the request that opened the dialog. If no dialog opens, it waits its turn like any other request. It skips only the request currently running, never queued ones. Requests after the control still wait for it. Controls run one at a time.

    ```json
    {"id": 1, "cmd": "click", "args": {"selector": "#buy"}}
    {"id": 2, "cmd": "dialog accept"}
    ```

    → response `2`, then `1`.

- **Timeouts**: a request past its watchdog answers `session_request_timeout` and the session moves on; the abandoned command's later output and scoped exit codes are discarded. The host aborts request waiting and passes the absolute deadline to browser work. A timeout after mutation dispatch includes `error.mutation` with `outcome: "uncertain"`; inspect state/status before retrying.
- **Error isolation**: malformed line / unknown command / failing command → `ok: false`, session stays up. Transport codes: `session_invalid_request`, `session_unknown_command`, `session_command_rejected`, `session_request_timeout`, `session_command_failed`. Watcher-side codes pass through unchanged.
- **Watcher loss**: default fail-fast (probe after a failure, exit 1 if gone). `--reconnect` keeps serving after loss. Discovery is cached for at most 250ms (never beyond heartbeat TTL) and refreshed after failures; a subsequent request can use a restarted watcher’s new endpoint. Failed requests, including mutations with a lost response, are never replayed. Late failures only evict the same owner/start/endpoint they resolved.
- **Shutdown**: `quit` or EOF exits 0. Queued requests after that are unanswered; fail them host-side.

## Refused (`session_command_rejected`)

Daemons (`start`, `chrome start`, `watcher start`, `watcher native-host`), streams (`logs tail`, `net tail`, `net sse`), nested `session`, and anything reading `--stdin` or a `-` expression. Use `--file` or inline expressions. `page open --attach` is not refused but never returns — run it as its own process too.

## Host Sketch

```js
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const proc = spawn('argus', ['session', 'app'], { stdio: ['pipe', 'pipe', 'inherit'] })
const pending = new Map()
let nextId = 0
readline.createInterface({ input: proc.stdout }).on('line', (line) => {
	const msg = JSON.parse(line)
	if (msg.type === 'ready') return
	pending.get(msg.id)?.(msg)
	pending.delete(msg.id)
})
const run = (cmd, args) =>
	new Promise((resolve) => {
		const id = ++nextId
		pending.set(id, resolve)
		proc.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`)
	})

await run('eval-until', { expression: 'window.APP_READY', totalTimeout: '30s' })
await run('click', { selector: 'button.start' })
proc.stdin.end()
```
