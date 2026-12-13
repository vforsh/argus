import { getRequestContext, markMutationDispatched } from '../session/requestContext.js'
import type {
	ArgusWatcherRequestError,
	ArgusWatcherRequestInput,
	ArgusWatcherRequestResult,
	ArgusWatcherRequestSuccess,
} from '@vforsh/argus-plugin-api'
import type { ErrorResponse, WatcherRecord, ApiResult, StatusResponse } from '@vforsh/argus-core'
import {
	delay,
	buildWatcherUrl,
	isArgusErrorCode,
	isHttpResponseError,
	isHttpTimeoutError,
	isHttpRequestAbortedError,
	classifyWatcherFailure,
	formatWatcherTransportError,
	removeWatcherAndPersist,
	shouldEvictWatcherOnFailure,
} from '@vforsh/argus-core'
import type { Output } from '../output/io.js'
import { setExitCode } from '../output/exitCode.js'
import { fetchJson } from '../httpClient.js'
import { formatWatcherLine } from '../output/format.js'
import { invalidateWatcher, resolveWatcher, type ResolveWatcherResult } from './resolveWatcher.js'

// ---------------------------------------------------------------------------
// Request helper
// ---------------------------------------------------------------------------

// These shapes are declared by `@vforsh/argus-plugin-api` — the published contract every
// plugin compiles against. The CLI aliases them rather than re-declaring them, so the
// compiler catches drift at the seam instead of plugins failing at runtime.

/** Input for a one-shot watcher request. */
export type WatcherRequestInput = ArgusWatcherRequestInput

/** Successful watcher request. */
export type WatcherRequestSuccess<T> = ArgusWatcherRequestSuccess<T>

/** Failed watcher request (resolve failure or transport error). */
export type WatcherRequestError = ArgusWatcherRequestError

export type WatcherRequestResult<T> = ArgusWatcherRequestResult<T>

// URL building and transport-error phrasing are shared with the SDK via argus-core; re-exported
// here so the CLI's many importers keep one import site.
export { buildWatcherUrl, formatWatcherTransportError }

export async function fetchWatcherJson<T>(watcher: Pick<WatcherRecord, 'host' | 'port'>, input: Omit<WatcherRequestInput, 'id'>): Promise<T> {
	const context = getRequestContext()
	const deadline = Math.min(input.deadline ?? Infinity, context.deadline ?? Infinity)
	const remaining = Number.isFinite(deadline) ? deadline - Date.now() : Infinity
	const timeoutMs = Math.max(0, Math.min(input.timeoutMs ?? 5000, remaining))
	const body = boundBrowserRequest(input.path, input.body, timeoutMs)
	return fetchJson<T>(buildWatcherUrl(watcher, input.path, input.query), {
		signal: input.signal && context.signal ? AbortSignal.any([input.signal, context.signal]) : (input.signal ?? context.signal),
		deadline: Number.isFinite(deadline) ? deadline : undefined,
		method: input.method,
		body,
		timeoutMs,
		returnErrorResponse: input.returnErrorResponse,
	})
}

/**
 * Resolve a watcher, build a URL, and fetch JSON in one call.
 * Handles resolve failures and transport errors uniformly.
 */
export async function requestWatcherJson<T>(input: WatcherRequestInput): Promise<WatcherRequestResult<T>> {
	const resolved = await resolveWatcher({ id: input.id })
	if (!resolved.ok) {
		return {
			ok: false,
			exitCode: resolved.exitCode,
			message: resolved.error,
			candidates: resolved.candidates,
			code: resolved.code ?? 'not_found',
			failureKind: 'resolve',
		}
	}

	const { watcher } = resolved
	const context = getRequestContext()
	const deadline = Math.min(context.deadline ?? Infinity, input.deadline ?? Infinity)
	if (context.signal?.aborted || input.signal?.aborted || deadline <= Date.now()) {
		return {
			ok: false,
			watcher,
			exitCode: 1,
			message: 'Request cancelled before dispatch.',
			code: 'request_cancelled',
			failureKind: 'transport',
			dispatched: false,
		}
	}

	try {
		if (input.mutation) markMutationDispatched(input.mutation)
		const data = await fetchWatcherJson<T>(watcher, input)
		return { ok: true, watcher, data }
	} catch (error) {
		// Same classifier and eviction policy the SDK uses — the registry is shared, so one stack
		// must not leave it in a state the other would not have produced.
		invalidateWatcher(watcher)
		if (shouldEvictWatcherOnFailure(classifyWatcherFailure(error))) {
			await removeWatcherAndPersist(watcher.id, undefined, watcher)
		}

		return {
			ok: false,
			watcher,
			exitCode: 1,
			message: formatWatcherTransportError(watcher, error),
			failureKind: classifyWatcherFailure(error),
			dispatched: true,
			code: watcherFailureCode(error),
			...(isHttpResponseError(error) ? { status: error.status } : {}),
			cause: technicalCause(error),
		}
	}
}

