import type { NetworkThrottleClearResponse, NetworkThrottleSetResponse, NetworkThrottleState, ThrottleStatusResponse } from '@vforsh/argus-core'
import type { CdpSessionHandle } from '../cdp/connection.js'
import { applyNetworkThrottle, clearNetworkThrottle, setNetworkChildAutoAttach } from '../cdp/throttle.js'
import type { CdpChildTargetHold } from '../sources/types.js'
import { createStickyController } from '../stickyController.js'

const HOLD_OWNER = 'network-throttle'
const MAX_NESTED_CHILD_ROUNDS = 4

type CdpChildSession = {
	type: string
	appliedVersion: number
}

/** Session and child-target hooks for applying network conditions to the page and its child targets. */
export type NetworkThrottleBinding = {
	pageSession: CdpSessionHandle
	/** Extension mode: hold new child targets while conditions are active so they are armed before booting. */
	childTargetHold?: CdpChildTargetHold
	/** Extension mode: currently known child session ids. When omitted, direct CDP auto-attach is used instead. */
	listChildSessionIds?: () => string[]
}

export type NetworkThrottleController = {
	/** Subscribe to child target events on the page session (or extension hold). Call once at startup. */
	bind: (binding: NetworkThrottleBinding) => void
	getStatus: (ctx: { attached: boolean }) => NonNullable<ThrottleStatusResponse['network']>
	setDesired: (state: NetworkThrottleState, session: CdpSessionHandle | null) => Promise<NetworkThrottleSetResponse>
	clearDesired: (session: CdpSessionHandle | null) => Promise<NetworkThrottleClearResponse>
	onAttach: (session: CdpSessionHandle) => Promise<void>
	onDetach: () => void
}

/**
 * Desired network conditions (throttling, HTTP cache disable, service-worker bypass), re-applied on
 * every attach until cleared.
 *
 * Chrome drops these settings with the CDP session that set them, which is why the watcher has to
 * own them: a one-shot script loses them as soon as it disconnects. Within a session they survive
 * reloads and cross-site navigations on their own.
 *
 * Always driven with the page session, and propagated to child iframe/worker sessions so
 * out-of-process iframes and workers honor cache-disable, SW bypass, and (where supported) throttling.
 */
