import type { CdpMethod, CdpParams } from '../cdp/protocol.js'
import type { NetMockScope } from '@vforsh/argus-core'
import type { CdpEventMeta, CdpSessionHandle } from '../cdp/connection.js'
import { hasErrorCode } from '../errors.js'
import { formatError } from '@vforsh/argus-core'
import type { CdpChildTargetHold } from '../sources/types.js'

/** CDP routing information for the target currently selected by the watcher. */
export type NetMockSelectedTarget = {
	frameId: string | null
	topFrameId: string | null
	sessionId: string | null
}

/** Normalized `Fetch.requestPaused` event with the originating CDP session. */
export type NetMockPausedRequest = {
	requestId: string
	url: string
	method: string
	resourceType: string
	frameId: string | null
	sessionId: string | null
	headers: Record<string, string>
	/** Present when the request paused at the response stage (after `interceptResponse: true`). */
	response: NetMockPausedResponse | null
}

/** Real server outcome of a request paused at the response stage. */
export type NetMockPausedResponse = {
	/** HTTP status; null when the request failed at the network level. */
	statusCode: number | null
	statusText: string
	headers: Array<{ name: string; value: string }>
	/** Network error reason when the request failed before a response arrived. */
	errorReason: string | null
}

/** Stable CDP session and dynamic selected-target lookup used by interception. */
export type NetMockInterceptionBinding = {
	/** Stable top-level session; child-target commands are routed with explicit CDP session ids. */
	pageSession: CdpSessionHandle
	/** Resolves the currently selected target each time so `selected` rules follow iframe selection. */
	getSelectedTarget: () => NetMockSelectedTarget | null
	/**
	 * Pauses new iframe targets until interception is armed on them (extension mode). Without it a
	 * tab reload recreates the selected out-of-process iframe and its boot requests go out before
	 * `Fetch.enable` reaches the new session.
	 */
	childTargetHold?: CdpChildTargetHold
}

type InterceptionTarget = {
	key: string
	sessionId: string | null
}

type FetchRequestPausedParams = {
	requestId?: string
	request?: {
		url?: string
		method?: string
		headers?: Record<string, string>
	}
	resourceType?: string
	frameId?: string
	responseStatusCode?: number
	responseStatusText?: string
	responseHeaders?: Array<{ name: string; value: string }>
	responseErrorReason?: string
}

const PAGE_TARGET: InterceptionTarget = { key: 'page', sessionId: null }

/**
 * How long a new child target stays armed before it can be matched to the selection. A held iframe
 * attaches before its navigation commits (no URL yet, so `--iframe-url` cannot resolve); by the time
 * it requests anything, the commit has re-resolved the selection. Unselected iframes are disarmed
 * when this runs out.
 */
const PROVISIONAL_ARM_MS = 10_000

/** Owns Fetch-domain lifecycle across the top-level page and the currently selected iframe target. */
export class NetMockInterception {
	private binding: NetMockInterceptionBinding | null = null
	private bound = false
	private readonly enabledTargets = new Map<string, InterceptionTarget>()
	/** New child sessions armed before they could be matched to the selection; see PROVISIONAL_ARM_MS. */
	private readonly provisionalSessions = new Map<string, ReturnType<typeof setTimeout>>()
	private lastScopes: ReadonlySet<NetMockScope> = new Set()
	private reconcileTail: Promise<void> = Promise.resolve()

	public constructor(
		private readonly onPaused: (request: NetMockPausedRequest) => void,
		private readonly onError: (error: unknown) => void,
	) {}

	public bind(binding: NetMockInterceptionBinding): void {
		this.binding = binding
		if (this.bound) {
			return
		}

		this.bound = true
		binding.pageSession.onEvent('Fetch.requestPaused', (params, meta) => {
			const request = parsePausedRequest(params, meta)
			if (request) {
				this.onPaused(request)
			}
		})
	}

	public get enabled(): boolean {
		return this.enabledTargets.size > 0
	}

