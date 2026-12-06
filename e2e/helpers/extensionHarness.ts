/**
 * Live-extension e2e harness: real Chromium, the unpacked Argus extension, real native
 * messaging hosts — everything isolated inside one temp directory.
 *
 * Isolation model, each point verified empirically on macOS — none of it is guesswork,
 * and every one of these cost a debugging round when it was missing:
 * - Chromium resolves user-level native messaging manifests under the active
 *   `--user-data-dir`, so manifests written to `<profile>/NativeMessagingHosts` are picked
 *   up while the real Chrome profile stays untouched.
 * - Chrome spawns hosts without a shell profile, so `ARGUS_HOME`/`ARGUS_REGISTRY_PATH`
 *   are baked into the wrapper scripts; every watcher the run creates lands in the temp
 *   registry, and the `cli()` helper talks to that same registry.
 * - Branded Google Chrome 137+ ignores `--load-extension`; the harness requires a
 *   Chrome for Testing / Chromium binary (ARGUS_E2E_CHROME_BIN, or auto-discovered from
 *   the Playwright browser cache) and skips the suite when none is available.
 * - `--use-mock-keychain` is mandatory on macOS: without it Chrome for Testing blocks on
 *   a Keychain prompt before the profile is even created.
 * - `--disable-renderer-backgrounding` / `--disable-backgrounding-occluded-windows` (Playwright
 *   passes both by default): without them a hidden tab's renderer answers Runtime/Page commands
 *   in 0.2–3s instead of ~1ms, so attaching a background tab could overrun the extension's 8s
 *   watcher-initialization wait. Hidden tabs still report `visibilityState: 'hidden'`.
 */
import { test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { delay, type RegistryV1 } from '@vforsh/argus-core'
import { ARGUS_EXTENSION_ID, installNativeHostsTo } from '@vforsh/argus/internal'
import { startPlaygroundServers } from '../../playground/harness.ts'
import { parseJson } from './cli.js'
import { BIN_PATH, REPO_ROOT } from './paths.js'
import { getFreePort } from './ports.js'
import { runCommandWithExit, type CommandResultWithExit } from './process.js'

const EXTENSION_DIR = path.join(REPO_ROOT, 'packages', 'argus-extension')

const STARTUP_TIMEOUT_MS = 60_000

export type ExtensionHarness = {
	controlWatcherId: string
	registryPath: string
	/** Existing CDP endpoint of this isolated browser, for explicit recovery tests. */
	cdpAddress: string
	/** URL the harness Chrome opened (playground index on the main server). */
	pageUrl: string
	/** Origin of the cross-origin iframe server. */
	crossOriginUrl: string
	/** `127.0.0.1:<port>` of the main server — the substring `ext use --url` matches on. */
	pageUrlSubstring: string
	/** Run the repo CLI against the harness's isolated registry. */
	cli: (...args: string[]) => Promise<CommandResultWithExit>
	/** Run the CLI and parse stdout as JSON, failing loudly with the full output when it isn't. */
	cliJson: <T>(...args: string[]) => Promise<T>
	/** Evaluate a diagnostic expression in the isolated extension service worker. */
	evaluateInExtension: <T>(expression: string) => Promise<T>
	/**
	 * Quit Chrome and launch it again on the same profile (same extension storage), waiting for
	 * the new control watcher. Updates `controlWatcherId`.
	 */
	restart: () => Promise<void>
	close: () => Promise<void>
}

/**
 * Locate a Chromium/Chrome for Testing binary that still honors `--load-extension`.
 * Returns null when none is found; suites gate themselves on this instead of failing.
 */
export const resolveTestChromeBin = (): string | null => {
	const explicit = process.env.ARGUS_E2E_CHROME_BIN?.trim()
	if (explicit) {
		return fs.existsSync(explicit) ? explicit : null
	}

	const cacheRoot =
		process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/ms-playwright') : path.join(os.homedir(), '.cache/ms-playwright')
	if (!fs.existsSync(cacheRoot)) {
		return null
	}

	const chromiumDirs = fs
		.readdirSync(cacheRoot)
		.filter((name) => /^chromium-\d+$/.test(name))
		.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))

	const relativeCandidates = [
		'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
		'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
		'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
		'chrome-linux/chrome',
	]
	for (const dir of chromiumDirs) {
		for (const candidate of relativeCandidates) {
			const bin = path.join(cacheRoot, dir, candidate)
			if (fs.existsSync(bin)) {
				return bin
			}
		}
	}
	return null
}

/**
 * `test` when a usable Chromium exists, else `test.skip` plus a warning naming `suite`, so a green
 * run without a browser is visibly not a pass.
 */
