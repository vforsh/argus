import { isTruthyEvalResult, type EvalResponse, type WatcherRecord } from '@vforsh/argus-core'
import { createOutput, type Output } from '../output/io.js'
import { awaitWatcherOrExit } from '../watchers/requestWatcher.js'
import { describeConditionReply, formatSeconds, summarizeConditionReply } from './conditionWait.js'
import { pollEval, type EvalPollOutcome } from './evalPolling.js'
import { createEvalEmitter, writeEvalSuccess } from './evalEmit.js'
import { parseDurationFlagMs, parseEvalCommonFlags, prepareEvalExpression, type EvalCommonOptions } from './evalShared.js'
import { validateEvalResultFileOptions } from './evalResultOutput.js'
import { describeSettleMiss, parseSettleFlags, settlePage, type SettleFlags, type SettlePlan } from './settle.js'

/** Options for the eval-until command. */
export type EvalUntilOptions = EvalCommonOptions &
	SettleFlags & {
	/** Give up after this much wall-clock time. */
	totalTimeout?: string
	/** Report each poll instead of only the match. */
	verbose?: boolean
	/** Sugar: wait until this dotted global path (`appctl.ads`) is truthy. */
	global?: string
	/** Sugar: wait until no element matches this selector. */
	gone?: string
	/** Sugar: `--settle` with no expression. */
	idle?: boolean
}

/**
 * Turn `--global` / `--gone` / `--idle` into the expression (or settle-only wait) they stand for.
 *
 * The three shapes that dominated observed waits: "is the app global there yet" (73 probes),
 * "is the spinner gone", and "is the page quiet". Each excludes an explicit expression.
 *
 * @returns The expression to poll (`undefined` for a settle-only wait), or `null` after a usage error.
 */
export const resolveWaitSugar = (expression: string | undefined, options: EvalUntilOptions, output: Output): string | undefined | null => {
	const sugar = [options.global != null, options.gone != null, options.idle === true].filter(Boolean).length
	if (sugar === 0) return expression
	if (sugar > 1 || expression != null || options.file || options.stdin) {
		output.writeWarn('Use one of an expression, --file/--stdin, --global, --gone, or --idle.')
		process.exitCode = 2
		return null
	}
	if (options.idle) {
		options.settle = true
		return undefined
	}
	if (options.gone != null) return `!document.querySelector(${JSON.stringify(options.gone)})`

	const path = options.global!.trim().replace(/^(window|globalThis)\./, '')
	const keys = path.split('.')
	if (!path || keys.some((key) => !/^[A-Za-z_$][\w$]*$/.test(key))) {
		output.writeWarn(`Invalid --global path ${JSON.stringify(options.global)}: expected a dotted identifier path like appctl.ads`)
		process.exitCode = 2
		return null
	}
	// Boolean, not the value: an app global is often a cyclic object that cannot cross returnByValue.
	return `!!${JSON.stringify(keys)}.reduce((value, key) => (value == null ? undefined : value[key]), globalThis)`
}