	/**
	 * Classify the selected target when it is a child iframe: `oopif` has its own CDP session, so
	 * page-session interception never sees its requests; `same-process` is reached by a `page` rule,
	 * but so is every other frame. CDP watchers report no `topFrameId`, so a CDP iframe watcher,
	 * whose page session already is the iframe, is `null`.
	 */
	public describeSelectedChildFrame(): 'oopif' | 'same-process' | null {
		const selected = this.binding?.getSelectedTarget() ?? null
		if (!selected?.frameId) {
			return null
		}
		if (selected.sessionId != null) {
			return 'oopif'
		}
		return selected.topFrameId != null && selected.frameId !== selected.topFrameId ? 'same-process' : null
	}

	public matchesScope(scope: NetMockScope, request: NetMockPausedRequest): boolean {
		if (scope === 'page') {
			return request.sessionId === null
		}

		const selected = this.binding?.getSelectedTarget() ?? null
		if (selected?.sessionId) {
			return request.sessionId === selected.sessionId
		}
		if (request.sessionId !== null) {
			return false
		}

		const selectedFrameId = selected?.frameId ?? null
		const selectedIsChildFrame = selectedFrameId !== null && selectedFrameId !== selected?.topFrameId
		return !selectedIsChildFrame || request.frameId === selectedFrameId
	}

	/** Resolve a paused request; returns `false` when the command failed (non-benign failures are reported via `onError`). */
	public sendRequestCommand<M extends CdpMethod>(request: NetMockPausedRequest, method: M, params: CdpParams<M>): Promise<boolean> {
		return this.sendCommand({ key: request.sessionId ? `session:${request.sessionId}` : 'page', sessionId: request.sessionId }, method, params)
	}

	/** Read the real body of a request paused at the response stage; null when CDP could not provide it. */
	public async readResponseBody(request: NetMockPausedRequest): Promise<{ body: string; base64Encoded: boolean } | null> {
		const session = this.binding?.pageSession
		if (!session?.isAttached()) {
			return null
		}

		try {
			const result = await session.sendAndWait(
				'Fetch.getResponseBody',
				{ requestId: request.requestId },
				request.sessionId ? { sessionId: request.sessionId } : undefined,
			)
			return typeof result.body === 'string' ? { body: result.body, base64Encoded: result.base64Encoded === true } : null
		} catch (error) {
			this.reportError(error)
			return null
		}
	}

	/**
	 * Arm a new, still paused child target. With `selected` rules active it gets interception even
	 * though selection cannot tell yet whether it is the selected iframe: its first requests come
	 * after its navigation commits, and `matchesScope` judges them against the selection then.
	 */
	public armChildTarget(sessionId: string, scopes: ReadonlySet<NetMockScope>): Promise<boolean> {
		if (scopes.has('selected') && !this.provisionalSessions.has(sessionId)) {
			const timer = setTimeout(() => {
				this.provisionalSessions.delete(sessionId)
				void this.reconcile(this.lastScopes)
			}, PROVISIONAL_ARM_MS)
			timer.unref?.()
			this.provisionalSessions.set(sessionId, timer)
		}
		return this.reconcile(scopes)
	}

	public reconcile(scopes: ReadonlySet<NetMockScope>, reset = false): Promise<boolean> {
		const requestedScopes = new Set(scopes)
		this.lastScopes = requestedScopes
		const operation = this.reconcileTail.then(() => this.applyReconcile(requestedScopes, reset))
		// Target-change events can arrive while CDP commands are in flight. Keep
		// lifecycle mutations ordered so an older iframe cannot remain enabled.
		this.reconcileTail = operation.then(
			() => undefined,
			() => undefined,
		)
		return operation
	}

