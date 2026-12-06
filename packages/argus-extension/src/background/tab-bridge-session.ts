import type { ExtensionToTabHost, TabHostToExtension } from '../types/messages.js'
import { BridgeClient } from './bridge-client.js'
import { CdpProxy } from './cdp-proxy.js'
import type { DebuggerManager } from './debugger-manager.js'
import { BRIDGE_HOST_NAME } from './native-hosts.js'
import { createLatch, type Latch } from './latch.js'
import { checkHostProtocol } from './protocol-handshake.js'

export type TabWatcherInfo = {
	watcherId: string
	watcherHost: string
	watcherPort: number
	pid: number
}

export type TabTargetInfo = {
	targetId: string
	title: string | null
	url: string | null
	attachedAt: number
	targetReady: boolean | null
}

export type TabBridgeSessionEvents = {
	onWatcherInfo?: (info: TabWatcherInfo) => void
	onTargetInfo?: (info: TabTargetInfo) => void
	onDisconnect?: () => void
}

export type TabBridgeSessionOptions = {
	watcherId?: string
	/** `prefer` for a remembered name the host may suffix on conflict; see `InitTabWatcherMessage`. */
	watcherIdPolicy?: 'exact' | 'prefer'
}

/**
 * Owns one Native Messaging bridge + one watcher process for a single attached tab.
 * Each session stays tab-scoped so the extension can expose true one-watcher-per-tab semantics.
 */
export class TabBridgeSession {
	private readonly tabId: number
	private readonly bridgeClient: BridgeClient<TabHostToExtension, ExtensionToTabHost>
	private readonly cdpProxy: CdpProxy
	private readonly events: TabBridgeSessionEvents
	private watcherInfo: TabWatcherInfo | null = null
	private targetInfo: TabTargetInfo | null = null
	private desiredWatcherId: string | undefined
	private readonly watcherIdPolicy: TabBridgeSessionOptions['watcherIdPolicy']
	private lastMessageAt: number | null = null
	private readonly hostReady = createLatch()
	private readonly watcherInfoReceived = createLatch()
	private readonly initialized = createLatch()
	/** Opens on dispose or bridge disconnect so pending handshake waits fail fast with the real reason. */
	private readonly closed = createLatch()
	private disposed = false
	private protocolMismatch: string | null = null
	private hostDisconnect: string | null = null
	private initializationError: string | null = null

	constructor(tabId: number, debuggerManager: DebuggerManager, events: TabBridgeSessionEvents = {}, options: TabBridgeSessionOptions = {}) {
		this.tabId = tabId
		this.events = events
		this.desiredWatcherId = options.watcherId
		this.watcherIdPolicy = options.watcherIdPolicy
		this.bridgeClient = new BridgeClient(BRIDGE_HOST_NAME, { autoReconnect: false })
		this.cdpProxy = new CdpProxy(tabId, debuggerManager, this.bridgeClient)

		this.bridgeClient.onMessage((message) => {
			this.handleMessage(message)
		})
		this.bridgeClient.onDisconnect((reason) => {
			if (this.disposed) {
				return
			}
			// autoReconnect is off, so a lost bridge ends this session. Close now: a handshake still waiting
			// would otherwise time out with "did not become ready", because the per-tab queue that runs the
			// onDisconnect cleanup is held by that same handshake.
			this.hostDisconnect = `Native host for tab ${this.tabId} disconnected: ${reason ?? 'unknown reason'}`
			this.closed.signal()
			this.events.onDisconnect?.()
		})
	}

