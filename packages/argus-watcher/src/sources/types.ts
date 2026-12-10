import type { SourcemapResolver } from '../sourcemaps/sourcemapResolver.js'
/**
 * Source abstraction types for unified CDP and Extension modes.
 * Both sources implement the same interface, allowing the watcher
 * to work with either CDP WebSocket or Extension Native Messaging.
 */

import type {
	AuthStateCookie,
	ExtensionDiagnosticsResponse,
	ExtensionTabActionResponse,
	ExtensionIframeMatch,
	ExtensionTabMuteResponse,
	ExtensionTabOpenResponse,
	LogEvent,
} from '@vforsh/argus-core'
import type { CdpSessionHandle } from '../cdp/connection.js'
import type { CdpHealthProbe } from '../cdp/health.js'
import type { OpenFrameHost } from '../cdp/visualCapture.js'
import type { NetFilterContext } from '../net/filtering.js'

export type ExtensionTabListFilter = {
	url?: string
	title?: string
}

/**
 * Represents a CDP target (either from Chrome /json or extension tabs).
 */
export type CdpSourceTarget = {
	/** Target/tab ID (string for CDP, number for extension). */
	id: string
	/** Page title. */
	title: string
	/** Page URL. */
	url: string
	/** Target type (e.g., 'page', 'iframe'). */
	type?: string
	/** Parent target ID for nested targets. */
	parentId?: string | null
	/** Favicon URL (extension mode only). */
	faviconUrl?: string
	/** Whether the target is currently attached. */
	attached?: boolean
	/** Whether the selected extension target is executable; false while its iframe is missing or booting. */
	targetReady?: boolean
}

/** Browser-cookie query used by auth-state export to capture same-site auth outside the active page host. */
export type CdpSourceCookieQuery = {
	/** Best-effort site-domain filter (for example `stark.games`). Null means "no domain filter". */
	domain?: string | null
	/** Current page URL for source-specific cookie-store selection. */
	url?: string | null
}

/**
 * CDP attachment status.
 */
export type CdpSourceStatus = {
	attached: boolean
	/** Whether the currently selected target is ready for frame-scoped commands. */
	targetReady?: boolean | null
	target: {
		/** Chrome target id (CDP) or `tab:<tabId>`-style id (extension) of the selected target. */
		id: string | null
		title: string | null
		url: string | null
		type: string | null
		parentId: string | null
	} | null
	/** Best-effort reason for detachment. Null when attached. */
	reason?: string | null
}

/**
 * Events emitted by a CDP source.
 */
export type CdpSourceEvents = {
	/** Called when a log event is captured. */
	onLog: (event: Omit<LogEvent, 'id'>, enrich?: import('../cdp/watcherEvents.js').LogEnrichment) => void
	/** Called when CDP status changes (attached/detached). */
	onStatus: (status: CdpSourceStatus) => void
	/** Called when a session is attached to a target. */
	onAttach?: (session: CdpSessionHandle, target: CdpSourceTarget) => Promise<void> | void
	/** Called when a session is detached from a target. */
	onDetach?: (reason: string) => void
	/** Called on page navigation (for file log rotation). */
	onPageNavigation?: (info: { url: string; title: string | null }) => void
	/** Called when the page DOM is ready after navigation. */
	onPageLoad?: () => void
	/** Called when page intl info is available. */
	onPageIntl?: (info: { timezone: string | null; locale: string | null }) => void
	/** Called when the attached source switches between page/frame targets without detaching. */
	onTargetChanged?: (session: CdpSessionHandle, target: CdpSourceTarget) => void
}

/**
 * Handle for a running CDP source.
 */