export const liveExtensionTest = (suite: string): typeof test => {
	if (resolveTestChromeBin()) return test
	console.warn(`[${suite}] No Chromium/Chrome for Testing binary found; skipping. Set ARGUS_E2E_CHROME_BIN to enable.`)
	return test.skip
}

/**
 * Launch one isolated browser. Pass a shared `registryPath` to run several browsers against one
 * registry; they may be started concurrently. Each harness discovers its own control watcher by the
 * tab it opened, since concurrent controls register as `extension-control`/`-2` in either order.
 */
export const startExtensionHarness = async (options: { registryPath?: string } = {}): Promise<ExtensionHarness> => {
	const chromeBin = resolveTestChromeBin()
	if (!chromeBin) {
		throw new Error('No Chromium/Chrome for Testing binary found. Set ARGUS_E2E_CHROME_BIN or install Playwright browsers.')
	}
	assertBuildArtifacts()

	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-ext-e2e-'))
	const argusHome = options.registryPath ? path.dirname(options.registryPath) : path.join(tempRoot, 'argus-home')
	const registryPath = options.registryPath ?? path.join(argusHome, 'registry.json')
	const userDataDir = path.join(tempRoot, 'profile')
	fs.mkdirSync(argusHome, { recursive: true })
	fs.mkdirSync(userDataDir, { recursive: true })

	const isolationEnv = { ARGUS_HOME: argusHome, ARGUS_REGISTRY_PATH: registryPath }
	installNativeHostsTo(path.join(userDataDir, 'NativeMessagingHosts'), ARGUS_EXTENSION_ID, BIN_PATH, {
		env: isolationEnv,
		nodePath: resolveNodeBin(),
	})

	const mainPort = await getFreePort()
	const crossOriginPort = await getFreePort()
	const webSocketPort = await getFreePort()
	const servers = startPlaygroundServers({ port: mainPort, crossOriginPort, webSocketPort })

	const debuggingPort = await getFreePort()
	let chrome = spawnChrome(chromeBin, userDataDir, servers.mainUrl, debuggingPort)

	const cli = (...args: string[]): Promise<CommandResultWithExit> =>
		runCommandWithExit(resolveNodeBin(), [BIN_PATH, ...args], { env: { ...process.env, ...isolationEnv } })

	const cliJson = async <T>(...args: string[]): Promise<T> => {
		const result = await cli(...args)
		return parseJson<T>(result.stdout, `argus ${args.join(' ')} (exit ${result.code}, stderr: ${result.stderr})`)
	}

	const stopChrome = async (): Promise<void> => {
		chrome.kill('SIGKILL')
		await waitForExit(chrome, 3_000)
		// Native hosts exit when Chrome closes their stdio; give them a beat before touching state.
		await delay(500)
	}

	const close = async (): Promise<void> => {
		await stopChrome()
		await servers.close()
		fs.rmSync(tempRoot, { recursive: true, force: true })
	}

	const pageUrlSubstring = `127.0.0.1:${mainPort}`
	let controlWatcherId: string
	try {
		controlWatcherId = await waitForControlWatcher(registryPath, chrome, pageUrlSubstring)
	} catch (error) {
		await close()
		throw error
	}

	const harness: ExtensionHarness = {
		controlWatcherId,
		registryPath,
		cdpAddress: `127.0.0.1:${debuggingPort}`,
		pageUrl: servers.mainUrl,
		crossOriginUrl: servers.crossOriginUrl,
		pageUrlSubstring,
		cli,
		cliJson,
		evaluateInExtension: <T>(expression: string) => evaluateInExtension<T>(debuggingPort, expression),
		restart: async () => {
			await stopChrome()
			chrome = spawnChrome(chromeBin, userDataDir, servers.mainUrl, debuggingPort)
			harness.controlWatcherId = await waitForControlWatcher(registryPath, chrome, pageUrlSubstring)
		},
		close,
	}
	return harness
}

