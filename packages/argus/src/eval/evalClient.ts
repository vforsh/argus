import type { EvalResponse, WatcherRecord } from '@vforsh/argus-core'
import { classifyWatcherFailure } from '@vforsh/argus-core'
import { fetchWatcherJson, formatWatcherTransportError, watcherFailureCode } from '../watchers/requestWatcher.js'
import { formatError } from '../cli/parse.js'

/** Page-side deadline used when `--timeout` is absent. */
const DEFAULT_EVAL_TIMEOUT_MS = 10_000
/**
 * Headroom over the page deadline, so the watcher's own answer wins the race against the HTTP
 * timeout. Sized for the layered diagnosis the watcher runs after a stall — two short probes plus
 * the reply — because a diagnosis that arrives after the client has given up explains nothing.
 */
const REQUEST_TIMEOUT_GRACE_MS = 8_000
const MIN_SUGGESTED_TIMEOUT_MS = 60_000

/** Longest one eval request may take before the client gives up on it (page deadline plus grace). */
export const evalRequestBudgetMs = (timeoutMs: number | undefined): number => (timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS) + REQUEST_TIMEOUT_GRACE_MS

export type EvalOnceInput = {
	watcher: Pick<WatcherRecord, 'id' | 'host' | 'port'>
	expression: string
	args?: Record<string, string>
	awaitPromise: boolean
	replMode?: boolean
	returnByValue: boolean
	timeoutMs?: number
	failOnException: boolean
	scenario?: boolean
	/** A navigating action's `navigatedFrom`: the watcher answers `navigation_pending` until the target leaves that document. */
	navigatedFrom?: string
}

export type EvalWithRetriesInput = EvalOnceInput & {
	retryCount: number
}

/** `timeout`: a scenario missed its deadline; `response.result` holds its last `ctx.progress()` value. */
export type EvalFailureKind = 'transport' | 'exception' | 'timeout'

/** `code` is set for transport failures: the watcher's own error code when it answered, else the transport's. */
export type EvalOutcome =
	| { ok: true; response: EvalResponse }
	| { ok: false; kind: EvalFailureKind; error: string; code?: EvalTransportCode; response?: EvalResponse }

type EvalTransportCode = ReturnType<typeof watcherFailureCode>

export type EvalAttemptResult =
	| { ok: true; response: EvalResponse; attempt: number }
	| { ok: false; kind: EvalFailureKind; error: string; code?: EvalTransportCode; response?: EvalResponse; attempt: number }

export const evalOnce = async (input: EvalOnceInput): Promise<EvalOutcome> => {
	// Always name the page-side deadline. The watcher can say *which layer* stalled — dead browser,
	// replaced target, wedged renderer, slow expression — but only if it is the side that gives up
	// first; letting the HTTP request expire instead throws that diagnosis away.
	const evalTimeoutMs = input.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS
	const body = {
		expression: input.expression,
		args: input.args,
		awaitPromise: input.awaitPromise,
		replMode: input.replMode,
		returnByValue: input.returnByValue,
		timeoutMs: evalTimeoutMs,
		scenario: input.scenario,
		navigatedFrom: input.navigatedFrom,
	}
	const requestTimeoutMs = evalRequestBudgetMs(evalTimeoutMs)

	let response: EvalResponse
	try {
		response = await fetchWatcherJson<EvalResponse>(input.watcher, {
			path: '/eval',
			method: 'POST',
			body,
			timeoutMs: requestTimeoutMs,
		})
	} catch (error) {
		return {
			ok: false,
			kind: 'transport',
			error: formatEvalTransportError(input.watcher, error, input.timeoutMs),
			code: watcherFailureCode(error),
		}
	}

	if (response.timedOut) {
		return {
			ok: false,
			kind: 'timeout',
			response,
			error: `${response.timedOut.message} Returned the last ctx.progress() value, reported ${formatProgressAge(response.timedOut.progressAt)}.`,
		}
	}

	if (response.exception && input.failOnException) {
		return {
			ok: false,
			kind: 'exception',
			response,
			error: `Exception: ${response.exception.text}`,
		}
	}

	return { ok: true, response }
}

/**
 * Explain a transport failure that never reached the watcher's own diagnosis.
 *
 * The watcher deadlines its page work and answers with the layer that stalled, so a timeout *here*
 * means something coarser: the watcher process itself did not reply. Suggesting a longer eval
 * timeout as the sole remedy — which is what this used to do for every timeout — sends the caller
 * to retune a knob that cannot help when the watcher is wedged or gone. Name that possibility
 * first, then the timeout.
 */
export const formatEvalTransportError = (watcher: Pick<WatcherRecord, 'id'>, error: unknown, timeoutMs: number | undefined): string => {
	const baseMessage = formatWatcherTransportError(watcher, error)
	// A rejection *is* the watcher's answer, and it already names the layer that stalled. Appending
	// "the watcher did not answer" on top of it would contradict the sentence before it.
	if (classifyWatcherFailure(error) === 'api-rejection' || !isTimeoutError(error)) {
		return baseMessage
	}

	const suggestedTimeoutMs = Math.max(MIN_SUGGESTED_TIMEOUT_MS, (timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS) * 2)
	return (
		`${baseMessage}. ` +
		`The watcher did not answer at all, so it may be unresponsive rather than slow: check \`argus watcher status ${watcher.id}\` ` +
		`and \`argus doctor\`. If the watcher is healthy, the expression needs more time; pass a longer timeout as milliseconds or a ` +
		`duration, for example: \`argus eval ${watcher.id} --timeout ${formatSuggestedDuration(suggestedTimeoutMs)} ...\``
	)
}

const isTimeoutError = (error: unknown): boolean => {
	const message = formatError(error)
	return /timed out|timeout/i.test(message)
}

const formatProgressAge = (progressAt: number): string => {
	const ageMs = Math.max(0, Date.now() - progressAt)
	return ageMs < 1_000 ? 'just before the timeout' : `${(ageMs / 1_000).toFixed(1)}s before the timeout`
}

const formatSuggestedDuration = (timeoutMs: number): string => {
	if (timeoutMs % 1_000 === 0) {
		return `${timeoutMs / 1_000}s`
	}
	return String(timeoutMs)
}

export const evalWithRetries = async (input: EvalWithRetriesInput): Promise<EvalAttemptResult> => {
	let attempt = 0
	while (attempt <= input.retryCount) {
		attempt += 1
		const outcome = await evalOnce({
			watcher: input.watcher,
			expression: input.expression,
			args: input.args,
			awaitPromise: input.awaitPromise,
			replMode: input.replMode,
			returnByValue: input.returnByValue,
			timeoutMs: input.timeoutMs,
			failOnException: input.failOnException,
			scenario: input.scenario,
		})

		if (outcome.ok) {
			return { ...outcome, attempt }
		}

		const canRetry = attempt <= input.retryCount
		if (!canRetry) {
			return { ...outcome, attempt }
		}
	}

	return {
		ok: false,
		kind: 'transport',
		error: formatWatcherTransportError(input.watcher, 'unknown error'),
		attempt,
	}
}
