import type {
	ArgusDefineWatcherCommand,
	ArgusWatcherCommandContext,
	ArgusWatcherCommandRequestPlan,
	ArgusWatcherCommandRunner,
	ArgusWatcherCommandSpec,
} from '@vforsh/argus-plugin-api'
import type { ProtocolSchema } from '@vforsh/argus-core'
import { formatProtocolValidationIssues } from '@vforsh/argus-core'
import type { Output } from '../output/io.js'
import { createOutput } from '../output/io.js'
import { setExitCode } from '../output/exitCode.js'
import {
	describeConditionReply,
	describeUntilMiss,
	formatSeconds,
	parseUntilFlags,
	waitForCondition,
	type UntilFlags,
} from '../commands/conditionWait.js'
import { NEW_DOCUMENT_MISS, describeSettleMiss, parseSettleFlags, settlePage, waitForNewDocument, type SettleFlags } from '../commands/settle.js'
import { hasPreReadWait, parsePreReadWaitFlags, runPreReadWait, type PreReadWaitFlags } from '../commands/preReadWait.js'
import {
	resolveWatcherOrExit,
	requestWatcherAction,
	requestWatcherJson,
	writeRequestError,
	type WatcherRequestInput,
	type WatcherRequestSuccess,
} from '../watchers/requestWatcher.js'

/**
 * Plan for a single watcher HTTP request, produced by a command's `build` step.
 *
 * Most commands return a constant plan; commands that adapt the path or timeout
 * to their inputs (`/storage/<area>`, `Math.max(30s, wait + 5s)`) compute the
 * plan from `options`. Returning `null` from `build` short-circuits the command
 * after the build step has written its own warning + set `process.exitCode`.
 *
 * Declared by `@vforsh/argus-plugin-api`; see the note in `requestWatcher.ts`.
 */
export type WatcherRequestPlan<TMeta = undefined> = ArgusWatcherCommandRequestPlan<TMeta>

/** Default request timeout when a plan does not specify one. */
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Shared one-shot request helper for commands that need the watcher metadata
 * for additional local work instead of a direct JSON/human render pipeline.
 */
export const requestWatcherCommandJson = async <T>(input: WatcherRequestInput, output: Output): Promise<WatcherRequestSuccess<T> | null> => {
	const result = await requestWatcherJson<T>(input)
	if (!result.ok) {
		writeRequestError(result, output)
		return null
	}
	return result
}

/**
 * Shared API-action request helper for command support modules that cannot use
 * `defineWatcherCommand` directly because they compose multiple watcher calls.
 */
export const requestWatcherCommandAction = requestWatcherAction

/** Context passed to `formatHuman` / `formatJson` after a successful request. */
export type WatcherCommandContext<TArgs extends readonly unknown[], TOptions, TMeta = undefined> = ArgusWatcherCommandContext<TArgs, TOptions, TMeta>

/**
 * Spec for a CLI command that talks to a watcher.
 *
 * The runner produced by {@link defineWatcherCommand} owns the cross-cutting
 * pipeline (createOutput → build → optional schema → requestWatcherAction →
 * JSON-vs-human dispatch). The spec only needs the parts that are unique to
 * this command.
 *
 * `TArgs` is a tuple of positional CLI arguments (excluding the watcher id and
 * the trailing options object). Most commands use `[]`; commands like `argus
 * fill <id> <value>` use `[string | undefined]`.
 *
 * Declared by `@vforsh/argus-plugin-api`; see the note in `requestWatcher.ts`.
 */
export type WatcherCommandSpec<
	TArgs extends readonly unknown[],
	TOptions extends { json?: boolean },
	TBody,
	TResponse extends { ok: true },
	TMeta = undefined,
> = ArgusWatcherCommandSpec<TArgs, TOptions, TBody, TResponse, TMeta>

/**
 * Runner produced by {@link defineWatcherCommand}. Signature is
 * `(id, ...args, options) => Promise<void>` — the same shape Commander
 * action callbacks already use, so the runner drops in unchanged.
 *
 * Declared by `@vforsh/argus-plugin-api`; see the note in `requestWatcher.ts`.
 */
export type WatcherCommandRunner<TArgs extends readonly unknown[], TOptions> = ArgusWatcherCommandRunner<TArgs, TOptions>

