import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { startCdpFixture, type CdpFixture } from '../helpers/browser.js'
import type { Cli } from '../helpers/cli.js'
import { startSite, type Site } from '../helpers/site.js'
import { TIMEOUTS } from '../helpers/timeouts.js'

setDefaultTimeout(TIMEOUTS.browser)

type ThrottleStatusPayload = {
	ok: boolean
	attached: boolean
	applied: boolean
	network?: {
		applied: boolean
		state: {
			offline: boolean
			latencyMs: number
			downloadKbps?: number
			uploadKbps?: number
			preset?: string
			cacheDisabled?: boolean
			bypassServiceWorker?: boolean
		} | null
		lastError?: { message: string } | null
	}
}

describe('network cache disable and service-worker bypass e2e', () => {
	let fx: CdpFixture
	let cli: Cli
	let watcherId: string
	let mainSite: Site
	let crossSite: Site
	let mainPort: number
	let crossPort: number

	let assetHits = 0
	let corsOptionsHits = 0
	let workerAssetHits = 0
	let iframeAssetHits = 0
	let swServerHits = 0

	beforeAll(async () => {
		watcherId = `throttle-net-e2e-${Date.now()}`

		crossSite = await startSite((req, res) => {
			const url = new URL(req.url ?? '/', `http://127.0.0.1:${crossPort}`)
			res.setHeader('Access-Control-Allow-Origin', '*')
			res.setHeader('Access-Control-Allow-Headers', 'X-Argus-Test')
			res.setHeader('Access-Control-Max-Age', '3600')

			if (req.method === 'OPTIONS') {
				corsOptionsHits += 1
				res.writeHead(204)
				res.end()
				return
			}

			if (url.pathname === '/cors-data') {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ ok: true, optionsHits: corsOptionsHits }))
				return
			}

			if (url.pathname === '/iframe') {
				res.writeHead(200, { 'Content-Type': 'text/html' })
				res.end(renderIframeHtml())
				return
			}

			if (url.pathname === '/iframe-asset.json') {
				iframeAssetHits += 1
				res.writeHead(200, {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=3600',
				})
				res.end(JSON.stringify({ hit: iframeAssetHits }))
				return
			}

			res.writeHead(404)
			res.end('missing')
		})
		crossPort = crossSite.port

		mainSite = await startSite((req, res) => {
			const url = new URL(req.url ?? '/', `http://localhost:${mainPort}`)

			if (url.pathname === '/') {
				res.writeHead(200, { 'Content-Type': 'text/html' })
				res.end(renderMainHtml(crossPort))
				return
			}

			if (url.pathname === '/cached-asset.json') {
				assetHits += 1
				res.writeHead(200, {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=3600',
				})
				res.end(JSON.stringify({ hit: assetHits }))
				return
			}

			if (url.pathname === '/worker-asset.json') {
				workerAssetHits += 1
				res.writeHead(200, {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=3600',
				})
				res.end(JSON.stringify({ hit: workerAssetHits }))
				return
			}

			if (url.pathname === '/worker.js') {
				res.writeHead(200, { 'Content-Type': 'application/javascript' })
				res.end(renderWorkerJs())
				return
			}

			if (url.pathname === '/sw.js') {
				res.writeHead(200, { 'Content-Type': 'application/javascript' })
				res.end(renderServiceWorkerJs())
				return
			}

			if (url.pathname === '/sw-endpoint') {
				swServerHits += 1
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ fromSw: false, serverHits: swServerHits }))
				return
			}

			res.writeHead(404)
			res.end('missing')
		})
		mainPort = mainSite.port

		fx = await startCdpFixture({
			prefix: 'argus-throttle-net-e2e',
			launch: { args: ['--site-per-process'] },
			watcher: { id: watcherId, match: { title: 'throttle-net-e2e' }, net: { enabled: true } },
			preparePage: async (page) => {
				// Load via localhost (secure context so Service Worker registers), while iframe uses 127.0.0.1 (cross-origin OOPIF).
				await page.goto(`http://localhost:${mainPort}/`, { waitUntil: 'load' })
				await page.evaluate(async () => {
					await navigator.serviceWorker.register('/sw.js')
					await navigator.serviceWorker.ready
				})
				await page.reload({ waitUntil: 'load' })
				await page.waitForFunction(() => Boolean((window as unknown as { __iframeReady?: boolean }).__iframeReady))
			},
		})
		cli = fx.cli
	})

	afterAll(async () => {
		await fx?.close()
		await mainSite?.close()
		await crossSite?.close()
	})

	const fetchCachedAsset = async (): Promise<{ hit: number; transferSize: number }> => {
		const result = await cli.json<{ result: { hit: number; transferSize: number } }>([
			'eval',
			watcherId,
			`
			performance.clearResourceTimings()
			const res = await fetch('/cached-asset.json')
			const data = await res.json()
			const entries = performance.getEntriesByType('resource').filter((e) => e.name.endsWith('/cached-asset.json'))
			const last = entries[entries.length - 1]
			return { hit: data.hit, transferSize: last ? last.transferSize : -1 }
			`,
			'--json',
		])
		return result.result
	}

	const fetchCors = async (): Promise<void> => {
		await cli.json([
			'eval',
			watcherId,
			`await fetch('http://127.0.0.1:${crossPort}/cors-data', { headers: { 'X-Argus-Test': '1' } }).then((r) => r.json())`,
			'--json',
		])
	}

	const fetchFromNewWorker = async (): Promise<number> => {
		const result = await cli.json<{ result: number }>([
			'eval',
			watcherId,
			`
			return await new Promise((resolve, reject) => {
				const w = new Worker('/worker.js')
				w.onmessage = (e) => { w.terminate(); resolve(e.data.hit) }
				w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'worker error')) }
			})
			`,
			'--json',
		])
		return result.result
	}

	const fetchFromIframe = async (): Promise<number> => {
		const result = await cli.json<{ result: number }>([
			'eval',
			watcherId,
			`
			return await new Promise((resolve) => {
				const onMsg = (e) => {
					if (e.data && typeof e.data.iframeHit === 'number') {
						window.removeEventListener('message', onMsg)
						resolve(e.data.iframeHit)
					}
				}
				window.addEventListener('message', onMsg)
				document.getElementById('oopif').contentWindow.postMessage('fetch', '*')
			})
			`,
			'--json',
		])
		return result.result
	}

	const fetchSwEndpoint = async (): Promise<{ fromSw: boolean }> => {
		const result = await cli.json<{ result: { fromSw: boolean } }>([
			'eval',
			watcherId,
			`return await fetch('/sw-endpoint').then((r) => r.json())`,
			'--json',
		])
		return result.result
	}

	test('--no-cache disables HTTP cache, CORS preflight cache, child worker/iframe caches, survives reload, and clear restores caching', async () => {
		// 1. Baseline: caching is active on page, CORS preflight, worker, and OOPIF.
		const warm1 = await fetchCachedAsset()
		const warm2 = await fetchCachedAsset()
		expect(warm1.hit).toBe(1)
		expect(warm2.hit).toBe(1)
		expect(warm2.transferSize).toBe(0)

		const optionsBefore = corsOptionsHits
		await fetchCors()
		await fetchCors()
		expect(corsOptionsHits).toBe(optionsBefore + 1)

		const wWarm1 = await fetchFromNewWorker()
		const wWarm2 = await fetchFromNewWorker()
		expect(wWarm2).toBe(wWarm1)

		const iWarm1 = await fetchFromIframe()
		const iWarm2 = await fetchFromIframe()
		expect(iWarm2).toBe(iWarm1)

		// 2. Enable --no-cache and verify status output (JSON + human).
		const setRes = await cli.json<{ ok: boolean; applied: boolean; state: { cacheDisabled?: boolean } }>([
			'throttle',
			'net',
			'set',
			watcherId,
			'--no-cache',
			'--json',
		])
		expect(setRes.ok).toBe(true)
		expect(setRes.applied).toBe(true)
		expect(setRes.state.cacheDisabled).toBe(true)

		const statusJson = await cli.json<ThrottleStatusPayload>(['throttle', 'status', watcherId, '--json'])
		expect(statusJson.network?.applied).toBe(true)
		expect(statusJson.network?.state?.cacheDisabled).toBe(true)

		const statusHuman = await cli.run(['throttle', 'status', watcherId])
		expect(statusHuman.stdout).toContain('cache disabled')

		// 3. Repeated asset fetches bypass cache: transferSize > 0 and argus net records encodedDataLength > 0.
		await cli.json(['net', 'clear', watcherId, '--json'])
		const cold1 = await fetchCachedAsset()
		const cold2 = await fetchCachedAsset()
		expect(cold1.hit).toBe(2)
		expect(cold1.transferSize).toBeGreaterThan(0)
		expect(cold2.hit).toBe(3)
		expect(cold2.transferSize).toBeGreaterThan(0)

		const netRequests = await cli.json<Array<{ id: number; url: string; encodedDataLength: number | null }>>([
			'net',
			watcherId,
			'--grep',
			'/cached-asset.json',
			'--json',
		])
		expect(netRequests.length).toBeGreaterThanOrEqual(2)
		for (const req of netRequests) {
			expect(req.encodedDataLength ?? 0).toBeGreaterThan(0)
		}

		// 4. Cross-origin fetches with custom header send an OPTIONS preflight every time.
		const optionsBeforeNoCache = corsOptionsHits
		await fetchCors()
		await fetchCors()
		expect(corsOptionsHits).toBe(optionsBeforeNoCache + 2)

		// 5. Child worker (brand new) and cross-origin OOPIF bypass HTTP cache too.
		const wCold = await fetchFromNewWorker()
		expect(wCold).toBeGreaterThan(wWarm2)

		const iCold = await fetchFromIframe()
		expect(iCold).toBeGreaterThan(iWarm2)

		// 6. Survives reload (including recreated OOPIF and new worker).
		await cli.json(['reload', watcherId, '--json'])
		await cli.json(['eval-until', watcherId, 'window.__iframeReady === true', '--total-timeout', '10s', '--json'])

		const afterReloadStatus = await cli.json<ThrottleStatusPayload>(['throttle', 'status', watcherId, '--json'])
		expect(afterReloadStatus.network?.applied).toBe(true)
		expect(afterReloadStatus.network?.state?.cacheDisabled).toBe(true)

		const afterReloadAsset = await fetchCachedAsset()
		expect(afterReloadAsset.hit).toBe(4)
		expect(afterReloadAsset.transferSize).toBeGreaterThan(0)

		const afterReloadIframe = await fetchFromIframe()
		expect(afterReloadIframe).toBeGreaterThan(iCold)

		const afterReloadWorker = await fetchFromNewWorker()
		expect(afterReloadWorker).toBeGreaterThan(wCold)

		// 7. Clear restores normal HTTP caching and CORS preflight caching.
		const clearRes = await cli.json<{ ok: boolean; state: null }>(['throttle', 'net', 'clear', watcherId, '--json'])
		expect(clearRes.ok).toBe(true)
		expect(clearRes.state).toBeNull()

		const clearedStatus = await cli.json<ThrottleStatusPayload>(['throttle', 'status', watcherId, '--json'])
		expect(clearedStatus.network?.state).toBeNull()

		// Prime once after clear, then the next load must come from cache.
		const restored1 = await fetchCachedAsset()
		const restored2 = await fetchCachedAsset()
		expect(restored2.hit).toBe(restored1.hit)
		expect(restored2.transferSize).toBe(0)

		await fetchCors()
		const optionsAfterPrime = corsOptionsHits
		await fetchCors()
		expect(corsOptionsHits).toBe(optionsAfterPrime)
	})

	test('--bypass-service-worker bypasses active Service Worker and combines with presets/latency', async () => {
		// Baseline: Service Worker intercepts /sw-endpoint.
		expect((await fetchSwEndpoint()).fromSw).toBe(true)

		// Enable --bypass-service-worker alongside --preset fast-4g --no-cache.
		const setRes = await cli.json<{
			ok: boolean
			applied: boolean
			state: { preset?: string; cacheDisabled?: boolean; bypassServiceWorker?: boolean }
		}>(['throttle', 'net', 'set', watcherId, '--preset', 'fast-4g', '--no-cache', '--bypass-service-worker', '--json'])
		expect(setRes.ok).toBe(true)
		expect(setRes.applied).toBe(true)
		expect(setRes.state.preset).toBe('fast-4g')
		expect(setRes.state.cacheDisabled).toBe(true)
		expect(setRes.state.bypassServiceWorker).toBe(true)

		const statusHuman = await cli.run(['throttle', 'status', watcherId])
		expect(statusHuman.stdout).toContain('fast-4g')
		expect(statusHuman.stdout).toContain('cache disabled')
		expect(statusHuman.stdout).toContain('bypass service worker')

		// Request now bypasses SW and hits the server.
		expect((await fetchSwEndpoint()).fromSw).toBe(false)

		// Replacing conditions without --bypass-service-worker restores SW handling.
		await cli.json(['throttle', 'net', 'set', watcherId, '--no-cache', '--json'])
		expect((await fetchSwEndpoint()).fromSw).toBe(true)

		// Re-enable bypass, then clear restores SW handling.
		await cli.json(['throttle', 'net', 'set', watcherId, '--bypass-service-worker', '--json'])
		expect((await fetchSwEndpoint()).fromSw).toBe(false)

		await cli.json(['throttle', 'net', 'clear', watcherId, '--json'])
		expect((await fetchSwEndpoint()).fromSw).toBe(true)
	})

	test('CLI rejects empty throttle net set and allows --preset offline --no-cache', async () => {
		const empty = await cli.exec(['throttle', 'net', 'set', watcherId])
		expect(empty.code).toBe(2)

		const zeroOnly = await cli.exec(['throttle', 'net', 'set', watcherId, '--latency', '0'])
		expect(zeroOnly.code).toBe(2)

		const offlineNoCache = await cli.json<{
			ok: boolean
			state: { offline: boolean; preset?: string; cacheDisabled?: boolean }
		}>(['throttle', 'net', 'set', watcherId, '--preset', 'offline', '--no-cache', '--json'])
		expect(offlineNoCache.ok).toBe(true)
		expect(offlineNoCache.state.offline).toBe(true)
		expect(offlineNoCache.state.preset).toBe('offline')
		expect(offlineNoCache.state.cacheDisabled).toBe(true)

		await cli.json(['throttle', 'net', 'clear', watcherId, '--json'])
	})
})