/** Run one CDP evaluation without creating a debugger session on the test page. */
async function evaluateInExtension<T>(debuggingPort: number, expression: string): Promise<T> {
	const targets = (await fetch(`http://127.0.0.1:${debuggingPort}/json/list`).then((response) => response.json())) as Array<{
		url: string
		type: string
		webSocketDebuggerUrl: string
	}>
	const worker = targets.find((target) => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${ARGUS_EXTENSION_ID}/`))
	if (!worker) throw new Error('Argus extension worker not found')
	return new Promise<T>((resolve, reject) => {
		const socket = new WebSocket(worker.webSocketDebuggerUrl)
		const finish = (error?: Error, value?: T) => {
			clearTimeout(timer)
			socket.close()
			if (error) reject(error)
			else resolve(value as T)
		}
		const timer = setTimeout(() => finish(new Error('Extension evaluation timed out')), 10_000)
		socket.onopen = () =>
			socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
		socket.onerror = () => finish(new Error('Extension debugger connection failed'))
		socket.onmessage = (event) => {
			const message = JSON.parse(String(event.data))
			if (message.id !== 1) return
			const error = message.error ?? message.result?.exceptionDetails
			finish(error ? new Error(JSON.stringify(error)) : undefined, message.result?.result?.value)
		}
	})
}

const assertBuildArtifacts = (): void => {
	const required = [
		{ file: BIN_PATH, fix: 'npm run build:packages' },
		{ file: path.join(EXTENSION_DIR, 'dist', 'background', 'service-worker.js'), fix: 'bun run --cwd packages/argus-extension build' },
		{ file: path.join(EXTENSION_DIR, 'manifest.json'), fix: 'checkout is broken: extension manifest is missing' },
	]
	for (const { file, fix } of required) {
		if (!fs.existsSync(file)) {
			throw new Error(`Missing build artifact ${file}. Run: ${fix}`)
		}
	}
}

/** The harness runs under bun, but native hosts and the CLI should run under node like production. */
const resolveNodeBin = (): string => {
	const fromEnv = process.env.ARGUS_E2E_NODE_BIN?.trim()
	if (fromEnv) {
		return fromEnv
	}
	const which = execSync('which node', { encoding: 'utf8' }).trim()
	if (!which) {
		throw new Error('node not found in PATH; the extension harness needs it to run native hosts')
	}
	return which
}

const spawnChrome = (chromeBin: string, userDataDir: string, startupUrl: string, debuggingPort: number): ChildProcess => {
	const headed = process.env.ARGUS_E2E_HEADED === '1'
	const args = [
		`--user-data-dir=${userDataDir}`,
		`--remote-debugging-port=${debuggingPort}`,
		`--load-extension=${EXTENSION_DIR}`,
		`--disable-extensions-except=${EXTENSION_DIR}`,
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-background-timer-throttling',
		'--disable-renderer-backgrounding',
		'--disable-backgrounding-occluded-windows',
		'--use-mock-keychain',
		'--password-store=basic',
		...(headed ? [] : ['--headless=new']),
		startupUrl,
	]
	return spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
}

/**
 * The control host registers its watcher after its HTTP server is listening, so a registry
 * entry doubles as a readiness signal for the whole chain: extension loaded, service worker
 * ran, native host spawned, watcher HTTP up. The control whose tabs include this browser's
 * startup page is this browser's.
 */
const waitForControlWatcher = (registryPath: string, chrome: ChildProcess, pageUrlSubstring: string): Promise<string> => {
	const deadline = Date.now() + STARTUP_TIMEOUT_MS
	let chromeError: Error | null = null
	let stderrTail = ''
	chrome.stderr?.on('data', (chunk: Buffer) => {
		stderrTail = (stderrTail + String(chunk)).slice(-2000)
	})
	chrome.once('exit', (code) => {
		chromeError = new Error(`Chrome exited during startup (code ${code}).\nstderr tail:\n${stderrTail}`)
	})

	return (async () => {
		while (Date.now() < deadline) {
			if (chromeError) {
				throw chromeError
			}
			const own = await findControlOwningPage(registryPath, pageUrlSubstring)
			if (own) {
				return own
			}
			await delay(250)
		}
		throw new Error(`No control watcher for ${pageUrlSubstring} registered within ${STARTUP_TIMEOUT_MS}ms.\nChrome stderr tail:\n${stderrTail}`)
	})()
}

const findControlOwningPage = async (registryPath: string, pageUrlSubstring: string): Promise<string | null> => {
	let registry: RegistryV1
	try {
		registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as RegistryV1
	} catch {
		// Registry missing or mid-write; retry.
		return null
	}
	const controls = Object.values(registry.watchers).filter((watcher) => watcher.extensionRole === 'control')
	for (const control of controls) {
		try {
			const response = (await fetch(`http://${control.host}:${control.port}/tabs`, { signal: AbortSignal.timeout(1_000) }).then((res) =>
				res.json(),
			)) as { ok: boolean; tabs?: Array<{ url: string }> }
			if (response.tabs?.some((tab) => tab.url.includes(pageUrlSubstring))) {
				return control.id
			}
		} catch {
			// Control bridge not ready yet; retry.
		}
	}
	return null
}

const waitForExit = (proc: ChildProcess, timeoutMs: number): Promise<void> =>
	new Promise((resolve) => {
		if (proc.exitCode != null) {
			resolve()
			return
		}
		const timer = setTimeout(resolve, timeoutMs)
		proc.once('exit', () => {
			clearTimeout(timer)
			resolve()
		})
	})
