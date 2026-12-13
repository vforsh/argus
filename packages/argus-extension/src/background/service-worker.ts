import { buildWorkerDiagnostics, buildWorkerPopupStatus } from './worker-diagnostics.js'
import { startLifecycleJournal, recordLifecycle } from './lifecycle-journal.js'
/**
 * Service Worker - Main entry point for the Argus CDP Bridge extension.
 * Owns one debugger manager plus one Native Messaging bridge session per attached tab,
 * and answers popup messages (see `popup-protocol.ts` for the message shapes).
 */

import { TabAttachments } from './tab-attachments.js'
import { TabWatcherNames } from './tab-watcher-names.js'
import { DebuggerManager } from './debugger-manager.js'
import type { TabBridgeSessionOptions } from './tab-bridge-session.js'
import { ControlBridgeSession, type TabActionResult } from './control-bridge-session.js'
import { type RememberedTargetSelection, TargetSelectionHistoryStore, matchRememberedIframeTarget } from './target-selection-history.js'
import { TargetVisibilityHistoryStore, matchesHiddenTarget } from './target-visibility-history.js'
import { listBrowserTabs } from './tab-list.js'
import { syncActionBadge } from './action-badge.js'
import { buildWatcherStatus } from './watcher-status.js'
import {
	getPageUrlForTab,
	getPopupTarget,
	getPopupTargets,
	getRequiredIframeTarget,
	parseWatcherTargetId,
	toSelectionTarget,
} from './popup-targets.js'
import type {
	PopupActionMessage,
	PopupEvent,
	PopupResponse,
	PopupResponseFor,
	PopupTabWithTargets,
	PopupTarget,
	PopupWatcherStatus,
} from './popup-protocol.js'
import type { TabInfo, TabMuteResult } from '../types/messages.js'
import { formatError } from '@vforsh/argus-core/error-message'

startLifecycleJournal()
const initializedAt = Date.now()
const debuggerManager = new DebuggerManager()
const controlBridgeSession: ControlBridgeSession = new ControlBridgeSession(debuggerManager, {
	onWatcherInfo: (info) => {
		recordEvent('info', 'bridge', `Control watcher ready: ${info.watcherId} (pid ${info.pid})`)
	},
	onAttachTabWatcher: attachTabFromControl,
	onDetachTabWatcher: detachTabFromControl,
	onSetTabMuted: setTabMutedFromControl,
	onOpenTab: openTabFromControl,
	getWatcherIdForTab,
	getDiagnostics: () => buildWorkerDiagnostics(controlBridgeSession, bridgeSessions.entries(), debuggerManager, recentEvents),
	onDisconnect: () => {
		recordEvent('error', 'bridge', 'Control native host disconnected')
	},
})
const tabWatcherNames = new TabWatcherNames()
const tabAttachments = new TabAttachments(
	debuggerManager,
	{
		onWatcherInfo: (info, tabId) => recordEvent('info', 'bridge', `Watcher ready for tab ${tabId}: ${info.watcherId} (pid ${info.pid})`),
		onTargetInfo: (info) => syncSelectedFrameFromWatcher(info.targetId),
		onDisconnect: (tabId) => {
			recordEvent('error', 'bridge', `Native host disconnected for tab ${tabId}`)
			void syncActionBadge(debuggerManager)
		},
		onError: (error) => recordEvent('error', 'bridge', formatError(error)),
	},
	{
		names: tabWatcherNames,
		getTabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url,
	},
)
chrome.tabs.onRemoved?.addListener((tabId) => void tabWatcherNames.forget(tabId))
const attachments = tabAttachments.records

/**
 * Live view over the attached tabs' sessions.
 *
 * Exported for the tests, which assert on session identity and lifetime.
 */
const bridgeSessions = {
	get: (tabId: number) => attachments.get(tabId)?.session,
	has: (tabId: number) => attachments.has(tabId),
	keys: () => attachments.keys(),
	values: () => [...attachments.values()].map((attachment) => attachment.session),
	entries: () => [...attachments.entries()].map(([tabId, attachment]) => [tabId, attachment.session] as const),
}
const targetSelectionHistory = new TargetSelectionHistoryStore()
const targetVisibilityHistory = new TargetVisibilityHistoryStore()
const recentEvents: PopupEvent[] = []
const MAX_RECENT_EVENTS = 8
const REMEMBERED_TARGET_RETRY_EVENTS = new Set(['Page.frameAttached', 'Page.frameDetached', 'Page.frameNavigated'])

