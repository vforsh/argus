/** Real worker reloads and native-host crashes: the extension recovers and the incident bundle keeps the evidence. */
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { delay } from '@vforsh/argus-core'
import { enableExtensionDeveloperMode } from '../helpers/extensionDeveloperMode.js'
import { waitFor } from '../helpers/poll.js'
import { liveExtensionTest, resolveTestChromeBin, startExtensionHarness, type ExtensionHarness } from '../helpers/extensionHarness.js'
import { makeTempDir, removeDir } from '../helpers/tempDir.js'
import { TIMEOUTS } from '../helpers/timeouts.js'

setDefaultTimeout(TIMEOUTS.extension)

const liveTest = liveExtensionTest('extension-lifecycle')

let harness: ExtensionHarness
let root: string
beforeAll(async () => {
	if (!resolveTestChromeBin()) return
	root = await makeTempDir('argus-live-incidents')
	harness = await startExtensionHarness()
	await enableExtensionDeveloperMode(harness.cdpAddress)
})
afterAll(async () => {
	await harness?.close()
	await removeDir(root)
})

type Doctor = { diagnostics: { control: { connected: boolean; pid: number }; journal: Array<{ session: string; operation: string }> } | null }

// ARGUS_E2E_SLOW=1 keeps a 40s window with no CLI requests or worker DevTools session before each check.
// Native ports may keep the worker alive; that verifies idle recovery, not forced suspension or a claim
// about Chrome's termination policy. By default the test polls instead: `ext doctor` only reads
// diagnostics, so it cannot cause the reconnect it waits for.
const IDLE_MS = process.env.ARGUS_E2E_SLOW === '1' ? 40_000 : 0

const waitForDoctor = async (done: (doctor: Doctor) => boolean): Promise<Doctor> => {
	if (IDLE_MS > 0) await delay(IDLE_MS)
	return waitFor(() => harness.cliJson<Doctor>('ext', 'doctor', '--json'), done, { timeoutMs: 60_000, intervalMs: 1_000, ignoreErrors: true })
}

const bootSessions = (doctor: Doctor) =>
	new Set(doctor.diagnostics?.journal.filter((event) => event.operation === 'worker.boot').map((event) => event.session)).size

liveTest(
	'real reload and native-host crash recover and preserve evidence (request-free idles with ARGUS_E2E_SLOW=1)',
	async () => {
		const before = await harness.cliJson<Doctor>('ext', 'doctor', '--json')
		expect(before.diagnostics?.control.connected).toBe(true)
		// Wait for the preceding boot to reach storage before issuing a supported runtime reload.
		await delay(500)
		await harness.evaluateInExtension('setTimeout(() => chrome.runtime.reload(), 100); true')
		const reloaded = await waitForDoctor((doctor) => doctor.diagnostics?.control.connected === true && bootSessions(doctor) >= 2)
		expect(reloaded.diagnostics?.control.connected).toBe(true)
		expect(bootSessions(reloaded)).toBeGreaterThanOrEqual(2)
		const pid = reloaded.diagnostics!.control.pid
		process.kill(pid, 'SIGKILL') // Real isolated native host crash. No simulation of messaging here.
		const recovered = await waitForDoctor((doctor) => doctor.diagnostics?.control.connected === true && doctor.diagnostics.control.pid !== pid)
		expect(recovered.diagnostics?.control.connected).toBe(true)
		expect(recovered.diagnostics?.control.pid).not.toBe(pid)
		const out = path.join(root, 'after-crash')
		const bundle = await harness.cli('ext', 'diagnose', '--out', out, '--json')
		expect(bundle.code).toBe(0)
		const evidence = fs.readFileSync(path.join(out, 'incident.json'), 'utf8')
		expect(evidence).toContain('bridge.disconnected')
		expect(evidence).toContain('bridge.reconnect.scheduled')
		expect(evidence).toContain('wrapper.start')
		// Recovery checks execution independently from the control transport, on a real tab.
		const tabId = await harness.evaluateInExtension<number>(
			`(async () => (await chrome.tabs.query({})).find(t => t.url.includes(${JSON.stringify(harness.pageUrlSubstring)})).id)()`,
		)
		const result = await harness.cliJson<{ controlReady: boolean; attachment: boolean; execution: string }>(
			'ext',
			'recover',
			'--tab',
			String(tabId),
			'--watcher',
			'diagnostic-test',
			'--out',
			path.join(root, 'recovery'),
			'--json',
		)
		expect(result).toMatchObject({ controlReady: true, attachment: true, execution: 'passed' })
	},
	// With ARGUS_E2E_SLOW=1, two deliberate 40s idles leave too little of the extension tier for the CLI round-trips around them.
	180_000,
)
