import type { NetworkThrottleState } from '@vforsh/argus-core'
import type { CdpSessionHandle } from './connection.js'

/** CDP throughput is bytes per second; the protocol speaks kilobits per second. */
const BYTES_PER_SECOND_PER_KBPS = 125

/** CDP's "no cap" throughput. */
const UNLIMITED_THROUGHPUT = -1

/** Target types auto-attached for network conditions in direct CDP mode. */
const NETWORK_CHILD_TARGET_FILTER = [
	{ type: 'iframe', exclude: false },
	{ type: 'worker', exclude: false },
	{ type: 'service_worker', exclude: false },
	{ type: 'shared_worker', exclude: false },
]

/** Child target types where Chrome rejects `Network.emulateNetworkConditions` with `Not supported`. */
const TARGET_TYPES_WITHOUT_EMULATE_CONDITIONS = new Set(['worker', 'shared_worker'])

export type NetworkTargetOptions = {
	/** Child CDP session id when applying to an auto-attached iframe or worker. */
	sessionId?: string
	/** CDP target type (`iframe`, `worker`, `service_worker`, `shared_worker`). */
	targetType?: string
}

/** Apply CPU throttle rate to a CDP session. */
export const applyThrottle = async (session: CdpSessionHandle, rate: number): Promise<void> => {
	await session.sendAndWait('Emulation.setCPUThrottlingRate', { rate })
}

/** Clear CPU throttle (reset to rate 1). */
export const clearThrottle = async (session: CdpSessionHandle): Promise<void> => {
	await session.sendAndWait('Emulation.setCPUThrottlingRate', { rate: 1 })
}

/**
 * Apply network conditions, HTTP cache disable, and service-worker bypass to a CDP session.
 *
 * Chrome only throttles (and disables cache on) a session whose Network domain is enabled: without it
 * the call succeeds, the document request slows down, and subresources / `fetch` ignore the setting.
 * So this enables the domain itself instead of relying on network capture, which is off unless the
 * watcher was started with it. The bare `Network.enable` matches the one capture sends
 * (`networkCapture.ts`), so neither resets the other's buffer sizes.
 */
export const applyNetworkThrottle = async (
	session: CdpSessionHandle,
	state: NetworkThrottleState,
	options?: NetworkTargetOptions,
): Promise<void> => {
	const sendOptions = options?.sessionId ? { sessionId: options.sessionId } : undefined
	await session.sendAndWait('Network.enable', undefined, sendOptions)
	if (supportsEmulateConditions(options?.targetType)) {
		await session.sendAndWait(
			'Network.emulateNetworkConditions',
			{
				offline: state.offline,
				latency: state.latencyMs,
				downloadThroughput: toThroughput(state.downloadKbps),
				uploadThroughput: toThroughput(state.uploadKbps),
			},
			sendOptions,
		)
	}
	await session.sendAndWait('Network.setCacheDisabled', { cacheDisabled: Boolean(state.cacheDisabled) }, sendOptions)
	await session.sendAndWait('Network.setBypassServiceWorker', { bypass: Boolean(state.bypassServiceWorker) }, sendOptions)
}

/** Restore normal network conditions, caching, and service-worker handling. The Network domain stays enabled: capture may be using it. */
export const clearNetworkThrottle = async (session: CdpSessionHandle, options?: NetworkTargetOptions): Promise<void> => {
	const sendOptions = options?.sessionId ? { sessionId: options.sessionId } : undefined
	if (supportsEmulateConditions(options?.targetType)) {
		await session.sendAndWait(
			'Network.emulateNetworkConditions',
			{
				offline: false,
				latency: 0,
				downloadThroughput: UNLIMITED_THROUGHPUT,
				uploadThroughput: UNLIMITED_THROUGHPUT,
			},
			sendOptions,
		)
	}
	await session.sendAndWait('Network.setCacheDisabled', { cacheDisabled: false }, sendOptions)
	await session.sendAndWait('Network.setBypassServiceWorker', { bypass: false }, sendOptions)
}

/** Enable or disable flattened auto-attach for child iframe and worker targets on a direct CDP session. */
export const setNetworkChildAutoAttach = async (session: CdpSessionHandle, enabled: boolean, sessionId?: string): Promise<void> => {
	const params = enabled
		? { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: NETWORK_CHILD_TARGET_FILTER }
		: { autoAttach: false, waitForDebuggerOnStart: false }
	await session.sendAndWait('Target.setAutoAttach', params, sessionId ? { sessionId } : undefined)
}

const supportsEmulateConditions = (targetType: string | undefined): boolean => !targetType || !TARGET_TYPES_WITHOUT_EMULATE_CONDITIONS.has(targetType)

const toThroughput = (kbps: number | undefined): number => (kbps == null ? UNLIMITED_THROUGHPUT : kbps * BYTES_PER_SECOND_PER_KBPS)