function recordEvent(level: PopupEvent['level'], source: PopupEvent['source'], message: string): void {
	recentEvents.unshift({
		ts: Date.now(),
		level,
		source,
		message,
	})

	if (recentEvents.length > MAX_RECENT_EVENTS) {
		recentEvents.length = MAX_RECENT_EVENTS
	}
}

debuggerManager.onDetach((tabId, reason) => {
	clearTabState(tabId)
	recordEvent('error', 'debugger', `Tab ${tabId} detached: ${reason}`)
	void syncActionBadge(debuggerManager)
})

debuggerManager.onEvent((tabId, method) => {
	if (!shouldReplayRememberedTarget(tabId, method)) {
		return
	}

	void replayRememberedTargetSelection(tabId)
})

chrome.runtime.onMessage.addListener(
	(message: PopupActionMessage, _sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void) => {
		void handlePopupMessage(message, sendResponse)
		return true
	},
)

chrome.runtime.onStartup.addListener(() => {
	recordLifecycle('worker.startup')
	ensureControlBridgeSession()
})

chrome.runtime.onInstalled.addListener((details) => {
	recordLifecycle('worker.installed', { reason: details.reason })
	ensureControlBridgeSession()
})

async function handlePopupMessage(message: PopupActionMessage, sendResponse: (response: unknown) => void): Promise<void> {
	ensureControlBridgeSession()
	pruneStaleBridgeSessions()
	const response = await buildPopupResponse(message)
	await syncActionBadge(debuggerManager)
	sendResponse(response)
}

function ensureControlBridgeSession(): void {
	if (controlBridgeSession.isConnected()) {
		return
	}
	controlBridgeSession.connect()
}

ensureControlBridgeSession()

async function attachTabFromControl(tabId: number, options: TabBridgeSessionOptions = {}): Promise<TabActionResult> {
	try {
		const session = await tabAttachments.attach(tabId, options)
		setSelectedFrame(tabId, null)
		await prepareRememberedTargetSelection(tabId)
		recordEvent('info', 'bridge', `Control attached tab ${tabId}`)
		void syncActionBadge(debuggerManager)

		const tab = await getTabInfo(tabId)
		if (!tab) {
			return { ok: false, error: `Tab ${tabId} is no longer available` }
		}

		return { ok: true, tab, watcherId: session.getWatcherInfo()?.watcherId }
	} catch (error) {
		return { ok: false, error: formatError(error) }
	}
}

async function detachTabFromControl(tabId: number): Promise<TabActionResult> {
	try {
		await tabAttachments.detach(tabId)
		recordEvent('info', 'bridge', `Control detached tab ${tabId}`)
		void syncActionBadge(debuggerManager)

		const tab = await getTabInfo(tabId)
		if (!tab) {
			return { ok: false, error: `Tab ${tabId} is no longer available` }
		}

		return { ok: true, tab }
	} catch (error) {
		return { ok: false, error: formatError(error) }
	}
}

/** Stay under the host's 16s tab-action deadline; a slow page is returned still loading. */
const OPEN_TAB_LOAD_TIMEOUT_MS = 12_000

async function openTabFromControl(url: string): Promise<TabActionResult> {
	try {
		const created = await createTabInAnyWindow(url)
		if (created?.id === undefined) {
			return { ok: false, error: `Chrome did not report an id for the tab opened at ${url}` }
		}
		await waitForTabLoad(created.id, OPEN_TAB_LOAD_TIMEOUT_MS)
		const tab = await getTabInfo(created.id)
		if (!tab) {
			return { ok: false, error: `Tab ${created.id} opened at ${url} is no longer available` }
		}

		recordEvent('info', 'bridge', `Opened tab ${created.id}: ${url}`)
		return { ok: true, tab }
	} catch (error) {
		return { ok: false, error: formatError(error) }
	}
}

/**
 * Open `url` in a new tab, or in a new window when the browser has none.
 *
 * Chrome on macOS keeps running with every window closed; `chrome.tabs.create` then rejects with
 * "No current window", which failed `argus ext use --open` outright.
 */