/**
 * Build a runner for a watcher CLI command.
 *
 * Pipeline (in order):
 *  1. `createOutput(options)` — JSON vs human stream selection.
 *  2. `spec.build(args, options, output)` — validation + body/path/timeout.
 *     Returning `null` cleanly aborts.
 *  3. Optional `spec.schema.parse(plan.body)` — protocol validation.
 *  4. `requestWatcherAction(...)` — resolve watcher + transport + ErrorResponse.
 *     Action commands ({@link defineActionCommand}) then poll `--until`.
 *  5. JSON path: write `formatJson?.(...) ?? response`.
 *  6. Human path: call `formatHuman` (or pretty-print JSON as fallback).
 *
 * Type inference resolves `TArgs`/`TOptions`/`TResponse` from the spec, so most
 * call sites don't need explicit generics.
 */
export const defineWatcherCommand: ArgusDefineWatcherCommand =
	<TOptions extends { json?: boolean }, TResponse extends { ok: true }, TBody = unknown, TArgs extends readonly unknown[] = [], TMeta = undefined>(
		spec: WatcherCommandSpec<TArgs, TOptions, TBody, TResponse, TMeta>,
	): WatcherCommandRunner<TArgs, TOptions> =>
	(id, ...rest) =>
		runWatcherCommand(spec, id, rest, 'plain')

/**
 * {@link defineWatcherCommand} for page actions (`click`, `reload`, `goto`, …): adds the shared
 * `--until <expr>` post-action wait and `-q/--quiet`.
 *
 * Internal on purpose — not on the plugin contract. Reading `options.until` in every command
 * would collide with commands that already own an `--until` flag with other semantics
 * (`record --until`, `eval --until`), so actions opt in by name.
 */
export const defineActionCommand: ArgusDefineWatcherCommand =
	<TOptions extends { json?: boolean }, TResponse extends { ok: true }, TBody = unknown, TArgs extends readonly unknown[] = [], TMeta = undefined>(
		spec: WatcherCommandSpec<TArgs, TOptions, TBody, TResponse, TMeta>,
	): WatcherCommandRunner<TArgs, TOptions> =>
	(id, ...rest) =>
		runWatcherCommand(spec, id, rest, 'action')

/**
 * {@link defineWatcherCommand} for reads (`dom info/tree`, `screenshot`, `snapshot`, `logs`, `net`): adds the
 * shared pre-read `--until <expr>` / `--settle` wait (`commands/preReadWait.ts`), so `click; sleep 3; screenshot`
 * becomes `click --settle; screenshot` or `screenshot --until …`. Internal for the same reason as actions.
 */
export const defineReadCommand: ArgusDefineWatcherCommand =
	<TOptions extends { json?: boolean }, TResponse extends { ok: true }, TBody = unknown, TArgs extends readonly unknown[] = [], TMeta = undefined>(
		spec: WatcherCommandSpec<TArgs, TOptions, TBody, TResponse, TMeta>,
	): WatcherCommandRunner<TArgs, TOptions> =>
	(id, ...rest) =>
		runWatcherCommand(spec, id, rest, 'read')

type CommandMode = 'plain' | 'action' | 'read'

type ActionFlags = UntilFlags & SettleFlags & { quiet?: boolean; wait?: string }

const runWatcherCommand = async <
	TOptions extends { json?: boolean },
	TResponse extends { ok: true },
	TBody,
	TArgs extends readonly unknown[],
	TMeta,
