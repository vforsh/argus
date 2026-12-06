import type { EvalResponse } from '@vforsh/argus-core'
import type { CdpSessionHandle, CdpTargetContext } from './connection.js'
import { serializeRemoteObject } from './remoteObject.js'
import { installScenarioBridge, type ScenarioBridgeServices, type ScenarioProgress } from './scenarioBridge.js'
import { isCdpTimeoutError } from './health.js'

export type EvalRequestOptions = {
	expression: string
	args?: Record<string, string>
	awaitPromise?: boolean
	replMode?: boolean
	returnByValue?: boolean
	timeoutMs?: number
	/** Serialize the result inside the page and return the JSON string. See `EvalRequest.jsonValue`. */
	jsonValue?: boolean
	scenario?: boolean
	scenarioServices?: ScenarioBridgeServices
}

type RuntimeRemoteObject = {
	type?: string
	subtype?: string
	value?: unknown
	description?: string
	objectId?: string
}

type RuntimeEvaluatePayload = {
	result?: RuntimeRemoteObject
	exceptionDetails?: { text?: string; exception?: unknown; stackTrace?: { callFrames?: unknown[] } }
}

/**
 * A scenario missed its deadline after reporting progress.
 *
 * Carries the last `ctx.progress()` value out of the eval so the route can return it — with the
 * watcher's diagnosis of the stall — instead of discarding everything the scenario collected.
 */
export class ScenarioTimeoutError extends Error {
	readonly progress: ScenarioProgress

	constructor(cause: Error, progress: ScenarioProgress) {
		super(cause.message, { cause })
		this.name = 'ScenarioTimeoutError'
		this.progress = progress
	}
}

export const evaluateExpression = async (session: CdpSessionHandle, options: EvalRequestOptions): Promise<EvalResponse> => {
	const args = hasEvalArgs(options.args) ? options.args : undefined
	// The scenario bridge keeps the plain session: its binding cleanup must still run after a timeout.
	const evalSession = withEvalDeadline(session, options.timeoutMs)

	let scenarioBridge: Awaited<ReturnType<typeof installScenarioBridge>> | undefined
	try {
		if (options.scenario) {
			if (!options.scenarioServices) {
				throw new Error('Scenario host services are unavailable')
			}
			scenarioBridge = await installScenarioBridge(session, options.expression, args, options.scenarioServices, options.timeoutMs)
		}

		const recordResult = await evaluateAndAwaitRecord(evalSession, {
			...options,
			expression: wrapExpressionWithArgs(scenarioBridge?.expression ?? options.expression, args),
			replMode: scenarioBridge ? false : options.replMode,
		})
		if (recordResult.exception) return recordResult.response

		const record = recordResult.record

		if (options.jsonValue) {
			const jsonResult = await materializeJsonValue(evalSession, record, options)
			if (!jsonResult.ok) return jsonResult.response

			return {
				ok: true,
				result: jsonResult.json,
				type: record?.type ?? null,
				exception: null,
			}
		}

		const value = await materializeRemoteObject(evalSession, record, options)

		return {
			ok: true,
			result: value ?? null,
			type: record?.type ?? null,
			exception: null,
		}
	} catch (error) {
		if (!scenarioBridge || !(error instanceof Error) || !isCdpTimeoutError(error)) throw error

		await scenarioBridge.abandon()
		const progress = scenarioBridge.readProgress()
		throw progress ? new ScenarioTimeoutError(error, progress) : error
	} finally {
		await scenarioBridge?.dispose()
	}
}

type EvalRecordResult = { record: RuntimeRemoteObject | undefined; exception: false } | { response: EvalResponse; exception: true }

/**
 * One deadline for the whole eval, not one per CDP call.
 *
 * Evaluate, `awaitPromise` and materialization each used to get the full `timeoutMs`, and an
 * extension iframe still re-attaching after a reload spends part of it before the first call even
 * runs (`waitForSelectedFrameCommandTarget`). Per-call budgets then add up past the CLI's
 * timeout-plus-grace, and the client gives up before the watcher's diagnosis arrives.
 */