async function createTabInAnyWindow(url: string): Promise<chrome.tabs.Tab | undefined> {
	// An explicit window id: without one Chrome uses its current window, which may be a popup or app window.
	const windows = await chrome.windows.getAll({ windowTypes: ['normal'] })
	const target = windows.find((window) => window.focused) ?? windows[0]
	if (target?.id !== undefined) {
		return chrome.tabs.create({ url, active: true, windowId: target.id })
	}
	const window = await chrome.windows.create({ url, focused: true })
	return window?.tabs?.[0]
}

function waitForTabLoad(tabId: number, timeoutMs: number): Promise<void> {
	return new Promise((resolve) => {
		const finish = (): void => {
			clearTimeout(timer)
			chrome.tabs.onUpdated.removeListener(onUpdated)
			chrome.tabs.onRemoved.removeListener(onRemoved)
			resolve()
		}
		const onUpdated = (updatedId: number, changeInfo: { status?: string }): void => {
			if (updatedId === tabId && changeInfo.status === 'complete') finish()
		}
		const onRemoved = (removedId: number): void => {
			if (removedId === tabId) finish()
		}
		const timer = setTimeout(finish, timeoutMs)
		chrome.tabs.onUpdated.addListener(onUpdated)
		chrome.tabs.onRemoved.addListener(onRemoved)
		// The load may have finished before the listeners were registered.
		void chrome.tabs
			.get(tabId)
			.then((tab) => {
				if (tab.status === 'complete') finish()
			})
			.catch(finish)
	})
}

async function setTabMutedFromControl(tabId: number, muted: boolean): Promise<TabMuteResult> {
	try {
		await chrome.tabs.update(tabId, { muted })
		const tab = await getTabInfo(tabId)
		if (!tab) {
			return { ok: false, error: `Tab ${tabId} is no longer available` }
		}

		recordEvent('info', 'bridge', `${muted ? 'Muted' : 'Unmuted'} tab ${tabId}`)
		return { ok: true, tab, muted }
	} catch (error) {
		return { ok: false, error: formatError(error) }
	}
}

async function buildPopupResponse<M extends PopupActionMessage>(message: M): Promise<PopupResponseFor<M['action']>> {
	// The union is narrowed per case below; the cast re-attaches each case's payload to
	// the caller's action, which TypeScript cannot infer through a switch on a generic.
	return (await dispatchPopupAction(message)) as PopupResponseFor<M['action']>
}

async function dispatchPopupAction(message: PopupActionMessage): Promise<PopupResponse> {
	try {
		switch (message.action) {
			case 'getTargets':
				return { success: true, tabs: await getTabsWithTargets() }

			case 'attach': {
				const { tabId } = message
				await tabAttachments.attach(tabId)
				setSelectedFrame(tabId, null)
				await prepareRememberedTargetSelection(tabId)
				recordEvent('info', 'popup', `Attached tab ${tabId}`)
				return { success: true }
			}

			case 'detach': {
				const { tabId } = message
				await tabAttachments.detach(tabId)
				recordEvent('info', 'popup', `Detached tab ${tabId}`)
				return { success: true }
			}

			case 'focusTab': {
				const { tabId } = message
				await focusTab(tabId)
				recordEvent('info', 'popup', `Focused tab ${tabId}`)
				return { success: true }
			}

			case 'selectTarget': {
				const { tabId, frameId } = message
				const session = bridgeSessions.get(tabId)
				if (!session) {
					return { success: false, error: `No watcher bridge for tab ${tabId}` }
				}

				const target = getPopupTarget(debuggerManager, tabId, frameId)
				if (!target) {
					return { success: false, error: `Unknown target for tab ${tabId}` }
				}

				session.selectTarget(frameId)
				clearPendingRememberedTarget(tabId)
				setSelectedFrame(tabId, frameId)
				await rememberTargetSelection(tabId, target)
				recordEvent('info', 'popup', `Selected ${frameId ? `iframe ${frameId}` : 'page'} on tab ${tabId}`)
				return { success: true }
			}

			case 'hideTarget': {
				const { tabId, frameId } = message
				const target = getRequiredIframeTarget(debuggerManager, tabId, frameId)
				await hideTarget(tabId, target)
				recordEvent('info', 'popup', `Hid iframe ${target.frameId} on tab ${tabId}`)
				return { success: true }
			}

			case 'showTarget': {
				const { tabId, frameId } = message
				const target = getRequiredIframeTarget(debuggerManager, tabId, frameId)
				await showTarget(tabId, target)
				recordEvent('info', 'popup', `Restored iframe ${target.frameId} on tab ${tabId}`)
				return { success: true }
			}

			case 'getStatus':
				return {
					success: true,
					status: buildWorkerPopupStatus(debuggerManager, getWatcherStatuses(), bridgeSessions.values()),
				}
		}
	} catch (err) {
		recordEvent('error', 'popup', err instanceof Error ? err.message : 'Unknown popup error')
		return {
			success: false,
			error: err instanceof Error ? err.message : 'Unknown error',
		}
	}
}