const renderMainHtml = (crossPort: number): string => `<!DOCTYPE html>
<html>
<head>
	<meta charset="utf-8" />
	<title>throttle-net-e2e</title>
</head>
<body>
	<iframe id="oopif" src="http://127.0.0.1:${crossPort}/iframe"></iframe>
	<script>
		window.__iframeReady = false
		window.addEventListener('message', (e) => {
			if (e.data && e.data.iframeReady) {
				window.__iframeReady = true
			}
		})
	</script>
</body>
</html>`

const renderIframeHtml = (): string => `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>oopif</title></head>
<body>
	<script>
		window.addEventListener('message', async (e) => {
			if (e.data === 'fetch') {
				const r = await fetch('/iframe-asset.json')
				const j = await r.json()
				parent.postMessage({ iframeHit: j.hit }, '*')
			}
		})
		parent.postMessage({ iframeReady: true }, '*')
	</script>
</body>
</html>`

const renderWorkerJs = (): string => `
fetch('/worker-asset.json')
	.then((r) => r.json())
	.then((data) => self.postMessage(data))
`

const renderServiceWorkerJs = (): string => `
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
	if (e.request.url.includes('/sw-endpoint')) {
		e.respondWith(
			new Response(JSON.stringify({ fromSw: true }), {
				headers: { 'Content-Type': 'application/json' },
			}),
		)
	}
})
`