// ---------------------------------------------------------------------------
// Resolve-only helper (for streaming / loop commands)
// ---------------------------------------------------------------------------

/** Resolve a watcher or write error + candidates to output and report the exit code. Returns the watcher or `null`. */
export async function resolveWatcherOrExit(input: { id?: string }, output: Output): Promise<{ watcher: WatcherRecord } | null> {
	const resolved = await resolveWatcher(input)
	if (!resolved.ok) {
		writeResolveError(resolved, output)
		return null
	}
	return { watcher: resolved.watcher }
}

/**
 * Resolve a watcher that may still be starting: until `deadline`, an id the registry does not know yet
 * and a registered watcher that has not attached to a target both count as "not yet".
 *
 * Agents started a watcher in the background and then hand-rolled `for … argus eval … sleep` loops
 * because `wait` failed at once on `Watcher not found`. Other resolve errors (ambiguous id, broken
 * registry) still fail at once.
 *
 * @param input Watcher id (or none, for the usual single-watcher resolution).
 * @param deadline Epoch ms after which a missing or unattached watcher is reported.
 * @returns The attached watcher, or null once the failure was written and the exit code set.
 */
export async function awaitWatcherOrExit(input: { id?: string }, deadline: number, output: Output): Promise<{ watcher: WatcherRecord } | null> {
	const startedAt = Date.now()
	for (;;) {
		const resolved = await resolveWatcher(input)
		if (!resolved.ok && resolved.code !== 'watcher_not_found') {
			writeResolveError(resolved, output)
			return null
		}
		// A control watcher is never attached by design; let the command report its own control-only error.
		if (resolved.ok && (resolved.watcher.extensionRole === 'control' || (await isAttached(resolved.watcher, deadline)))) {
			return { watcher: resolved.watcher }
		}
		if (Date.now() >= deadline) {
			const waited = `${((Date.now() - startedAt) / 1000).toFixed(1)}s`
			if (!resolved.ok) {
				writeResolveError({ ...resolved, error: `${resolved.error} (waited ${waited})` }, output)
				return null
			}
			writeWatcherFailure(output, {
				message: `Watcher ${resolved.watcher.id} did not attach to a target within ${waited}. Check \`argus watcher status ${resolved.watcher.id}\`.`,
				code: 'cdp_not_attached',
				exitCode: 1,
			})
			return null
		}
		await delay(Math.min(250, Math.max(0, deadline - Date.now())))
	}
}

/** One `/status` read, bounded by the wait's deadline; an unreachable or older watcher counts as not attached yet. */
const isAttached = async (watcher: WatcherRecord, deadline: number): Promise<boolean> =>
	fetchWatcherJson<StatusResponse>(watcher, { path: '/status', timeoutMs: Math.max(1, Math.min(1_000, deadline - Date.now())) }).then(
		(status) => status.attached,
		() => false,
	)

// ---------------------------------------------------------------------------
// Error output
// ---------------------------------------------------------------------------

/** Write a request error (including any watcher candidates) to output and report its exit code. */
export function writeRequestError(result: WatcherRequestError, output: Output): void {
	writeWatcherFailure(output, { message: result.message, code: result.code, exitCode: result.exitCode, candidates: result.candidates })
}

/** Write an ErrorResponse using JSON/stdout vs human/stderr conventions. */
export function writeErrorResponse(response: ErrorResponse, output: Output): void {
	if (output.json) {
		output.writeJson(response)
	} else {
		output.writeWarn(`Error: ${response.error.message}`)
	}
	setExitCode(1)
}

/**
 * Resolve a watcher, perform a request, and normalize transport/API errors for command handlers.
 * Returns the success payload or `null` once output/exitCode has already been handled.
 */