const withEvalDeadline = (session: CdpSessionHandle, timeoutMs: number | undefined): CdpSessionHandle => {
	if (timeoutMs == null) return session
	const deadline = Date.now() + timeoutMs
	return {
		isAttached: () => session.isAttached(),
		sendAndWait: async (method, params, options) => {
			if (options?.timeoutMs == null) return session.sendAndWait(method, params, options)
			const sliceMs = Math.max(1, deadline - Date.now())
			try {
				return await session.sendAndWait(method, params, { ...options, timeoutMs: sliceMs })
			} catch (error) {
				// Name the eval's budget, not the slice of it this call had left ("timed out after 3ms" for a 5s eval).
				const sliceSuffix = `timed out after ${sliceMs}ms`
				if (error instanceof Error && error.message.endsWith(sliceSuffix)) {
					error.message = `${error.message.slice(0, -sliceSuffix.length)}timed out after ${timeoutMs}ms`
				}
				throw error
			}
		},
		onEvent: (method, handler) => session.onEvent(method, handler),
		getTargetContext: () => session.getTargetContext(),
		getReadyTargetContext: () => session.getReadyTargetContext(),
	}
}

const hasEvalArgs = (args: Record<string, string> | undefined): args is Record<string, string> => args != null && Object.keys(args).length > 0

const wrapExpressionWithArgs = (expression: string, args: Record<string, string> | undefined): string => {
	if (!args) return expression

	// A block keeps `args` lexical to this Runtime.evaluate request while preserving
	// statement-list completion values and native top-level await in REPL mode.
	return `{ const args = Object.freeze(${JSON.stringify(args)});\n${expression}\n}`
}

const evaluateAndAwaitRecord = async (session: CdpSessionHandle, options: EvalRequestOptions): Promise<EvalRecordResult> => {
	const target = session.getTargetContext()
	let payload = await evaluateRawExpression(session, options)
	if (isTopLevelReturnError(payload, options) && sameTarget(target, session.getTargetContext())) {
		payload = await evaluateRawExpression(session, { ...options, expression: wrapInAsyncFunction(options.expression) })
	}
	if (payload.exceptionDetails) {
		return { response: formatExceptionResponse(payload), exception: true }
	}

	const record = payload.result
	if (!(options.awaitPromise ?? true) || record?.subtype !== 'promise' || !record.objectId) {
		return { record, exception: false }
	}

	const awaitedPayload = await awaitPromiseResult(session, record.objectId, options.timeoutMs)
	if (awaitedPayload.exceptionDetails) {
		return { response: formatExceptionResponse(awaitedPayload), exception: true }
	}

	return { record: awaitedPayload.result, exception: false }
}

/**
 * Agents write function bodies (`const x = …; return x`) as eval input, and V8 rejects a top-level `return` with a
 * SyntaxError. Retrying them as an async function body is safe only because a parse error means nothing ran.
 * A SyntaxError thrown at runtime (`eval('return 1')` inside the expression) has the same description even with
 * `Error.stackTraceLimit = 0`, but CDP still reports the frame that threw; a parse error has none. Scenario evals
 * (replMode false) keep their own wrapper.
 *
 * Rejected: deciding up front with `Runtime.compileScript`. It compiles a classic script, where a top-level `await`
 * fails before the parser reaches `return`, so the common `const r = await x; return r` would never be wrapped.
 */
const isTopLevelReturnError = (payload: RuntimeEvaluatePayload, options: EvalRequestOptions): boolean => {
	if (options.replMode === false) return false
	const details = payload.exceptionDetails
	const exception = details?.exception as { description?: unknown } | undefined
	return exception?.description === 'SyntaxError: Illegal return statement' && !details?.stackTrace?.callFrames?.length
}

/**
 * The retry must run where the parse failed. An extension session resolves the selected frame on every send, so a
 * frame switch between the two evaluates would run the body somewhere else; skip the retry and report the error.
 */
const sameTarget = (a: CdpTargetContext, b: CdpTargetContext): boolean => {
	if (a.kind === 'page' || b.kind === 'page') return a.kind === b.kind
	return a.frameId === b.frameId && a.executionContextId === b.executionContextId && a.sessionId === b.sessionId
}