/**
 * Activating the tab is not enough when it lives in a background window, so explicitly focus the host window too.
 */
async function focusTab(tabId: number): Promise<void> {
	const tab = await chrome.tabs.get(tabId)
	await chrome.tabs.update(tabId, { active: true })
	await chrome.windows.update(tab.windowId, { focused: true })
}

function clearTabState(tabId: number): void {
	tabAttachments.forget(tabId)
}

/**
 * Chrome can drop the root debugger attachment from the infobar while the native host is still
 * alive long enough to keep reporting its last selected target. Trim those orphaned bridge
 * sessions before serving popup state so the badge and popup stay aligned with actual attachments.
 */
function pruneStaleBridgeSessions(): void {
	for (const [tabId, attachment] of attachments.entries()) {
		if (debuggerManager.isAttached(tabId) || !attachment.session.getTargetInfo()) {
			continue
		}

		clearTabState(tabId)
		recordEvent('error', 'bridge', `Pruned stale watcher state for tab ${tabId}`)
	}
}

async function getTabInfo(tabId: number): Promise<TabInfo | null> {
	const tabs = await listBrowserTabs(debuggerManager, undefined, {
		getWatcherIdForTab,
	})
	return tabs.find((tab) => tab.tabId === tabId) ?? null
}

function getWatcherIdForTab(tabId: number): string | null {
	return bridgeSessions.get(tabId)?.getWatcherInfo()?.watcherId ?? null
}

function getWatcherStatuses(): PopupWatcherStatus[] {
	return [...bridgeSessions.entries()]
		.map(([tabId, session]) => buildWatcherStatus(debuggerManager, tabId, session))
		.filter((status): status is PopupWatcherStatus => status !== null)
}

async function getTabsWithTargets(): Promise<PopupTabWithTargets[]> {
	const tabs = await listBrowserTabs(debuggerManager)
	return await Promise.all(
		tabs.map(async (tab) => {
			const session = bridgeSessions.get(tab.tabId)
			const { visibleTargets, hiddenTargets } = await getPopupTargetVisibility(tab.tabId, tab.attached)
			return {
				...tab,
				targets: visibleTargets,
				hiddenTargets,
				selectedFrameId: getSelectedFrameId(tab.tabId),
				watcher: session ? buildWatcherStatus(debuggerManager, tab.tabId, session) : null,
			}
		}),
	)
}

async function getPopupTargetVisibility(tabId: number, attached: boolean): Promise<{ visibleTargets: PopupTarget[]; hiddenTargets: PopupTarget[] }> {
	const targets = attached ? getPopupTargets(debuggerManager, tabId) : []
	const pageUrl = getPageUrlForTab(debuggerManager, tabId)
	if (!pageUrl) {
		return { visibleTargets: targets, hiddenTargets: [] }
	}

	const hiddenTargets = await filterHiddenTargets(pageUrl, targets)
	if (hiddenTargets.length === 0) {
		return { visibleTargets: targets, hiddenTargets }
	}

	return {
		visibleTargets: targets.filter((target) => !hiddenTargets.includes(target)),
		hiddenTargets,
	}
}

function syncSelectedFrameFromWatcher(targetId: string): void {
	const target = parseWatcherTargetId(targetId)
	if (!target) {
		return
	}

	setSelectedFrame(target.tabId, target.frameId)
}