/** Execute the eval-until command: poll until the expression returns a truthy value. */
export const runEvalUntil = async (id: string | undefined, givenExpression: string | undefined, options: EvalUntilOptions): Promise<void> => {
	const output = createOutput(options)
	const rawExpression = resolveWaitSugar(givenExpression, options, output)
	if (rawExpression === null) return

	const totalTimeoutMs = parseDurationFlagMs(options.totalTimeout, '--total-timeout')
	if (totalTimeoutMs.error) {
		output.writeWarn(totalTimeoutMs.error)
		process.exitCode = 2
		return
	}

	// Settle-only waits (`--idle`, bare `--settle`) have no expression to prepare.
	const settleOnly = options.settle === true && rawExpression == null && !options.file && !options.stdin
	const prepared = settleOnly ? null : await prepareEvalExpression(rawExpression, options, output)
	if (!settleOnly && prepared == null) {
		process.exitCode = 2
		return
	}

	const flags = parseEvalCommonFlags(options, output)
	if (!flags) return
	if (!validateEvalResultFileOptions(options, output)) return
	const settlePlan = options.settle ? parseSettleFlags(options, output, true) : null
	if (options.settle && !settlePlan) return

	// A watcher still starting (missing from the registry, or registered but not attached) is "not yet",
	// inside the same --total-timeout budget; without one, a watcher gets WATCHER_START_BUDGET_MS to appear.
	// Flags are checked first, so a usage error never waits for a watcher.
	const startedAt = Date.now()
	const resolved = await awaitWatcherOrExit({ id }, startedAt + (totalTimeoutMs.value ?? WATCHER_START_BUDGET_MS), output)
	if (!resolved) return
	const { watcher } = resolved

	if (settlePlan) {
		const settled = await runSettleStep(watcher, settlePlan, options, output, settleOnly)
		if (settled === 'done') return
	}
	if (!prepared) return
	// Whatever the watcher wait and settle used comes off the poll's wall-clock budget.
	const remainingTotalMs = totalTimeoutMs.value == null ? undefined : Math.max(0, totalTimeoutMs.value - (Date.now() - startedAt))
	const pollIntervalMs = flags.intervalMs ?? 250

	const emitter = createEvalEmitter(options, output, flags.shaping)

	const pollResult = await pollEval({
		watcher,
		expression: prepared.expression,
		args: prepared.args,
		awaitPromise: options.await ?? true,
		returnByValue: options.returnByValue ?? true,
		timeoutMs: flags.timeoutMs,
		// A throw is "not yet" unless `--fail-on-exception` asks otherwise: `eval-until app "appctl.ready()"`
		// runs while the app boots, when the ReferenceError is the expected answer. Matches `--until`
		// (`waitForCondition`); the miss report still names the last exception.
		failOnException: options.failOnException ?? false,
		retryCount: flags.retryCount,
		scenario: prepared.scenario,
		intervalMs: pollIntervalMs,
		count: flags.count,
		totalTimeoutMs: remainingTotalMs,
		onResult: (response) => {
			if (options.verbose && !isMatch(response)) {
				writeEvalSuccess(response, options, output, true, flags.shaping)
			}
		},
		shouldStop: ({ response }) => ({ ok: true, matched: isMatch(response) }),
	})

	if (pollResult.kind === 'matched') {
		await emitter.emitSuccess(pollResult.response, false)
		return
	}

	if (pollResult.kind === 'eval-error') {
		await emitter.emitError(pollResult.failure)
		process.exitCode = 1
		return
	}

	if (pollResult.kind === 'timeout' || pollResult.kind === 'exhausted') {
		writeUntilMiss(pollResult, options, output)
		process.exitCode = 1
		return
	}

	if (pollResult.kind === 'condition-error') {
		if (output.json) {
			output.writeJson({ ok: false, error: { message: pollResult.error } })
		} else {
			output.writeWarn(pollResult.error)
		}
		process.exitCode = 1
		return
	}

	if (pollResult.kind === 'interrupted') {
		process.exitCode = 130
	}
}

/** How long `wait` waits for a missing or unattached watcher when no --total-timeout is given. */
const WATCHER_START_BUDGET_MS = 30_000

const isMatch = (response: EvalResponse): boolean => !response.exception && isTruthyEvalResult(response)

/**
 * Report a wait that ran out, with what the expression last returned or threw.
 *
 * The bare "Total timeout exceeded" this replaces sent every caller back for a second eval just to
 * learn why; observed agent sessions lost ~45 minutes in a week to those timeouts.
 */
const writeUntilMiss = (
	outcome: Extract<EvalPollOutcome, { kind: 'timeout' } | { kind: 'exhausted' }>,
	options: EvalUntilOptions,
	output: Output,
): void => {
	const last = outcome.last ? summarizeConditionReply(outcome.last) : undefined
	const message =
		outcome.kind === 'timeout'
			? `Total timeout exceeded (${options.totalTimeout}) after ${outcome.iterations} polls`
			: `Exhausted after ${outcome.iterations} iterations (${formatSeconds(outcome.elapsedMs)}) without a truthy result`

	if (output.json) {
		output.writeJson({
			ok: false,
			error: { message, code: outcome.kind === 'timeout' ? 'wait_timeout' : 'wait_exhausted' },
			iterations: outcome.iterations,
			elapsedMs: outcome.elapsedMs,
			...(last ? { last } : {}),
		})
		return
	}
	output.writeWarn(last ? `${message}; last: ${describeConditionReply(last)}` : message)
}

/**
 * `wait --settle`: settle first, then poll the expression if there is one.
 *
 * Alone it is the whole wait, so a page that never settles fails it (`wait_timeout`); before an
 * expression it is a best-effort warm-up and a miss only warns.
 */
const runSettleStep = async (
	watcher: WatcherRecord,
	plan: SettlePlan,
	options: EvalUntilOptions,
	output: Output,
	settleOnly: boolean,
): Promise<'done' | 'continue'> => {
	const outcome = await settlePage(watcher, plan, Date.now())
	if (!settleOnly) {
		if (!outcome.settled) output.writeWarn(`${describeSettleMiss(plan, outcome)}; polling anyway`)
		return 'continue'
	}

	if (!outcome.settled) process.exitCode = 1
	// `-q` mutes success only; a page that never settled still reports.
	if (outcome.settled && options.silent) return 'done'
	if (output.json) {
		output.writeJson(outcome.settled ? { ok: true, settle: outcome } : { ok: false, error: { message: describeSettleMiss(plan, outcome), code: 'wait_timeout' }, settle: outcome })
	} else if (outcome.settled) {
		output.writeHuman(`settled in ${formatSeconds(outcome.elapsedMs)} (network ${outcome.network})`)
	} else {
		output.writeWarn(describeSettleMiss(plan, outcome))
	}
	return 'done'
}
