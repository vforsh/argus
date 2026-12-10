import { NATIVE_MESSAGING_PROTOCOL_VERSION, type ExtensionIframeMatch } from '@vforsh/argus-core'
import { createNativeMessaging } from '../native-messaging/messaging.js'
import { SessionManager, type ExtensionSession } from '../native-messaging/session-manager.js'
import type { ExtensionToTabHost, TabHostToExtension } from '../native-messaging/types.js'
import type { CdpSourceHandle, CdpSourceTarget, CdpSourceBaseOptions } from './types.js'
import type { CdpTargetContext } from '../cdp/connection.js'
import { CDP_HEALTH_PROBE_TIMEOUT_MS, type CdpTransportCheck } from '../cdp/health.js'
import {
	buildFrameTargetContext,
	buildPageTarget,
	createEmptyFrameState,
	createNotAttachedError,
	isSelectedTargetReady,
	parseExtensionTargetId,
	type ExtensionFrameState,
} from './extension-frame-state.js'
import { createDelegatingSession, type DelegatingSessionController } from './extension-delegating-session.js'
import type { IgnoreMatcher } from '../cdp/ignoreList.js'
import { registerExtensionSessionEventHandlers } from './extension-session-events.js'
import { createControlExtensionSource } from './extension-control-source.js'
import { createTargetRecovery } from './extension-target-recovery.js'
import { applyExtensionFrameSnapshot, type ApplyFrameSnapshotDeps } from './extension-frame-snapshot.js'
import {
	getSelectedExtensionTarget,
	listExtensionTargets,
	reconcileExtensionTargetSelection,
	refreshExtensionFrameTitle,
	removeExtensionFrame,
	seedExtensionFrameState,
	setRequestedTargetSelection,
} from './extension-frame-runtime.js'
import { formatError } from '@vforsh/argus-core'

export type ExtensionSourceOptions = CdpSourceBaseOptions & {
	role?: 'tab' | 'control'
}

/**
 * Create an extension source that connects to Chrome via Native Messaging.
 * Returns a handle that can be used to control the source and access CDP session.
 */
