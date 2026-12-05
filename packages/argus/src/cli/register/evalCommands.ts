import type { ArgusCommandDefinition, ArgusCommandOption } from '../defineCommand.js'
import { jsonOption, outputShapingOptions, readWaitOptions } from './sharedOptions.js'
import { usageError } from '../validation.js'
import { lazyAction } from '../lazyAction.js'

const runEval = lazyAction(() => import('../../commands/eval.js').then((mod) => mod.runEval))
const runProbe = lazyAction(() => import('../../commands/probe.js').then((mod) => mod.runProbe))
const runEvalUntil = lazyAction(() => import('../../commands/evalUntil.js').then((mod) => mod.runEvalUntil))

const collectValue = (value: string, previous: string[] = []): string[] => [...previous, value]

/** Agents pass `--await` to await a promise; that is already the default, so accept it silently. */
const awaitDefaultOption: ArgusCommandOption = { flags: '--await', description: 'Await promises (the default)', hidden: true }

/** Leading options shared between `eval` and `eval-until` (help order matters). */
const sharedEvalHeadOptions = (timeoutDescription: string, exceptionOptions: readonly ArgusCommandOption[]): readonly ArgusCommandOption[] => [
	{ flags: '--no-await', description: 'Do not await promises' },
	awaitDefaultOption,
	{ flags: '--timeout <duration>', description: timeoutDescription },
	jsonOption,
	{ flags: '--no-return-by-value', description: 'Disable returnByValue (use preview)' },
	...exceptionOptions,
	{ flags: '--retry <n>', description: 'Retry failed evaluations up to N times' },
	{ flags: '-q, --quiet', description: 'Suppress success output; only emit output on error' },
	{ flags: '--silent', description: 'Old spelling of --quiet', hidden: true },
	...outputShapingOptions,
]

/** Trailing input/args options shared verbatim between `eval` and `eval-until`. */
const sharedEvalTailOptions: readonly ArgusCommandOption[] = [
	{ flags: '--body', description: 'Evaluate an async function body (local variables, await, and return)' },
	{ flags: '--expression <js>', description: 'Expression to evaluate (alternative to the positional expression)' },
	{ flags: '-f, --file <path>', description: 'Read expression from a file' },
	{ flags: '--bundle', description: 'Bundle --file and its resolved imports into one script before eval' },
	{ flags: '--no-bundle', description: 'Read --file as-is (skip bundling and auto-bundle)' },
	{ flags: '--stdin', description: 'Read expression from stdin' },
	{ flags: '--inject <path>', description: 'Read setup code from a file and run it before the expression' },
	{ flags: '--arg <key=value>', description: 'Argument exposed to eval scripts as args[key]', parser: collectValue, defaultValue: [] },
	{ flags: '--args <path>', description: 'Load args from a JSON object file (overridden by --arg)' },
]