export type CdpSourceHandle = {
	/** The CDP session handle for sending commands and subscribing to events. */
	session: CdpSessionHandle
	/** The raw top-level page session handle, for page-scoped operations like indicators. */
	pageSession?: CdpSessionHandle
	/** Sync watcher metadata after the HTTP server has its final host/port (extension mode only). */
	syncWatcherInfo?: (info: { watcherId: string; watcherHost: string; watcherPort: number; watcherPid: number }) => void
	/** Read browser-level cookies for the attached session's site, when the source can do better than page-scoped CDP. */
	readBrowserCookies?: (query: CdpSourceCookieQuery) => Promise<AuthStateCookie[]>
	/** Best-effort target metadata used to resolve network filter scope in HTTP routes. */
	getNetFilterContext?: () => NetFilterContext | null
	/**
	 * Transport-specific layers of the stalled-command diagnosis.
	 *
	 * The session-level layers (attached? renderer answering?) are the same for every source and are
	 * composed by the runtime; a source only contributes what it alone can answer — whether its
	 * browser endpoint still responds, and how to get back onto a replaced target. Omit it and the
	 * diagnosis simply skips those layers.
	 */
	healthChecks?: Pick<CdpHealthProbe, 'checkTransport' | 'onTargetGone'>
	/** Open the top-level page hosting an out-of-process iframe target, for visual capture (CDP mode only). */
	openFrameHost?: OpenFrameHost
	/**
	 * Pause new child (iframe) targets until per-target setup ran (extension mode only).
	 *
	 * While enabled, every child target the extension auto-attaches starts paused; the source runs
	 * the `onWaiting` handlers (after the frame table already lists the child's frames), then resumes
	 * it. The extension resumes a child on its own if that takes too long.
	 */
	childTargetHold?: CdpChildTargetHold
	/** Resolve the child CDP session that owns a given frame (extension mode only). */
	getFrameSessionId?: (frameId: string) => string | null
	/** List distinct child CDP session ids currently attached to the tab (extension mode only). */
	listChildSessionIds?: () => string[]
	/** Stop the source and clean up resources. */
	stop: () => Promise<void>
	/** List available targets (extension mode only). */
	listTargets?: () => Promise<CdpSourceTarget[]>
	/** List browser tabs visible to the extension transport (extension mode only). */
	listTabs?: (filter?: ExtensionTabListFilter) => Promise<
		Array<{
			tabId: number
			url: string
			title: string
			faviconUrl?: string
			attached: boolean
			watcherId?: string
		}>
	>
	/** Attach to a specific target by ID (extension mode only). */
	attachTarget?: (targetId: string, options?: { watcherId?: string; iframeMatch?: ExtensionIframeMatch }) => Promise<ExtensionTabActionResponse>
	/** Detach from a specific target by ID (extension mode only). */
	detachTarget?: (targetId: string) => Promise<ExtensionTabActionResponse>
	/** Open a URL in a new browser tab (extension-control only). */
	openTab?: (url: string) => Promise<ExtensionTabOpenResponse>
	/** Set one browser tab's persistent mute state (extension-control only). */
	setTabMuted?: (tabId: number, muted: boolean) => Promise<ExtensionTabMuteResponse>
	/** Read live extension/control diagnostics (extension-control only). */
	getExtensionDiagnostics?: (correlationId?: string) => Promise<ExtensionDiagnosticsResponse>
}

/** See {@link CdpSourceHandle.childTargetHold}. */
export type CdpChildTargetHold = {
	/** Enable or disable holding new child targets for a named owner; stays on while any owner wants it. */
	setEnabled: (owner: string, enabled: boolean) => void
	/** Run before a held child resumes; receives the child's CDP session id. */
	onWaiting: (handler: (sessionId: string) => Promise<void>) => () => void
}

/**
 * Options common to all CDP sources.
 */
export type CdpSourceBaseOptions = {
	/** Event handlers for the source. */
	events: CdpSourceEvents
	/** Watcher id for source-specific metadata/events. */
	watcherId?: string
	/** Watcher HTTP host for source-specific metadata/events. */
	watcherHost?: string
	/** Watcher HTTP port for source-specific metadata/events. */
	watcherPort?: number
	/** Optional ignore list filtering for log/exception locations. */
	ignoreMatcher?: ((url: string) => boolean) | null
	/** Strip these literal prefixes from event.file for display/logging. */
	stripUrlPrefixes?: string[]
	/** Watcher-scoped sourcemap cache used to report original locations on log/exception events. */
	sourcemaps: SourcemapResolver
}