export const createNetworkThrottleController = (): NetworkThrottleController => {
	let binding: NetworkThrottleBinding | null = null
	let bound = false
	let desiredVersion = 0
	const cdpChildSessions = new Map<string, CdpChildSession>()
	const inFlightChildArms = new Map<string, Promise<void>>()

	const usesExtensionChildren = (): boolean => Boolean(binding?.listChildSessionIds)

	const drainInFlightChildArms = async (): Promise<void> => {
		if (inFlightChildArms.size > 0) {
			await Promise.allSettled([...inFlightChildArms.values()])
		}
	}

	const applyAll = async (session: CdpSessionHandle, state: NetworkThrottleState): Promise<void> => {
		const version = ++desiredVersion
		await applyNetworkThrottle(session, state)

		if (usesExtensionChildren()) {
			const childIds = binding?.listChildSessionIds?.() ?? []
			await Promise.allSettled(childIds.map((sessionId) => applyToChildBestEffort(session, state, sessionId)))
			return
		}

		// Direct CDP mode: only enable auto-attach when bound so Target.attachedToTarget has a listener to resume paused children.
		if (!binding) {
			return
		}

		await setNetworkChildAutoAttach(session, true).catch(() => {})
		for (let round = 0; round < MAX_NESTED_CHILD_ROUNDS; round++) {
			await drainInFlightChildArms()
			const pending = [...cdpChildSessions.entries()].filter(([, entry]) => entry.appliedVersion !== version)
			if (pending.length === 0) {
				break
			}
			await Promise.allSettled(pending.map(([sessionId, entry]) => applyToCdpChild(session, sessionId, entry, state, version)))
		}
	}

	const clearAll = async (session: CdpSessionHandle): Promise<void> => {
		desiredVersion += 1
		await clearNetworkThrottle(session)

		if (usesExtensionChildren()) {
			const childIds = binding?.listChildSessionIds?.() ?? []
			await Promise.allSettled(childIds.map((sessionId) => clearChildBestEffort(session, sessionId)))
			return
		}

		if (!binding) {
			return
		}

		await drainInFlightChildArms()
		await Promise.allSettled(
			[...cdpChildSessions.entries()].map(async ([sessionId, entry]) => {
				await clearChildBestEffort(session, sessionId, entry.type)
				entry.appliedVersion = 0
				if (entry.type === 'iframe') {
					await setNetworkChildAutoAttach(session, false, sessionId).catch(() => {})
				}
			}),
		)
		await setNetworkChildAutoAttach(session, false).catch(() => {})
	}

	const sticky = createStickyController<NetworkThrottleState>({
		label: 'Network throttle',
		apply: applyAll,
		clear: clearAll,
	})

	/**
	 * Arm a direct-CDP child target as soon as it attaches. Always resumes a paused child in `finally`
	 * so an error or concurrent clear can never leave an iframe or worker frozen.
	 */
	const armCdpChild = async (
		session: CdpSessionHandle,
		sessionId: string,
		entry: CdpChildSession,
		waitingForDebugger: boolean,
	): Promise<void> => {
		try {
			const state = sticky.getState().state
			if (!state) {
				return
			}
			await applyToCdpChild(session, sessionId, entry, state, desiredVersion)
		} finally {
			if (waitingForDebugger) {
				await session.sendAndWait('Runtime.runIfWaitingForDebugger', undefined, { sessionId }).catch(() => {})
			}
		}
	}

	const applyToCdpChild = async (
		session: CdpSessionHandle,
		sessionId: string,
		entry: CdpChildSession,
		state: NetworkThrottleState,
		version: number,
	): Promise<void> => {
		if (entry.type === 'iframe') {
			await setNetworkChildAutoAttach(session, true, sessionId).catch(() => {})
		}
		await applyToChildBestEffort(session, state, sessionId, entry.type)
		entry.appliedVersion = version
	}

	const applyToChildBestEffort = async (
		session: CdpSessionHandle,
		state: NetworkThrottleState,
		sessionId: string,
		targetType?: string,
	): Promise<void> => {
		try {
			await applyNetworkThrottle(session, state, { sessionId, targetType })
		} catch {
			// Child targets are transient (closed mid-navigation, unsupported worker commands); do not poison page state.
		}
	}

	const clearChildBestEffort = async (session: CdpSessionHandle, sessionId: string, targetType?: string): Promise<void> => {
		try {
			await clearNetworkThrottle(session, { sessionId, targetType })
		} catch {
			// Child already detached or gone; nothing left to clear.
		}
	}

	/**
	 * Applying takes multiple CDP round trips, so an overlapping clear could land between them and be
	 * undone by the next call: Chrome throttled, status reporting `none`. Mutations run one at a time.
	 */
	let tail: Promise<unknown> = Promise.resolve()
	const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
		const result = tail.then(operation)
		tail = result.catch(() => undefined)
		return result
	}

	return {
		bind: (nextBinding) => {
			binding = nextBinding
			if (bound) {
				return
			}
			bound = true

			if (nextBinding.childTargetHold) {
				nextBinding.childTargetHold.onWaiting(async (sessionId) => {
					const state = sticky.getState().state
					if (!state) {
						return
					}
					await applyToChildBestEffort(nextBinding.pageSession, state, sessionId)
				})
				if (sticky.getState().state !== null) {
					nextBinding.childTargetHold.setEnabled(HOLD_OWNER, true)
				}
				return
			}

			nextBinding.pageSession.onEvent('Target.attachedToTarget', (params) => {
				const sessionId = params.sessionId
				if (!sessionId) {
					return
				}
				const entry: CdpChildSession = { type: params.targetInfo?.type ?? 'unknown', appliedVersion: 0 }
				cdpChildSessions.set(sessionId, entry)
				const arm = armCdpChild(nextBinding.pageSession, sessionId, entry, params.waitingForDebugger === true)
				inFlightChildArms.set(sessionId, arm)
				void arm.finally(() => {
					if (inFlightChildArms.get(sessionId) === arm) {
						inFlightChildArms.delete(sessionId)
					}
				})
			})

			nextBinding.pageSession.onEvent('Target.detachedFromTarget', (params) => {
				if (params.sessionId) {
					cdpChildSessions.delete(params.sessionId)
				}
			})
		},
		getStatus: (ctx) => {
			const { applied, state, lastError } = sticky.getState()
			// The sticky flag is only refreshed by the next set or attach, so it outlives the session it describes.
			return { applied: applied && ctx.attached, state, lastError }
		},
		setDesired: (desired, session) =>
			serialize(async () => {
				binding?.childTargetHold?.setEnabled(HOLD_OWNER, true)
				const { attached, applied, state, lastError } = await sticky.setDesired(desired, session)
				return { ok: true, attached, applied, state, ...(lastError ? { error: lastError } : {}) }
			}),
		clearDesired: (session) =>
			serialize(async () => {
				binding?.childTargetHold?.setEnabled(HOLD_OWNER, false)
				const { attached, applied, lastError } = await sticky.clearDesired(session)
				return { ok: true, attached, applied, state: null, ...(lastError ? { error: lastError } : {}) }
			}),
		onAttach: (session) =>
			serialize(async () => {
				cdpChildSessions.clear()
				inFlightChildArms.clear()
				await sticky.onAttach(session)
			}),
		onDetach: () => {
			cdpChildSessions.clear()
			inFlightChildArms.clear()
		},
	}
}