function getSelectedFrameId(tabId: number): string | null | undefined {
	return attachments.get(tabId)?.selectedFrameId
}

async function rememberTargetSelection(tabId: number, target: PopupTarget): Promise<void> {
	const pageUrl = getPageUrlForTab(debuggerManager, tabId)
	if (!pageUrl) {
		return
	}

	await targetSelectionHistory.remember(pageUrl, toSelectionTarget(target))
}

async function hideTarget(tabId: number, target: PopupTarget): Promise<void> {
	const pageUrl = getPageUrlForTab(debuggerManager, tabId)
	if (!pageUrl) {
		return
	}

	await targetVisibilityHistory.hide(pageUrl, toSelectionTarget(target))
	if (getSelectedFrameId(tabId) !== target.frameId) {
		return
	}

	const session = bridgeSessions.get(tabId)
	session?.selectTarget(null)
	setSelectedFrame(tabId, null)
	const pageTarget = getPopupTarget(debuggerManager, tabId, null)
	if (pageTarget) {
		await rememberTargetSelection(tabId, pageTarget)
	}
}

async function showTarget(tabId: number, target: PopupTarget): Promise<void> {
	const pageUrl = getPageUrlForTab(debuggerManager, tabId)
	if (!pageUrl) {
		return
	}

	await targetVisibilityHistory.show(pageUrl, toSelectionTarget(target))
}

async function filterHiddenTargets(pageUrl: string, targets: PopupTarget[]): Promise<PopupTarget[]> {
	const hiddenTargets = await targetVisibilityHistory.getHiddenTargets(pageUrl)
	if (hiddenTargets.length === 0) {
		return []
	}

	return targets.filter((target) => hiddenTargets.some((hiddenTarget) => matchesHiddenTarget(hiddenTarget, toSelectionTarget(target))))
}

async function prepareRememberedTargetSelection(tabId: number): Promise<void> {
	const pageUrl = getPageUrlForTab(debuggerManager, tabId)
	if (!pageUrl) {
		clearPendingRememberedTarget(tabId)
		return
	}

	const remembered = await targetSelectionHistory.getByPageUrl(pageUrl)
	if (!remembered || remembered.target.type === 'page') {
		clearPendingRememberedTarget(tabId)
		return
	}

	setPendingRememberedTarget(tabId, remembered)
	await replayRememberedTargetSelection(tabId)
}

async function replayRememberedTargetSelection(tabId: number): Promise<void> {
	const attachment = attachments.get(tabId)
	const remembered = attachment?.pendingRememberedTarget
	if (!attachment || !remembered) {
		return
	}

	const target = matchRememberedIframeTarget(
		remembered,
		getPopupTargets(debuggerManager, tabId).map((candidate) => toSelectionTarget(candidate)),
	)
	if (!target?.frameId) {
		return
	}

	try {
		attachment.session.selectTarget(target.frameId)
		setSelectedFrame(tabId, target.frameId)
		clearPendingRememberedTarget(tabId)
		recordEvent('info', 'bridge', `Restored iframe ${target.frameId} on tab ${tabId}`)
	} catch (error) {
		console.warn(`[ServiceWorker] Failed to restore remembered iframe for tab ${tabId}:`, error)
	}
}

function shouldReplayRememberedTarget(tabId: number, method: string): boolean {
	return attachments.get(tabId)?.pendingRememberedTarget != null && REMEMBERED_TARGET_RETRY_EVENTS.has(method)
}

function setSelectedFrame(tabId: number, frameId: string | null): void {
	const attachment = attachments.get(tabId)
	if (attachment) {
		attachment.selectedFrameId = frameId
	}
}

function setPendingRememberedTarget(tabId: number, remembered: RememberedTargetSelection): void {
	const attachment = attachments.get(tabId)
	if (attachment) {
		attachment.pendingRememberedTarget = remembered
	}
}

function clearPendingRememberedTarget(tabId: number): void {
	const attachment = attachments.get(tabId)
	if (attachment) {
		delete attachment.pendingRememberedTarget
	}
}

recordLifecycle('worker.initialized', { elapsedMs: Date.now() - initializedAt })
console.log('[ServiceWorker] Argus CDP Bridge extension loaded')
void syncActionBadge(debuggerManager)

export { debuggerManager, bridgeSessions }