export async function requestWatcherAction<T extends { ok: true }>(
	input: WatcherRequestInput,
	output: Output,
): Promise<{ watcher: WatcherRecord; data: T } | null> {
	const result = await requestWatcherJson<ApiResult<T>>({
		...input,
		returnErrorResponse: true,
	})

	if (!result.ok) {
		writeRequestError(result, output)
		return null
	}

	if (!result.data.ok) {
		writeErrorResponse(result.data as ErrorResponse, output)
		return null
	}

	return {
		watcher: result.watcher,
		data: result.data as T,
	}
}

/** Write resolve-watcher error output. */
function writeResolveError(resolved: Extract<ResolveWatcherResult, { ok: false }>, output: Output): void {
	writeWatcherFailure(output, { message: resolved.error, code: resolved.code, exitCode: resolved.exitCode, candidates: resolved.candidates })
}

/**
 * The one printer for "could not reach a watcher" failures.
 *
 * `--json` callers used to get these as prose on stderr and an empty stdout, so every
 * `argus … --json | jq` pipeline died on a parse error instead of reading the code. JSON mode
 * writes the standard `ok: false` envelope, with candidates trimmed to what picks the next id.
 */
function writeWatcherFailure(
	output: Output,
	failure: { message: string; code?: WatcherRequestError['code']; exitCode: number; candidates?: WatcherRecord[] },
): void {
	const candidates = failure.candidates ?? []
	if (output.json && !output.hasWrittenJson?.()) {
		output.writeJson({
			ok: false,
			error: failure.code ? { message: failure.message, code: failure.code } : { message: failure.message },
			...(candidates.length > 0 ? { candidates: candidates.map(summarizeCandidate) } : {}),
		})
	} else {
		output.writeWarn(failure.message)
		for (const watcher of candidates) {
			output.writeWarn(formatWatcherLine(watcher))
		}
		if (candidates.length > 0) {
			output.writeWarn('Hint: run `argus list` to see all watchers.')
		}
	}
	setExitCode(failure.exitCode)
}

const summarizeCandidate = (watcher: WatcherRecord) => ({
	id: watcher.id,
	...(watcher.match ? { match: watcher.match } : {}),
	...(watcher.cwd ? { cwd: watcher.cwd } : {}),
	...(watcher.source ? { source: watcher.source } : {}),
})

/** Preserve bounded technical identity without reflecting request payloads or arbitrary cause messages. */
const technicalCause = (error: unknown): { name: string; code?: string } | undefined => {
	if (!(error instanceof Error)) return undefined
	const nested = error.cause && typeof error.cause === 'object' ? error.cause : error
	const code = (nested as { code?: unknown }).code
	return { name: error.name.slice(0, 80), ...(typeof code === 'string' ? { code: code.slice(0, 80) } : {}) }
}

/** The page must exhaust its work budget before HTTP/session waiting expires. */
const boundBrowserRequest = (path: string, body: unknown, transportMs: number): unknown => {
	if (!body || typeof body !== 'object' || (path !== '/eval' && path !== '/navigate')) return body
	const request = body as { timeoutMs?: number; args?: Record<string, string> }
	const slack = Math.min(1000, Math.max(1, Math.floor(transportMs / 5)))
	const browserMs = Math.max(1, Math.min(request.timeoutMs ?? 30000, transportMs - slack))
	if (path !== '/eval') return { ...request, timeoutMs: browserMs }
	const deadline = Date.now() + browserMs - Math.min(500, Math.floor(browserMs / 5))
	const supplied = Number(request.args?.__argusDeadline)
	return {
		...request,
		timeoutMs: browserMs,
		args: { ...request.args, __argusDeadline: String(Number.isFinite(supplied) && supplied > 0 ? Math.min(supplied, deadline) : deadline) },
	}
}

/** Machine-readable code for a failed watcher request; eval runs its own transport and reuses it. */
export const watcherFailureCode = (error: unknown): ArgusWatcherRequestError['code'] => {
	if (isHttpRequestAbortedError(error)) return 'request_cancelled'
	if (isHttpTimeoutError(error)) return 'transport_timeout'
	if (isHttpResponseError(error)) return isArgusErrorCode(error.code) ? error.code : 'http_error'
	return 'watcher_unreachable'
}