	async connectAndAttach(): Promise<void> {
		this.assertOpen()
		const connected = this.bridgeClient.connect()
		if (!connected) {
			throw new Error(`Failed to connect native host for tab ${this.tabId}`)
		}

		const sent = this.bridgeClient.send({
			type: 'init_tab_watcher',
			watcherId: this.desiredWatcherId,
			watcherIdPolicy: this.watcherIdPolicy,
		})
		if (!sent) {
			throw new Error(`Failed to initialize watcher for tab ${this.tabId}`)
		}
		await this.awaitLatch(this.hostReady, 'did not become ready')
		await this.awaitLatch(this.watcherInfoReceived, 'did not report watcher info')
		if (!this.bridgeClient.isConnected()) throw new Error(`Native host disconnected for tab ${this.tabId}`)
		await this.cdpProxy.attachTab(this.tabId)
		// The host can disappear while Chrome initializes the debugger. Never leave
		// that newly acquired attachment alive without a consumer.
		if (this.disposed || !this.bridgeClient.isConnected()) {
			await this.cdpProxy.detachTab(this.tabId)
			throw new Error(`Native host disconnected while attaching tab ${this.tabId}`)
		}
		await this.awaitLatch(this.initialized, 'did not finish watcher initialization', 8_000)
	}

	async detach(): Promise<void> {
		if (this.disposed) {
			return
		}

		try {
			await this.cdpProxy.detachTab(this.tabId)
		} finally {
			this.dispose()
		}
	}

	selectTarget(frameId: string | null): void {
		this.assertOpen()
		const sent = this.bridgeClient.send({
			type: 'target_selected',
			tabId: this.tabId,
			frameId,
		})
		if (!sent) {
			throw new Error(`Failed to select target for tab ${this.tabId}`)
		}
	}

	dispose(): void {
		if (this.disposed) {
			return
		}

		this.disposed = true
		this.closed.signal()
		this.cdpProxy.dispose()
		this.bridgeClient.disconnect()
	}

	isConnected(): boolean {
		return this.bridgeClient.isConnected()
	}

	getWatcherInfo(): TabWatcherInfo | null {
		return this.watcherInfo
	}

	getTargetInfo(): TabTargetInfo | null {
		return this.targetInfo
	}

	getLastMessageAt(): number | null {
		return this.lastMessageAt
	}

	private async awaitLatch(latch: Latch, failure: string, timeoutMs = 3_000): Promise<void> {
		this.assertOpen()
		const timeoutMessage = `Native host session for tab ${this.tabId} ${failure}`
		await Promise.race([latch.wait(timeoutMs, timeoutMessage), this.closed.wait(timeoutMs, timeoutMessage)])
		this.assertOpen()
	}

	private handleMessage(message: TabHostToExtension): void {
		this.lastMessageAt = Date.now()

		switch (message.type) {
			case 'host_info': {
				const mismatch = checkHostProtocol(message)
				if (mismatch) {
					console.error(`[TabBridgeSession] ${mismatch}`)
					this.protocolMismatch = mismatch
					this.dispose()
					this.events.onDisconnect?.()
					return
				}

				this.watcherInfo = {
					watcherId: message.watcherId,
					watcherHost: message.watcherHost,
					watcherPort: message.watcherPort,
					pid: message.pid,
				}
				this.events.onWatcherInfo?.(this.watcherInfo)
				this.watcherInfoReceived.signal()
				return
			}

			case 'host_ready':
				this.hostReady.signal()
				return

			case 'target_info':
				this.targetInfo = {
					targetId: message.targetId,
					title: message.title,
					url: message.url,
					attachedAt: message.attachedAt,
					targetReady: message.targetReady ?? null,
				}
				this.events.onTargetInfo?.(this.targetInfo)
				return

			case 'tab_initialization':
				if (message.tabId !== this.tabId) return
				this.initializationError = message.ok ? null : (message.error ?? `Watcher initialization failed for tab ${this.tabId}`)
				this.initialized.signal()
				return
		}
	}

	private assertOpen(): void {
		if (this.initializationError) {
			throw new Error(this.initializationError)
		}
		if (this.protocolMismatch) {
			throw new Error(this.protocolMismatch)
		}
		if (this.hostDisconnect) {
			throw new Error(this.hostDisconnect)
		}
		if (this.disposed) {
			throw new Error(`Native host session for tab ${this.tabId} is already closed`)
		}
	}
}