export const createExtensionSource = (options: ExtensionSourceOptions): CdpSourceHandle => {
	if (options.role === 'control') {
		return createControlExtensionSource(options)
	}

	const { events, ignoreMatcher, stripUrlPrefixes, sourcemaps, watcherId, watcherHost, watcherPort } = options

	// The shared log mapper takes the matcher object shape (mirrors createCdpSource).
	const ignoreMatcherObj: IgnoreMatcher | null = ignoreMatcher ? { matches: ignoreMatcher } : null

	const messaging = createNativeMessaging<ExtensionToTabHost, TabHostToExtension>()
	const hostInfo = {
		watcherId: watcherId ?? 'extension',
		watcherHost: watcherHost ?? '127.0.0.1',
		watcherPort: watcherPort ?? 0,
		watcherPid: process.pid,
	}
	let currentSession: ExtensionSession | null = null
	let stopping = false
	const childHoldOwners = new Set<string>()
	const childWaitingHandlers = new Set<(sessionId: string) => Promise<void>>()
	const frameStateByTabId = new Map<number, ExtensionFrameState>()
	const delegatingSessions = new Set<DelegatingSessionController>()
	const getCurrentExtensionSession = (): ExtensionSession => {
		if (!currentSession) {
			throw createNotAttachedError()
		}
		return currentSession
	}

	const targetRecovery = createTargetRecovery({
		getCurrentSession: () => currentSession,
		getOrCreateFrameState,
		refreshFrameTree,
		reconcileTargetSelection,
	})

	const frameSnapshotDeps: ApplyFrameSnapshotDeps = {
		removeFrame,
		refreshFrameTitle: (session, frameId) => refreshFrameTitle(session, frameId),
		reconcileTargetSelection,
		emitTargetChanged,
	}

	const sessionManager = new SessionManager(messaging, {
		onAttach: (session: ExtensionSession) => {
			console.error(`[ExtensionSource] Tab attached: ${session.tabId} - ${session.url}`)
			currentSession = session
			rebindDelegatingSessions()
			seedFrameState(session)
			// The extension keeps the hold per attachment; a fresh attachment starts without it.
			if (childHoldOwners.size > 0) {
				sessionManager.setChildTargetHold(session.tabId, true)
			}
			void bootstrapAttachedSession(session)
		},

		onDetach: (tabId: number, reason: string) => {
			console.error(`[ExtensionSource] Tab detached: ${tabId} - ${reason}`)
			targetRecovery.clear(tabId)
			frameStateByTabId.delete(tabId)
			// Older extensions forward every tab's detach to every tab host. Another tab's detach says
			// nothing about the tab this watcher holds; without a session (e.g. a failed attach) the
			// reason is still worth reporting.
			if (currentSession && currentSession.tabId !== tabId) {
				return
			}
			currentSession = null
			rebindDelegatingSessions()
			emitStatus(null, reason)
			events.onDetach?.(reason)
		},

		onTargetSelected: (tabId, frameId) => {
			const session = currentSession
			if (!session || session.tabId !== tabId) {
				const state = getOrCreateFrameState(tabId)
				setRequestedTargetSelection(state, frameId)
				return
			}
			requestTargetSelection(session, frameId)
		},

		onFrameSnapshot: (snapshot) => {
			const session = currentSession
			if (!session || session.tabId !== snapshot.tabId) {
				return
			}
			applyExtensionFrameSnapshot(session, getOrCreateFrameState(snapshot.tabId), snapshot, frameSnapshotDeps)
		},

		onChildTargetWaiting: ({ tabId, sessionId }) => {
			void releaseAfterHandlers(tabId, sessionId)
		},
	})

	/**
	 * The child's frames arrived in the snapshot just before this message, though its navigation may
	 * not have committed yet (no URL, so selection cannot match it). Handlers arm it, then it runs.
	 * Always released, whatever the handlers do.
	 */
	async function releaseAfterHandlers(tabId: number, sessionId: string): Promise<void> {
		try {
			if (currentSession?.tabId === tabId) {
				for (const handler of childWaitingHandlers) {
					await handler(sessionId)
				}
			}
		} catch (error) {
			console.error(`[ExtensionSource] Child target setup failed: ${formatError(error)}`)
		} finally {
			sessionManager.releaseChildTarget(tabId, sessionId)
		}
	}

	// Proxy session follows the currently selected page/frame target inside the attached tab.
	const { session: proxySession, controller: proxyController } = createDelegatingSession({
		getCurrentSession: () => currentSession,
		requireCurrentSession: getCurrentExtensionSession,
		getTargetContext: () => getCurrentTargetContext() ?? { kind: 'page' },
		getReadyTargetContext: async () => {
			const context = getCurrentTargetContext() ?? { kind: 'page' as const }
			return context.kind === 'frame' ? targetRecovery.waitForSelectedFrameCommandTarget() : context
		},
		prepareCommand: async (command) => {
			if (command.targetContext.kind !== 'frame') {
				return undefined
			}

			const budgetMs = command.commandOptions?.timeoutMs
			const startedAt = Date.now()
			const readyTargetContext = await targetRecovery.waitForSelectedFrameCommandTarget(budgetMs)
			// Waiting for the frame spent part of the command's deadline; the command gets the rest.
			const commandOptions = budgetMs == null ? undefined : { ...command.commandOptions, timeoutMs: Math.max(1, budgetMs - (Date.now() - startedAt)) }
			// Checking the method first narrows `command.params` to Runtime.evaluate's shape.
			if (command.method !== 'Runtime.evaluate' || readyTargetContext.sessionId || command.params?.contextId != null) {
				return { targetContext: readyTargetContext, commandOptions }
			}

			return {
				targetContext: readyTargetContext,
				commandOptions,
				params: {
					...(command.params ?? { expression: '' }),
					contextId: readyTargetContext.executionContextId,
				},
			}
		},
	})
	delegatingSessions.add(proxyController)

	// Page session stays pinned to the top-level tab for page-scoped features like the indicator and inject-on-attach.
	const { session: pageSession, controller: pageController } = createDelegatingSession({
		getCurrentSession: () => currentSession,
		requireCurrentSession: getCurrentExtensionSession,
		getTargetContext: () => ({ kind: 'page' }),
	})
	delegatingSessions.add(pageController)

	messaging.start()
	messaging.send({ type: 'host_ready' })
	sendHostInfo()
	messaging.onDisconnect(() => {
		console.error('[ExtensionSource] Extension disconnected')
		if (!stopping) {
			emitStatus(null, 'extension_disconnected')
			events.onDetach?.('extension_disconnected')
		}
	})

	const stop = async (): Promise<void> => {
		stopping = true
		targetRecovery.clearAll()
		disposeDelegatingSessions()
		messaging.stop()
	}

	const listTargets = async (): Promise<CdpSourceTarget[]> => {
		const session = currentSession
		if (!session) {
			return []
		}

		return listExtensionTargets(session, frameStateByTabId.get(session.tabId))
	}

	const attachTarget = async (targetId: string, options?: { iframeMatch?: ExtensionIframeMatch }) => {
		const target = parseExtensionTargetId(targetId)
		const session = currentSession
		if (!session) {
			if (target.frameId) {
				throw new Error(`Cannot attach iframe ${target.frameId} before tab ${target.tabId} is attached`)
			}
			throw new Error(`Watcher ${hostInfo.watcherId} is a tab watcher. Use extension-control to attach tab ${target.tabId}.`)
		}
		if (session.tabId !== target.tabId) {
			throw new Error(`Watcher ${hostInfo.watcherId} is pinned to tab ${session.tabId}, not tab ${target.tabId}`)
		}
		requestTargetSelection(session, target.frameId, (target.frameId && options?.iframeMatch) || null)
		return { ok: true as const, tab: sessionToBrowserTab(session), watcherId: hostInfo.watcherId }
	}

	const detachTarget = async (targetId: string) => {
		const target = parseExtensionTargetId(targetId)
		const session = currentSession
		if (!session || session.tabId === target.tabId) {
			sessionManager.detachTab(target.tabId)
			return {
				ok: true as const,
				tab: session
					? { ...sessionToBrowserTab(session), attached: false, watcherId: undefined }
					: { tabId: target.tabId, url: '', title: '', attached: false },
			}
		}
		throw new Error(`Watcher ${hostInfo.watcherId} is pinned to tab ${session.tabId}, not tab ${target.tabId}`)
	}

	return {
		session: proxySession,
		pageSession,
		healthChecks: { checkTransport: () => pingExtensionBridge(currentSession) },
		readBrowserCookies: async ({ domain, url }) => {
			const session = getCurrentExtensionSession()
			return await sessionManager.getCookies(session.tabId, {
				domain: domain ?? undefined,
				url: url ?? undefined,
			})
		},
		getNetFilterContext: () => {
			const session = currentSession
			if (!session) {
				return null
			}

			const state = frameStateByTabId.get(session.tabId)
			const selectedTarget = getSelectedTarget(session)
			return {
				sourceMode: 'extension',
				selectedFrameId: state?.activeFrameId ?? null,
				topFrameId: state?.topFrameId ?? session.topFrameId,
				selectedTargetUrl: selectedTarget?.url ?? session.url,
				pageUrl: session.url,
			}
		},
		childTargetHold: {
			setEnabled: (owner, enabled) => {
				const wasEnabled = childHoldOwners.size > 0
				if (enabled) {
					childHoldOwners.add(owner)
				} else {
					childHoldOwners.delete(owner)
				}
				const isEnabled = childHoldOwners.size > 0
				if (isEnabled !== wasEnabled && currentSession) {
					sessionManager.setChildTargetHold(currentSession.tabId, isEnabled)
				}
			},
			onWaiting: (handler) => {
				childWaitingHandlers.add(handler)
				return () => {
					childWaitingHandlers.delete(handler)
				}
			},
		},
		getFrameSessionId: (frameId) => {
			const session = currentSession
			if (!session) {
				return null
			}

			const state = frameStateByTabId.get(session.tabId)
			return state?.frames.get(frameId)?.sessionId ?? null
		},
		listChildSessionIds: () => {
			const session = currentSession
			if (!session) {
				return []
			}

			const state = frameStateByTabId.get(session.tabId)
			if (!state) {
				return []
			}

			const ids = new Set<string>()
			for (const frame of state.frames.values()) {
				if (frame.sessionId) {
					ids.add(frame.sessionId)
				}
			}
			return [...ids]
		},
		syncWatcherInfo: (info) => {
			hostInfo.watcherId = info.watcherId
			hostInfo.watcherHost = info.watcherHost
			hostInfo.watcherPort = info.watcherPort
			hostInfo.watcherPid = info.watcherPid
			sendHostInfo()
		},
		stop,
		listTargets,
		attachTarget,
		detachTarget,
	}

	function sendHostInfo(): void {
		messaging.send({
			type: 'host_info',
			watcherId: hostInfo.watcherId,
			watcherHost: hostInfo.watcherHost,
			watcherPort: hostInfo.watcherPort,
			pid: hostInfo.watcherPid,
			protocolVersion: NATIVE_MESSAGING_PROTOCOL_VERSION,
		})
	}

	function rebindDelegatingSessions(): void {
		for (const controller of delegatingSessions) {
			controller.rebind()
		}
	}

	function disposeDelegatingSessions(): void {
		for (const controller of delegatingSessions) {
			controller.dispose()
		}
		delegatingSessions.clear()
	}

	async function bootstrapAttachedSession(session: ExtensionSession): Promise<void> {
		try {
			registerExtensionSessionEventHandlers({
				session,
				events,
				ignoreMatcher: ignoreMatcherObj,
				stripUrlPrefixes,
				sourcemaps,
				getOrCreateFrameState,
				reconcileTargetSelection,
				removeFrame,
				refreshFrameTitle,
				emitTargetChanged,
				setCurrentSession: (nextSession) => {
					currentSession = nextSession
				},
			})
			await enableBootstrapDomains(session)
			await refreshFrameTree(session)

			if (currentSession?.tabId !== session.tabId) {
				return
			}

			/**
			 * Selection can land before bootstrap finishes (for example when the extension restores the
			 * last iframe immediately after reconnect). Respect the current selected target here so the
			 * watcher status and page indicator do not get overwritten with the parent page afterward.
			 */
			const target = getSelectedTarget(session) ?? buildPageTarget(session, { attached: true })
			emitStatus(target, null)
			await events.onAttach?.(session.handle, target)
			reconcileTargetSelection(session)
			messaging.send({ type: 'tab_initialization', tabId: session.tabId, ok: true })
		} catch (error) {
			const message = formatError(error)
			console.error(`[ExtensionSource] Failed to bootstrap attached tab ${session.tabId}: ${message}`)
			messaging.send({ type: 'tab_initialization', tabId: session.tabId, ok: false, error: message })

			if (currentSession?.tabId === session.tabId) {
				emitStatus(null, message)
				events.onDetach?.(message)
			}
		}
	}

	/**
	 * Subscribe before enabling Runtime/Page so we don't miss the initial execution contexts
	 * that Chrome emits as soon as Runtime becomes active.
	 */
	async function enableBootstrapDomains(session: ExtensionSession): Promise<void> {
		await session.handle.sendAndWait('Runtime.enable')
		await session.handle.sendAndWait('Page.enable')
	}

	function getCurrentTargetContext(): CdpTargetContext | null {
		const session = currentSession
		if (!session) {
			return null
		}

		const state = frameStateByTabId.get(session.tabId)
		const frameId = state?.requestedFrameId ?? state?.activeFrameId
		if (!state || !frameId) {
			return { kind: 'page' }
		}

		return buildFrameTargetContext(state, frameId)
	}

	function getOrCreateFrameState(tabId: number): ExtensionFrameState {
		const existing = frameStateByTabId.get(tabId)
		if (existing) {
			return existing
		}

		const created = createEmptyFrameState()
		frameStateByTabId.set(tabId, created)
		return created
	}

	function seedFrameState(session: ExtensionSession): ExtensionFrameState {
		const state = getOrCreateFrameState(session.tabId)
		return seedExtensionFrameState(session, state)
	}

	function emitStatus(target: CdpSourceTarget | null, reason: string | null): void {
		const session = currentSession
		const targetReady = target == null ? null : session ? isTargetReady(session.tabId) : true
		events.onStatus({
			attached: Boolean(target),
			targetReady,
			target: target
				? {
						id: target.id,
						title: target.title,
						url: target.url,
						type: target.type ?? 'page',
						parentId: target.parentId ?? null,
					}
				: null,
			reason,
		})
	}

	function emitTargetChanged(session: ExtensionSession): void {
		const target = getSelectedTarget(session)
		if (!target) {
			return
		}
		const state = getOrCreateFrameState(session.tabId)
		if (state.activeAttachedAt == null) {
			state.activeAttachedAt = Date.now()
		}
		const targetReady = isTargetReady(session.tabId)
		emitStatus(target, null)
		messaging.send({
			type: 'target_info',
			targetId: target.id,
			title: target.title,
			url: target.url,
			attachedAt: state.activeAttachedAt,
			targetReady,
		})
		events.onTargetChanged?.(session.handle, target)
	}

	function getSelectedTarget(session: ExtensionSession): CdpSourceTarget | null {
		return getSelectedExtensionTarget(session, frameStateByTabId.get(session.tabId))
	}

	function requestTargetSelection(session: ExtensionSession, frameId: string | null, match?: ExtensionIframeMatch | null): void {
		const state = getOrCreateFrameState(session.tabId)
		setRequestedTargetSelection(state, frameId, match)
		reconcileTargetSelection(session)
	}

	/**
	 * Popup selection can arrive before the iframe's session is fully bootstrapped.
	 * Keep the request pending until the frame is discovered instead of routing commands
	 * to the parent page and pretending the switch already happened.
	 */
	function reconcileTargetSelection(session: ExtensionSession): boolean {
		const state = getOrCreateFrameState(session.tabId)
		const changed = reconcileExtensionTargetSelection(state, () => {
			emitTargetChanged(session)
		})
		targetRecovery.sync(session, state)
		return changed
	}

	/**
	 * Pull the extension's authoritative frame table, forcing a Chrome re-read. Replaces
	 * the pre-C2 direct `Page.getFrameTree` call so the extension's table and this state
	 * can no longer drift. The reply is applied by the onFrameSnapshot handler in wire
	 * order before this resolves — applying it here too would reintroduce the stale-apply
	 * inversion documented on SessionManager.handleFrameSnapshot.
	 */
	async function refreshFrameTree(session: ExtensionSession): Promise<void> {
		await session.requestFrameSnapshot({ refresh: true })
	}

	function removeFrame(tabId: number, frameId: string): void {
		const state = getOrCreateFrameState(tabId)
		removeExtensionFrame(state, frameId)
	}

	/**
	 * Frame tree metadata does not include the iframe document title, so we resolve it from the
	 * frame's default execution context and cache it alongside the rest of the frame state.
	 */
	async function refreshFrameTitle(session: ExtensionSession, frameId: string, contextId?: number): Promise<void> {
		const state = getOrCreateFrameState(session.tabId)
		await refreshExtensionFrameTitle(
			session,
			state,
			frameId,
			() => {
				emitTargetChanged(session)
			},
			contextId,
		)
	}

	function isTargetReady(tabId: number): boolean {
		return isSelectedTargetReady(getOrCreateFrameState(tabId))
	}
}

const sessionToBrowserTab = (session: ExtensionSession) => ({
	tabId: session.tabId,
	url: session.url,
	title: session.title,
	faviconUrl: session.faviconUrl,
	attached: true,
})

/**
 * Round-trip the extension without touching the page: an unrefreshed frame-snapshot request is
 * answered from the worker's cached frame table. The renderer probe alone cannot separate a wedged
 * page from a stalled extension worker or native channel — both just time out through the same
 * bridge — and only the page case is fixed by reloading it.
 */
const pingExtensionBridge = async (session: ExtensionSession | null): Promise<CdpTransportCheck> => {
	if (!session) return { state: 'ok' }
	try {
		await session.requestFrameSnapshot({ timeoutMs: CDP_HEALTH_PROBE_TIMEOUT_MS })
		return { state: 'ok' }
	} catch {
		return { state: 'bridge_unresponsive', detail: `no reply within ${CDP_HEALTH_PROBE_TIMEOUT_MS}ms` }
	}
}