/** Newlines keep a trailing `// comment` in the body from swallowing the closing brace. */
const wrapInAsyncFunction = (expression: string): string => `(async () => {\n${expression}\n})()`

const formatExceptionResponse = (payload: RuntimeEvaluatePayload): EvalResponse => ({
	ok: true,
	result: null,
	type: payload.result?.type ?? null,
	exception: {
		text: payload.exceptionDetails?.text ?? 'Exception',
		details: payload.exceptionDetails?.exception ?? null,
	},
})

const evaluateRawExpression = async (session: CdpSessionHandle, options: EvalRequestOptions): Promise<RuntimeEvaluatePayload> =>
	await session.sendAndWait(
		'Runtime.evaluate',
		{
			expression: options.expression,
			// REPL mode gives CLI eval console-like behavior, including native top-level await.
			replMode: options.replMode ?? true,
			// Promise unwrapping is handled explicitly below. Chrome drops fulfilled object values
			// when `awaitPromise` and `returnByValue` are used together on `Runtime.evaluate`.
			awaitPromise: false,
			returnByValue: false,
		},
		{ timeoutMs: options.timeoutMs },
	)

const awaitPromiseResult = async (session: CdpSessionHandle, promiseObjectId: string, timeoutMs?: number): Promise<RuntimeEvaluatePayload> =>
	await session.sendAndWait(
		'Runtime.awaitPromise',
		{
			promiseObjectId,
			returnByValue: false,
		},
		{ timeoutMs },
	)

/** JSON envelope produced when nothing was evaluated, or when the value is `undefined`. */
const EMPTY_JSON_ENVELOPE = '{}'

/**
 * Serialize the result inside the page so the JSON string — not a structured object —
 * crosses the transport. See `EvalRequest.jsonValue` for why this matters.
 *
 * Primitives are serialized here instead: they have no key order to lose, so a second
 * CDP round-trip would buy nothing.
 */
const materializeJsonValue = async (
	session: CdpSessionHandle,
	record: RuntimeRemoteObject | undefined,
	options: EvalRequestOptions,
): Promise<{ ok: true; json: string } | { ok: false; response: EvalResponse }> => {
	if (!record) {
		return { ok: true, json: EMPTY_JSON_ENVELOPE }
	}

	if (!record.objectId) {
		return { ok: true, json: JSON.stringify({ v: record.value }) ?? EMPTY_JSON_ENVELOPE }
	}

	const payload = await session.sendAndWait(
		'Runtime.callFunctionOn',
		{
			objectId: record.objectId,
			functionDeclaration: 'function () { return JSON.stringify({ v: this }) }',
			returnByValue: true,
		},
		{ timeoutMs: options.timeoutMs },
	)

	// Circular structures and throwing `toJSON` hooks surface here as page exceptions.
	if (payload.exceptionDetails) {
		return { ok: false, response: formatExceptionResponse(payload) }
	}

	const json = payload.result?.value
	return { ok: true, json: typeof json === 'string' ? json : EMPTY_JSON_ENVELOPE }
}

const materializeRemoteObject = async (
	session: CdpSessionHandle,
	record: RuntimeRemoteObject | undefined,
	options: EvalRequestOptions,
): Promise<unknown> => {
	if (!record) {
		return null
	}

	if ((options.returnByValue ?? true) && shouldMaterializeByValue(record)) {
		try {
			const byValuePayload = await session.sendAndWait(
				'Runtime.callFunctionOn',
				{
					objectId: record.objectId,
					functionDeclaration: 'function () { return this; }',
					returnByValue: true,
				},
				{ timeoutMs: options.timeoutMs },
			)

			if (byValuePayload.result) {
				return await serializeRemoteObject(byValuePayload.result, session)
			}
		} catch {
			// Fall back to shallow preview serialization when CDP cannot materialize by value.
		}
	}

	return await serializeRemoteObject(record, session)
}

const shouldMaterializeByValue = (record: RuntimeRemoteObject): record is RuntimeRemoteObject & { objectId: string } => {
	return Boolean(record.objectId) && record.type === 'object' && (record.subtype == null || record.subtype === 'array')
}