	private async applyReconcile(scopes: ReadonlySet<NetMockScope>, reset: boolean): Promise<boolean> {
		if (reset) {
			// A fresh underlying attachment invalidates old session ids; there is nothing useful to disable.
			this.enabledTargets.clear()
			this.clearProvisionalSessions()
		}

		const session = this.binding?.pageSession
		if (!session?.isAttached()) {
			this.enabledTargets.clear()
			return false
		}

		const desiredTargets = this.getDesiredTargets(scopes)
		for (const [key, target] of this.enabledTargets) {
			if (!desiredTargets.has(key)) {
				await this.sendCommand(target, 'Fetch.disable')
				this.enabledTargets.delete(key)
			}
		}

		for (const [key, target] of desiredTargets) {
			if (this.enabledTargets.has(key)) {
				continue
			}
			const enabled = await this.sendCommand(target, 'Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
			if (enabled) {
				this.enabledTargets.set(key, target)
			}
		}

		return this.enabled
	}

	public onDetach(): void {
		this.enabledTargets.clear()
		this.clearProvisionalSessions()
	}

	private clearProvisionalSessions(): void {
		for (const timer of this.provisionalSessions.values()) {
			clearTimeout(timer)
		}
		this.provisionalSessions.clear()
	}

	private getDesiredTargets(scopes: ReadonlySet<NetMockScope>): Map<string, InterceptionTarget> {
		const targets = new Map<string, InterceptionTarget>()
		if (scopes.has('page')) {
			targets.set(PAGE_TARGET.key, PAGE_TARGET)
		}
		if (!scopes.has('selected')) {
			return targets
		}

		const sessionId = this.binding?.getSelectedTarget()?.sessionId ?? null
		const selectedTarget = sessionId ? { key: `session:${sessionId}`, sessionId } : PAGE_TARGET
		targets.set(selectedTarget.key, selectedTarget)
		for (const provisional of this.provisionalSessions.keys()) {
			targets.set(`session:${provisional}`, { key: `session:${provisional}`, sessionId: provisional })
		}
		return targets
	}

	private async sendCommand<M extends CdpMethod>(
		target: InterceptionTarget,
		method: M,
		params: CdpParams<M> = {} as CdpParams<M>,
	): Promise<boolean> {
		const session = this.binding?.pageSession
		if (!session?.isAttached()) {
			return false
		}

		try {
			await session.sendAndWait(method, params, target.sessionId ? { sessionId: target.sessionId } : undefined)
			return true
		} catch (error) {
			this.reportError(error)
			return false
		}
	}

	/** Forward a failed command to `onError` unless it is the expected fallout of navigation or detach. */
	private reportError(error: unknown): void {
		if (!isBenignInterceptionError(error)) {
			this.onError(error)
		}
	}
}

const parsePausedRequest = (params: unknown, meta: CdpEventMeta): NetMockPausedRequest | null => {
	const paused = params as FetchRequestPausedParams
	const requestId = paused?.requestId
	if (typeof requestId !== 'string' || requestId === '') {
		return null
	}

	return {
		requestId,
		url: paused.request?.url ?? '',
		method: paused.request?.method ?? 'GET',
		resourceType: paused.resourceType ?? '',
		frameId: paused.frameId ?? null,
		sessionId: meta.sessionId ?? null,
		headers: paused.request?.headers ?? {},
		response: parsePausedResponse(paused),
	}
}

const parsePausedResponse = (paused: FetchRequestPausedParams): NetMockPausedResponse | null => {
	if (paused.responseStatusCode === undefined && paused.responseErrorReason === undefined) {
		return null
	}

	return {
		statusCode: paused.responseStatusCode ?? null,
		statusText: paused.responseStatusText ?? '',
		headers: paused.responseHeaders ?? [],
		errorReason: paused.responseErrorReason ?? null,
	}
}

const isBenignInterceptionError = (error: unknown): boolean => {
	if (hasErrorCode(error, 'cdp_not_attached')) {
		return true
	}
	const message = formatError(error)
	return (
		message.includes('Invalid InterceptionId') ||
		message.includes('Inspected target navigated or closed') ||
		message.includes('Session with given id not found') ||
		message.includes('No target with given id')
	)
}
