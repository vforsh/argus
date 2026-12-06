import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const e2eDir = path.join(rootDir, 'e2e')

// Every file runs in its own `bun test` process; suites isolate ARGUS_HOME, ports and browser profiles,
// so files run side by side in two lanes:
// - general: internal → cli → browser (cheapest first, so a broken build fails in seconds), then anything
//   left at the top level;
// - extension: Chrome for Testing with the unpacked extension and native hosts, the slowest files, started
//   at once on their own cap so they overlap the general lane instead of trailing it.
// ARGUS_E2E_JOBS=1 runs everything serially in one lane, in that order.
const TIER_ORDER = ['internal', 'cli', 'browser', 'extension']
const tierOf = (file) => {
	const index = TIER_ORDER.indexOf(file.split(path.sep)[0])
	return index === -1 ? TIER_ORDER.length : index
}

const readJobs = (name, fallback) => {
	const raw = process.env[name]
	if (raw === undefined || raw === '') return fallback
	const value = Number(raw)
	if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}.`)
	return value
}

const generalJobs = readJobs('ARGUS_E2E_JOBS', Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))))
const extensionJobs = readJobs('ARGUS_E2E_EXTENSION_JOBS', 2)

const testFiles = (await readdir(e2eDir, { recursive: true }))
	.filter((file) => file.endsWith('.test.ts'))
	.sort((a, b) => tierOf(a) - tierOf(b) || a.localeCompare(b))

if (testFiles.length === 0) {
	throw new Error('No e2e test files found.')
}

const isExtension = (file) => file.split(path.sep)[0] === 'extension'
const lanes =
	generalJobs === 1
		? [{ files: testFiles, jobs: 1 }]
		: [
				{ files: testFiles.filter((file) => !isExtension(file)), jobs: generalJobs },
				{ files: testFiles.filter(isExtension), jobs: extensionJobs },
			]

console.log(
	generalJobs === 1
		? `Running ${testFiles.length} e2e files serially.`
		: `Running ${testFiles.length} e2e files: ${generalJobs} general + ${extensionJobs} extension at a time.`,
)

const startedAt = performance.now()
const results = []
let stopScheduling = false

await Promise.all(lanes.flatMap((lane) => Array.from({ length: Math.min(lane.jobs, lane.files.length) }, () => drain(lane.files))))

const failures = results.filter((result) => !result.ok)
const slowest = [...results].sort((a, b) => b.seconds - a.seconds).slice(0, 5)
console.log(`\nSlowest: ${slowest.map((result) => `${result.testPath} ${result.seconds.toFixed(1)}s`).join(', ')}`)
console.log(
	`${results.length - failures.length}/${testFiles.length} e2e files passed in ${((performance.now() - startedAt) / 1000).toFixed(1)}s.`,
)

if (failures.length > 0) {
	const skipped = testFiles.length - results.length
	console.error(`\nFailed:\n${failures.map((result) => `  ${result.testPath} (${result.reason})`).join('\n')}`)
	if (skipped > 0) console.error(`Not started after the first failure: ${skipped} file(s).`)
	process.exit(1)
}

/** One worker slot: take the lane's next file until it is empty or a file has failed. */
async function drain(queue) {
	while (!stopScheduling && queue.length > 0) {
		const result = await runTestFile(path.join('e2e', queue.shift()))
		results.push(result)
		// Output is buffered per file and printed whole, so parallel suites never interleave.
		process.stdout.write(`\n> bun test ${result.testPath} — ${result.ok ? 'passed' : 'FAILED'} in ${result.seconds.toFixed(1)}s\n${result.output}`)
		if (!result.ok) stopScheduling = true
	}
}

function runTestFile(testPath) {
	const started = performance.now()
	return new Promise((resolve) => {
		const chunks = []
		const finish = (ok, reason) =>
			resolve({ testPath, ok, reason, seconds: (performance.now() - started) / 1000, output: Buffer.concat(chunks).toString('utf8') })

		// `./` keeps Bun from treating the path as a name filter.
		const child = spawn(process.execPath, ['test', `./${testPath}`], {
			cwd: rootDir,
			stdio: ['ignore', 'pipe', 'pipe'],
			// Piped output would otherwise lose Bun's colors.
			env: process.stdout.isTTY && !process.env.NO_COLOR ? { ...process.env, FORCE_COLOR: '1' } : process.env,
		})
		child.stdout.on('data', (chunk) => chunks.push(chunk))
		child.stderr.on('data', (chunk) => chunks.push(chunk))

		child.once('error', (error) => finish(false, error.message))
		child.once('close', (code, signal) => finish(code === 0, signal ?? `code ${code ?? 'unknown'}`))
	})
}