>(
	spec: WatcherCommandSpec<TArgs, TOptions, TBody, TResponse, TMeta>,
	id: string | undefined,
	rest: unknown[],
	mode: CommandMode,
): Promise<void> => {
	const isAction = mode === 'action'
	// `rest` ends with the options object; everything before it is positional CLI args.
	const tail = rest.length - 1
	const options = rest[tail] as TOptions
	const args = rest.slice(0, tail) as unknown as TArgs

	const output = createOutput({ ...options, json: options.json === true || spec.isJson?.(options) === true })

	const actionFlags: ActionFlags = isAction ? (options as ActionFlags) : {}
	const until = parseUntilFlags(actionFlags, output)
	if (until === null) return
	// Validated before the action, like `--until`; whether it applies depends on the action's reply.
	const settleBudget = isAction ? parseSettleFlags(actionFlags, output, true) : undefined
	if (settleBudget === null) return
	const readWait = mode === 'read' ? parsePreReadWaitFlags(options as PreReadWaitFlags, output) : undefined
	if (readWait === null) return

	const plan = await spec.build(args, options, output)
	if (plan == null) return

	const body = validateBody(plan, spec.schema, output)
	if (body === SCHEMA_REJECTED) return

	// Reads wait before the request; resolving first also pins the id so the read hits the watcher that waited.
	let watcherId = id
	if (readWait && hasPreReadWait(readWait)) {
		const resolved = await resolveWatcherOrExit({ id }, output)
		if (!resolved) return
		if (!(await runPreReadWait(resolved.watcher, readWait, output))) return
		watcherId = resolved.watcher.id
	}

	const result = await requestWatcherAction<TResponse>(
		{
			id: watcherId,
			path: plan.path,
			method: plan.method ?? (plan.body !== undefined ? 'POST' : 'GET'),
			body,
			query: plan.query,
			timeoutMs: plan.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		},
		output,
	)
	if (!result) return

	// `--quiet` mutes success lines only. Formatters also detect failures (a click that matched
	// nothing warns and exits 1), so they still run — against an output whose human lines go nowhere.
	const renderOutput: Output = actionFlags.quiet && !output.json ? { ...output, writeHuman: () => {} } : output
	const ctx: WatcherCommandContext<TArgs, TOptions, TMeta> = { output: renderOutput, watcher: result.watcher, args, options, meta: plan.meta as TMeta }

	// Navigations settle unless told not to: their callers slept more than anyone else's. A caller
	// that asked to return before load (`--wait domcontentloaded|none`) did not ask for that.
	const navigatedFrom = readNavigatedFrom(result.data)
	const waitedForLoad = actionFlags.wait === undefined || actionFlags.wait === 'load'
	const settlePlan = (actionFlags.settle ?? (navigatedFrom !== undefined && waitedForLoad)) ? settleBudget : undefined
	const settled = settlePlan ? await settlePage(result.watcher, settlePlan, Date.now(), navigatedFrom) : undefined
	// Not settling still waits for the new document to exist, unless the caller asked for no wait at all.
	const parsed =
		!settlePlan && navigatedFrom !== undefined && actionFlags.wait !== 'none' ? await waitForNewDocument(result.watcher, navigatedFrom) : undefined
	if (parsed && !parsed.matched) output.writeWarn(`${NEW_DOCUMENT_MISS}; continuing`)

	const pastNavigation = settled?.page === 'ready' || parsed?.matched === true
	const outcome = until ? await waitForCondition(result.watcher, until, pastNavigation ? undefined : navigatedFrom) : undefined
	// A missed condition still reports the action: it did happen, so a retry would repeat it.
	const missed = until && outcome && !outcome.matched ? describeUntilMiss(until, outcome) : undefined
	if (missed) setExitCode(1)

	if (output.json) {
		const document = spec.formatJson ? spec.formatJson(result.data, ctx) : result.data
		const extras = { ...(settled ? { settle: settled } : {}), ...(outcome ? { until: outcome } : {}) }
		if (missed) {
			output.writeJson({ ok: false, error: { message: missed, code: 'wait_timeout' }, action: document, ...extras })
		} else {
			output.writeJson(isPlainObject(document) ? { ...document, ...extras } : document)
		}
		return
	}

	if (spec.formatHuman) {
		spec.formatHuman(result.data, ctx)
	} else {
		renderOutput.writeHuman(JSON.stringify(result.data, null, 2))
	}
	if (settlePlan && settled && !settled.settled) output.writeWarn(`${describeSettleMiss(settlePlan, settled)}; continuing`)
	// A status line, so stderr: stdout is the action's own result.
	if (outcome?.matched && !actionFlags.quiet) {
		output.writeWarn(`--until met after ${formatSeconds(outcome.elapsedMs)}: ${describeConditionReply({ result: outcome.value })}`)
	}
	if (missed) output.writeWarn(missed)
}

/**
 * The pre-action document a navigating action (`reload`, `goto`, `back`/`forward`) reports, so
 * `--until` never matches in the page it navigated away from. Absent for every other action.
 */
const readNavigatedFrom = (response: unknown): string | undefined => {
	const value = isPlainObject(response) ? response.navigatedFrom : undefined
	return typeof value === 'string' ? value : undefined
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value != null && typeof value === 'object' && !Array.isArray(value)

/** Sentinel returned by {@link validateBody} when schema validation failed. */
const SCHEMA_REJECTED = Symbol('schema-rejected')

/**
 * Validate `plan.body` against an optional schema. On failure, write a warning,
 * report exit code 2, and return {@link SCHEMA_REJECTED} so the caller
 * can early-exit. On success (or when no schema is provided), return the body
 * to send.
 */
const validateBody = <TBody>(
	plan: WatcherRequestPlan<unknown>,
	schema: ProtocolSchema<TBody> | undefined,
	output: Output,
): unknown | typeof SCHEMA_REJECTED => {
	if (!schema || plan.body === undefined) return plan.body

	const parsed = schema.parse(plan.body)
	if (parsed.ok) return parsed.value

	output.writeWarn(formatProtocolValidationIssues(parsed.issues))
	setExitCode(2)
	return SCHEMA_REJECTED
}
