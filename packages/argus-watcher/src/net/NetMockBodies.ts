import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type http from 'node:http'
import path from 'node:path'
import { STATUS_CODES } from 'node:http'
import { NET_MOCK_MAX_BODY_BYTES, type NetMockFulfillAction, type NetMockHeader, type NetMockRuleBody } from '@vforsh/argus-core'
import { formatError } from '@vforsh/argus-core'
import { formatBytes } from '../http/httpUtils.js'

/** URL prefix of the loopback endpoint that serves large stub bodies. */
export const NET_MOCK_BODY_PATH_PREFIX = '/net/mock/body/'

/**
 * Largest body the extension can carry in one `Fetch.fulfillRequest`. Chrome caps a single native
 * host → extension message at 1 MB and the body travels base64-encoded inside JSON, so anything
 * bigger is served from the watcher instead.
 */
export const EXTENSION_FULFILL_MAX_BODY_BYTES = 512 * 1024

/** A stub body as the watcher holds it after the rule was added. */
export type NetMockResolvedBody = {
	data: Buffer
	info: NetMockRuleBody
	/** Precomputed `Fetch.fulfillRequest` payload when delivered directly. */
	base64: string | null
	/** Loopback URL the request is rewritten to when served. */
	servedUrl: string | null
	servedToken: string | null
}

/** Rejected stub body; the route answers 400 with this message. */
export class NetMockBodyError extends Error {
	public readonly code = 'invalid_request' as const
}

const LARGE_BODY_HINT = 'Serve it from a local HTTP server and use --rewrite-host "http://127.0.0.1:<port>" instead.'

/**
 * Read a rule's stub body (inline or from `bodyFile`) and decide how it reaches the page.
 *
 * @param maxFulfillBytes Bodies larger than this are served from `bodyServerOrigin` instead of fulfilled.
 */
export const resolveNetMockBody = async (
	action: NetMockFulfillAction,
	options: { maxFulfillBytes: number; bodyServerOrigin: string | null },
): Promise<NetMockResolvedBody | null> => {
	const loaded = await loadBody(action)
	if (!loaded) {
		return null
	}

	const serve = loaded.data.length > options.maxFulfillBytes && options.bodyServerOrigin != null
	const token = serve ? randomBytes(18).toString('base64url') : null
	return {
		data: loaded.data,
		info: { bytes: loaded.data.length, source: loaded.file ? 'file' : 'inline', delivery: serve ? 'served' : 'fulfill', file: loaded.file },
		base64: serve ? null : loaded.data.toString('base64'),
		servedUrl: token ? `${options.bodyServerOrigin}${NET_MOCK_BODY_PATH_PREFIX}${token}` : null,
		servedToken: token,
	}
}

const loadBody = async (action: NetMockFulfillAction): Promise<{ data: Buffer; file?: string } | null> => {
	if (action.bodyFile != null) {
		const file = action.bodyFile
		if (!path.isAbsolute(file)) {
			throw new NetMockBodyError(`action.bodyFile must be an absolute path: ${file}`)
		}
		let size: number
		try {
			const info = await stat(file)
			if (!info.isFile()) {
				throw new Error('not a regular file')
			}
			size = info.size
		} catch (error) {
			throw new NetMockBodyError(`Cannot read body file ${file}: ${formatError(error)}`)
		}
		assertBodySize(size, `Body file ${file}`)
		try {
			return { data: await readFile(file), file }
		} catch (error) {
			throw new NetMockBodyError(`Cannot read body file ${file}: ${formatError(error)}`)
		}
	}

	if (action.bodyBase64 != null) {
		const data = Buffer.from(action.bodyBase64, 'base64')
		assertBodySize(data.length, 'Inline body')
		return { data }
	}

	return null
}

const assertBodySize = (bytes: number, label: string): void => {
	if (bytes > NET_MOCK_MAX_BODY_BYTES) {
		throw new NetMockBodyError(
			`${label} is ${formatBytes(bytes)}; net mock bodies are limited to ${formatBytes(NET_MOCK_MAX_BODY_BYTES)}. ${LARGE_BODY_HINT}`,
		)
	}
}

/** Response the loopback body endpoint sends for one served rule. */
export type NetMockServedBody = {
	status: number
	headers: NetMockHeader[]
	data: Buffer
}

/** Headers the endpoint computes itself; a rule's own copies would describe the wrong wire format. */
const SERVER_OWNED_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection'])

/**
 * Answer a request rewritten to a served stub body.
 *
 * The page never sees this URL (Chrome keeps the original one), but the browser still applies CORS
 * and Private Network Access checks to the loopback response, so it allows the requesting origin
 * with credentials and answers preflights.
 */
export const writeServedNetMockBody = (req: http.IncomingMessage, res: http.ServerResponse, body: NetMockServedBody | null): void => {
	const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null
	if (origin) {
		res.setHeader('Access-Control-Allow-Origin', origin)
		res.setHeader('Access-Control-Allow-Credentials', 'true')
		res.setHeader('Vary', 'Origin')
	} else {
		res.setHeader('Access-Control-Allow-Origin', '*')
	}
	res.setHeader('Access-Control-Allow-Private-Network', 'true')

	if (req.method === 'OPTIONS') {
		res.statusCode = 204
		res.setHeader('Access-Control-Allow-Methods', req.headers['access-control-request-method'] ?? 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS')
		const requestedHeaders = req.headers['access-control-request-headers']
		if (requestedHeaders) {
			res.setHeader('Access-Control-Allow-Headers', requestedHeaders)
		}
		res.setHeader('Access-Control-Max-Age', '600')
		res.end()
		return
	}

	if (!body) {
		res.statusCode = 404
		res.setHeader('Content-Type', 'text/plain; charset=utf-8')
		res.end('argus: net mock body not found (rule removed?)')
		return
	}

	res.statusCode = body.status
	res.statusMessage = STATUS_CODES[body.status] ?? 'Mocked'
	const stubbed = new Map<string, { name: string; values: string[] }>()
	for (const header of body.headers) {
		const key = header.name.toLowerCase()
		if (SERVER_OWNED_HEADERS.has(key)) {
			continue
		}
		const entry = stubbed.get(key) ?? { name: header.name, values: [] }
		entry.values.push(header.value)
		stubbed.set(key, entry)
	}
	for (const { name, values } of stubbed.values()) {
		res.setHeader(name, values.length === 1 ? values[0]! : values)
	}
	const exposed = [...stubbed.values()].map((entry) => entry.name)
	if (!res.hasHeader('cache-control')) {
		res.setHeader('Cache-Control', 'no-store')
	}
	// Let page scripts read the stubbed headers through a CORS fetch, as they could from the real origin.
	if (exposed.length > 0) {
		res.setHeader('Access-Control-Expose-Headers', exposed.join(', '))
	}
	res.setHeader('Content-Length', String(body.data.length))
	res.end(req.method === 'HEAD' ? undefined : body.data)
}