export const evalCommands: readonly ArgusCommandDefinition[] = [
	{
		name: 'eval',
		alias: 'js',
		description: 'Evaluate a JS expression in the connected page',
		arguments: [
			{ flags: '[id]', description: 'Watcher id to query' },
			{ flags: '[expression]', description: 'JS expression to evaluate (or use --file / --stdin)' },
		],
		options: [
			...sharedEvalHeadOptions('Eval timeout in milliseconds or duration syntax (e.g. 60000, 60s, 2m)', [
				{ flags: '--no-fail-on-exception', description: 'Do not exit with code 1 when the evaluation throws' },
			]),
			{ flags: '--interval <ms|duration>', description: 'Re-evaluate every interval (e.g. 500, 3s)' },
			{ flags: '--count <n>', description: 'Stop after N iterations (requires --interval)' },
			{
				flags: '--until <expr>',
				description: 'Without --interval: wait for this page expression to be truthy, then evaluate. With --interval: stop when this local condition over `result` is truthy',
			},
			{ flags: '--until-timeout <duration>', description: 'Budget for the pre-eval --until wait (e.g. 30s). Default: 15s' },
			{ flags: '--settle', description: 'Before evaluating, wait for load, a quiet network, and window.__argus.settle()' },
			{ flags: '--settle-timeout <duration>', description: 'Budget for --settle (default: 10s); a miss warns and evaluates anyway' },
			...sharedEvalTailOptions,
			{ flags: '-o, --out <path>', description: 'Write eval result to a file' },
			{ flags: '--rotate', description: 'With --interval, write one file per iteration instead of appending NDJSON' },
		],
		examples: [
			'argus eval app "location.href"',
			'argus probe app url=location.href ready=!!window.app   # several reads: prefer probe',
			'argus eval app "await fetch(\'/ping\').then(r => r.status)"',
			'argus eval app --file ./script.js',
			'argus eval app --file ./script.js --bundle',
			'argus eval app "window.store.getState()" --inject ./debug-hooks.js',
			'argus eval app --file ./script.js --arg level=10 --arg mode=fast',
			'argus eval app --file ./script.js --args ./args.json',
			'argus eval app --file ./scenario.ts --arg level=10 --json',
			'argus eval app "document.title" --json --out ./result.json',
			'argus eval app "Date.now()" --interval 500 --count 10 --out ./poll.ndjson',
			'argus eval app "Date.now()" --interval 500 --count 10 --out ./frames.json --rotate',
			`argus eval app --stdin <<'EOF'\n  const rows = [...document.querySelectorAll('.row')]\n  rows.filter((row) => row.dataset.state === 'error').length\n  EOF`,
			'cat script.js | argus eval app --stdin',
			'argus eval app - < script.js',
			'argus eval app "document.title" --no-fail-on-exception',
			'argus eval app "1+1" --retry 3',
			'argus eval app "1+1" --quiet',
			'argus eval app "window.store.getState()" --fields user.id,cart.items --max-chars 2000',
			'argus eval app "Date.now()" --interval 500 --count 10',
			'argus eval app "document.title" --interval 250 --until \'result === "ready"\'',
			'argus eval app "store.getState().cart" --until "window.store?.ready" --until-timeout 30s',
			'argus eval app "document.title" --settle',
		],
		action: async (id, expression, options) => {
			const resolved = resolveEvalExpression(expression, options)
			if (resolved === REJECTED) return
			await runEval(id, resolved, options)
		},
	},
	{
		name: 'probe',
		description: 'Read several named page expressions in one round-trip; a key that throws reports {"__error"} and the rest still answer',
		arguments: [
			{ flags: '[id]', description: 'Watcher id to query' },
			{ flags: '[pairs...]', description: 'name=expression pairs; a bare expression gets the key _<position>' },
		],
		options: [
			{ flags: '--no-await', description: 'Do not await promise values' },
			awaitDefaultOption,
			{ flags: '--timeout <duration>', description: 'Eval timeout for the whole probe (e.g. 10s)' },
			jsonOption,
			{ flags: '--fail-on-exception', description: 'Exit 1 when any key threw (default: exit 0, the error is part of the answer)' },
			{ flags: '--retry <n>', description: 'Retry a failed round-trip up to N times' },
			{ flags: '-q, --quiet', description: 'Suppress success output; only emit output on error' },
			...outputShapingOptions,
			...readWaitOptions,
			{ flags: '-f, --file <path>', description: 'Read more pairs from a file: a JSON object {name: expr} or one name=expr per line' },
			{ flags: '--stdin', description: 'Read more pairs from stdin (same formats as --file)' },
		],
		examples: [
			`argus probe app url=location.href title=document.title ready='!!window.appctl?.ready'`,
			`argus probe app 'getComputedStyle(document.body).overflow' --json`,
			`argus probe app score=appctl.score --until 'window.appctl?.ready' --until-timeout 30s`,
			`argus probe app items='document.querySelectorAll(".item").length' --settle`,
			`argus probe app --stdin <<'EOF'\n  user=store.getState().user.id\n  cart=store.getState().cart.items.length\n  EOF`,
			'argus probe app --file ./probe.json --fields user,cart',
		],
		action: async (id, pairs, options) => {
			await runProbe(id, pairs ?? [], options)
		},
	},
	{
		name: 'eval-until',
		alias: 'wait',
		description: 'Poll a JS expression until it returns a truthy value, and/or wait for the page to settle (--settle)',
		arguments: [
			{ flags: '[id]', description: 'Watcher id to query' },
			{ flags: '[expression]', description: 'JS expression to poll until truthy (or use --file / --stdin)' },
		],
		options: [
			// eval-until polls through throws by default (the app is still booting), so the opt-in is the
			// reverse of eval's. `--no-fail-on-exception` stays accepted, hidden, as the old spelling of the default.
			...sharedEvalHeadOptions('Per-eval timeout in milliseconds or duration syntax (e.g. 60000, 60s, 2m)', [
				{ flags: '--fail-on-exception', description: 'Stop and exit 1 on the first throw (default: a throw counts as "not yet")' },
				{ flags: '--no-fail-on-exception', description: 'Keep polling through throws (default)', hidden: true },
			]),
			{ flags: '--interval <ms|duration>', description: 'Polling interval (default: 250ms)' },
			{ flags: '--count <n>', description: 'Stop after N iterations' },
			{ flags: '--total-timeout <duration>', description: 'Max wall-clock time (e.g. 30s, 2m)' },
			{ flags: '--verbose', description: 'Print intermediate (falsy) results' },
			{ flags: '--settle', description: 'First wait for load, a quiet network, and window.__argus.settle(); alone, that is the whole wait' },
			{ flags: '--settle-timeout <duration>', description: 'Budget for --settle (default: 10s)' },
			{ flags: '--global <path>', description: 'Wait until this dotted global path is truthy (e.g. appctl.ads); replaces the expression' },
			{ flags: '--gone <selector>', description: 'Wait until no element matches this CSS selector; replaces the expression' },
			{ flags: '--idle', description: 'Same as --settle with no expression: wait for the page to stop moving' },
			...sharedEvalTailOptions,
			{ flags: '-o, --out <path>', description: 'Write the matched eval result to a file' },
		],
		examples: [
			'argus wait app --global appctl.ads --total-timeout 30s',
			'argus wait app --gone ".spinner"',
			'argus wait app --idle',
			'argus wait app --settle "window.store.ready" --total-timeout 30s',
			'argus eval-until app "document.querySelector(\'#loaded\')"',
			'argus eval-until app "await window.appReadyPromise"',
			'argus eval-until app "window.APP_READY" --interval 500',
			'argus eval-until app "appctl.ready()" --total-timeout 60s',
			'argus eval-until app "document.title === \'Ready\'" --total-timeout 30s',
			'argus eval-until app "window.data" --verbose',
			'argus eval-until app "window.data" --count 20 --interval 1s',
			'argus eval-until app --file ./check.js --total-timeout 1m',
			'argus eval-until app --file ./check.js --bundle --total-timeout 1m',
			'argus wait app "window.appReady" --inject ./debug-hooks.js --total-timeout 20s',
			'argus wait app --file ./ready.js --arg level=10 --total-timeout 20s',
			'argus wait app --file ./ready.js --args ./args.json --out ./ready.json',
		],
		action: async (id, expression, options) => {
			const resolved = resolveEvalExpression(expression, options)
			if (resolved === REJECTED) return
			await runEvalUntil(id, resolved, options)
		},
	},
]

/** Returned when the positional/flag conflict has already been reported. */
const REJECTED = Symbol('eval-expression-rejected')

/**
 * Resolve the expression from either the positional argument or `--expression`.
 *
 * `eval` and `eval-until` share their whole expression/args/out surface, and both
 * used to re-map ~22 option properties into a new object where every key mapped to the
 * same name — a pure identity projection written twice, where missing a key meant a flag
 * parsed but never reached the command. The options object is passed through now, so
 * `RunEvalOptions` is the contract instead of a hand-copied mirror.
 */
const resolveEvalExpression = (
	expression: string | undefined,
	options: { json?: boolean; expression?: string; quiet?: boolean; silent?: boolean },
): string | undefined | typeof REJECTED => {
	// `-q/--quiet` is the spelling every other command uses; the eval pipeline still reads `silent`.
	if (options.quiet) options.silent = true
	if (expression != null && options.expression != null) {
		usageError(options, 'Provide either a positional expression or --expression, not both.')
		return REJECTED
	}

	return expression ?? options.expression
}
