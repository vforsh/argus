import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type {
	NetMockAction,
	NetMockAddRequest,
	NetMockAddResponse,
	NetMockClearResponse,
	NetMockFailReason,
	NetMockHeader,
	NetMockRemoveResponse,
	NetMockRule,
	NetMockScope,
	NetMockStatusResponse,
} from '@vforsh/argus-core'
import { NET_MOCK_FAIL_REASONS, NET_MOCK_MAX_BODY_BYTES } from '@vforsh/argus-core'
import { defineWatcherCommand } from '../cli/defineWatcherCommand.js'
import { formatError } from '../cli/parse.js'
import type { Output } from '../output/io.js'
import { parseDurationMs } from '@vforsh/argus-core'
import { resolvePath } from '../utils/paths.js'
import { readStdin, readTextInput, selectTextInput } from './inputSource.js'

const TIMEOUT_WRITE_MS = 10_000
const TIMEOUT_READ_MS = 5_000

// ---------------------------------------------------------------------------
// add
// ---------------------------------------------------------------------------

export type NetMockAddOptions = {
	url?: string
	method?: string
	resourceType?: string
	scope?: string
	frame?: string
	block?: boolean
	fail?: string
	status?: string
	body?: string
	bodyFile?: string
	header?: string[]
	setHeader?: string[]
	rewriteHost?: string
	delay?: string
	delayResponse?: string
	failAfterResponse?: string
	patchJson?: string
	patchJsonFile?: string
	times?: string
	json?: boolean
}

/** Execute `argus net mock add <id> --url <pattern> ...`. */
export const runNetMockAdd = defineWatcherCommand<NetMockAddOptions, NetMockAddResponse>({
	build: async (_args, options, output) => {
		const body = await buildAddRequest(options, output)
		if (!body) {
			return null
		}
		return { path: '/net/mock/add', method: 'POST', body, timeoutMs: TIMEOUT_WRITE_MS }
	},
	formatHuman: (response, { output, options }) => {
		const summary = describeRule(response.rule)
		if (options.bodyFile != null && response.rule.body == null) {
			output.writeWarn('Warning: this watcher predates --body-file paths and installed the rule without a body. Restart the watcher, then add the rule again.')
			process.exitCode = 1
		}
		if (response.warning) {
			output.writeWarn(`Warning: ${response.warning}`)
		}
		if (!response.attached) {
			output.writeHuman(`Mock rule queued (watcher detached): ${summary}`)
			return
		}
		if (!response.enabled) {
			output.writeHuman(`Mock rule added but interception is not active: ${summary}`)
			if (response.error) {
				output.writeWarn(`Error: ${response.error.message}`)
			}
			return
		}
		output.writeHuman(`Mock rule added: ${summary}`)
	},
})

/** Validate add flags and assemble the request payload. Returns null after writing a warning. */
const buildAddRequest = async (options: NetMockAddOptions, output: Output): Promise<NetMockAddRequest | null> => {
	const invalid = (message: string): null => {
		output.writeWarn(message)
		process.exitCode = 2
		return null
	}

	const urlPattern = options.url?.trim()
	if (!urlPattern) {
		return invalid('--url <pattern> is required (wildcard pattern; substring match when it contains no *)')
	}

	const responseHeaders = parseHeaderFlags(options.header ?? [], '--header', output)
	if (responseHeaders == null) {
		return null
	}
	const requestHeaders = parseHeaderFlags(options.setHeader ?? [], '--set-header', output)
	if (requestHeaders == null) {
		return null
	}

	const wantsFulfill = options.status != null || options.body != null || options.bodyFile != null || responseHeaders.length > 0
	const wantsResponse = hasResponseFlags(options)
	const primaryCount = [options.block === true, options.fail != null, wantsFulfill, wantsResponse].filter(Boolean).length
	if (primaryCount > 1) {
		return invalid(
			'Provide only one primary action: --block, --fail <reason>, --status/--body/--body-file/--header, or --delay-response/--fail-after-response/--patch-json',
		)
	}
	if (primaryCount > 0 && !wantsResponse && (requestHeaders.length > 0 || options.rewriteHost != null)) {
		return invalid(
			'--set-header and --rewrite-host only apply to rules that forward the request; they cannot combine with --block, --fail, or a stubbed response',
		)
	}

	let delayMs: number | undefined
	if (options.delay != null) {
		const parsed = parseDurationMs(options.delay)
		if (parsed == null || parsed < 0) {
			return invalid(`Invalid --delay value: ${options.delay} (use e.g. 500ms, 2s, 1m)`)
		}
		delayMs = parsed
	}

	let times: number | undefined
	if (options.times != null) {
		const parsed = Number(options.times)
		if (!Number.isInteger(parsed) || parsed < 1) {
			return invalid('--times must be an integer >= 1')
		}
		times = parsed
	}

	const action = await buildAction(options, responseHeaders, requestHeaders, delayMs, output)
	if (!action) {
		return null
	}
	const scope = resolveMockScope(options, output)
	if (scope === null) {
		return null
	}

	const match: NetMockAddRequest['match'] = { url: urlPattern }
	if (options.method) {
		match.method = options.method
	}
	if (options.resourceType) {
		match.resourceType = options.resourceType
	}

	return { scope, match, action, delayMs, times }
}

/** @returns The scope, `undefined` to let the watcher pick, or `null` after writing a usage error. */
const resolveMockScope = (options: Pick<NetMockAddOptions, 'scope' | 'frame'>, output: Output): NetMockScope | null | undefined => {
	if (options.scope && options.frame) {
		output.writeWarn('Cannot combine --scope and --frame. Use one or the other.')
		process.exitCode = 2
		return null
	}

	// Omitted on purpose: the watcher defaults to `selected` when it has an iframe selected.
	const raw = options.scope ?? options.frame
	if (raw == null) {
		return undefined
	}
	const value = raw.trim().toLowerCase()
	if (value === 'page' || value === 'selected') {
		return value
	}

	output.writeWarn(`Invalid mock scope: ${value}. Expected page or selected.`)
	process.exitCode = 2
	return null
}

const buildAction = async (
	options: NetMockAddOptions,
	responseHeaders: NetMockHeader[],
	requestHeaders: NetMockHeader[],
	delayMs: number | undefined,
	output: Output,
): Promise<NetMockAction | null> => {
	const invalid = (message: string): null => {
		output.writeWarn(message)
		process.exitCode = 2
		return null
	}

	if (options.block === true) {
		return { kind: 'block' }
	}

	if (options.fail != null) {
		const reason = parseFailReason(options.fail)
		if (!reason) {
			return invalid(`Invalid --fail reason: ${options.fail}. Valid reasons: ${NET_MOCK_FAIL_REASONS.join(', ')}`)
		}
		return { kind: 'fail', reason }
	}

	const wantsFulfill = options.status != null || options.body != null || options.bodyFile != null || responseHeaders.length > 0
	if (wantsFulfill) {
		let status = 200
		if (options.status != null) {
			status = Number(options.status)
			if (!Number.isInteger(status) || status < 100 || status > 599) {
				return invalid('--status must be an integer between 100 and 599')
			}
		}

		const body = await resolveBody(options, output)
		if (body === INVALID_BODY) {
			return null
		}

		const headers = [...responseHeaders]
		if (body && !headers.some((header) => header.name.toLowerCase() === 'content-type')) {
			headers.push({ name: 'content-type', value: body.contentType })
		}

		const action: NetMockAction = { kind: 'fulfill', status }
		if (headers.length > 0) {
			action.headers = headers
		}
		if (body?.kind === 'inline') {
			action.bodyBase64 = body.base64
		} else if (body?.kind === 'file') {
			action.bodyFile = body.path
		}
		return action
	}

	if (hasResponseFlags(options)) {
		return buildResponseAction(options, requestHeaders, output)
	}

	if (requestHeaders.length > 0 || options.rewriteHost != null || delayMs != null) {
		const action: NetMockAction = { kind: 'continue' }
		if (requestHeaders.length > 0) {
			action.setHeaders = requestHeaders
		}
		if (options.rewriteHost != null) {
			action.rewriteHost = options.rewriteHost
		}
		return action
	}

	return invalid(
		'Provide an action: --block, --fail <reason>, --status/--body (stub response), --delay-response/--fail-after-response/--patch-json (act on the real response), or --delay/--set-header/--rewrite-host (pass through)',
	)
}

const hasResponseFlags = (options: NetMockAddOptions): boolean =>
	options.delayResponse != null || options.failAfterResponse != null || options.patchJson != null || options.patchJsonFile != null

/** Forward the request, then act on the real response: hold it, fail it, or merge-patch its JSON. */
const buildResponseAction = async (options: NetMockAddOptions, requestHeaders: NetMockHeader[], output: Output): Promise<NetMockAction | null> => {
	const invalid = (message: string): null => {
		output.writeWarn(message)
		process.exitCode = 2
		return null
	}

	const wantsPatch = options.patchJson != null || options.patchJsonFile != null
	if (options.failAfterResponse != null && wantsPatch) {
		return invalid('Provide only one of: --fail-after-response, --patch-json/--patch-json-file')
	}

	const action: NetMockAction = { kind: 'response' }
	if (requestHeaders.length > 0) {
		action.setHeaders = requestHeaders
	}
	if (options.rewriteHost != null) {
		action.rewriteHost = options.rewriteHost
	}

	if (options.delayResponse != null) {
		const parsed = parseDurationMs(options.delayResponse)
		if (parsed == null || parsed < 0) {
			return invalid(`Invalid --delay-response value: ${options.delayResponse} (use e.g. 500ms, 2s, 1m)`)
		}
		action.delayMs = parsed
	}

	if (options.failAfterResponse != null) {
		const reason = parseFailReason(options.failAfterResponse)
		if (!reason) {
			return invalid(`Invalid --fail-after-response reason: ${options.failAfterResponse}. Valid reasons: ${NET_MOCK_FAIL_REASONS.join(', ')}`)
		}
		action.fail = reason
	}

	if (wantsPatch) {
		const patch = await resolvePatchJson(options, output)
		if (patch === INVALID_BODY) {
			return null
		}
		action.patchJson = patch
	}

	return action
}

const parseFailReason = (raw: string): NetMockFailReason | undefined =>
	NET_MOCK_FAIL_REASONS.find((candidate) => candidate.toLowerCase() === raw.toLowerCase())

/** Resolve the merge patch from --patch-json (inline or `-` for stdin) or --patch-json-file. */
const resolvePatchJson = async (options: NetMockAddOptions, output: Output): Promise<unknown> => {
	const names = {
		inline: '--patch-json',
		file: '--patch-json-file',
		stdin: '--patch-json -',
		missing: 'Provide --patch-json <json> or --patch-json-file <path>',
	}
	const selection = selectTextInput({ inline: options.patchJson, file: options.patchJsonFile }, names, output)
	const text = selection ? await readTextInput(selection, names, output, 'JSON patch') : null
	if (text == null) {
		process.exitCode = 2
		return INVALID_BODY
	}

	try {
		return JSON.parse(text)
	} catch (error) {
		output.writeWarn(`Invalid JSON patch: ${formatError(error)}`)
		process.exitCode = 2
		return INVALID_BODY
	}
}

const INVALID_BODY = Symbol('invalid-body')

/**
 * A file body travels as its absolute path: the watcher runs on this machine and reads it itself, so
 * a multi-megabyte bundle never has to fit in one JSON request.
 */
type ResolvedBody = { kind: 'inline'; base64: string; contentType: string } | { kind: 'file'; path: string; contentType: string }

/** Files up to this size are sniffed for JSON when the extension does not name a content type. */
const SNIFF_MAX_BYTES = 1_000_000

const LARGE_BODY_HINT = 'Serve it from a local HTTP server and use --rewrite-host "http://127.0.0.1:<port>" instead.'

const formatBodyLimit = (bytes: number, label: string): string =>
	`${label} is ${bytes.toLocaleString('en-US')} bytes; net mock bodies are limited to ${NET_MOCK_MAX_BODY_BYTES.toLocaleString('en-US')} bytes. ${LARGE_BODY_HINT}`

/** Resolve the fulfill body from --body (inline or `-` for stdin) or --body-file. */
const resolveBody = async (options: NetMockAddOptions, output: Output): Promise<ResolvedBody | null | typeof INVALID_BODY> => {
	const invalid = (message: string): typeof INVALID_BODY => {
		output.writeWarn(message)
		process.exitCode = 2
		return INVALID_BODY
	}

	if (options.body != null && options.bodyFile != null) {
		return invalid('Provide only one of: --body, --body-file')
	}

	if (options.bodyFile != null) {
		const filePath = resolvePath(options.bodyFile)
		try {
			const info = await stat(filePath)
			if (!info.isFile()) {
				return invalid(`Failed to read --body-file: ${filePath} is not a regular file`)
			}
			if (info.size > NET_MOCK_MAX_BODY_BYTES) {
				return invalid(formatBodyLimit(info.size, `--body-file ${filePath}`))
			}
			const byExtension = contentTypeFromExtension(filePath)
			const contentType =
				byExtension ?? (info.size <= SNIFF_MAX_BYTES ? inferContentType(null, await readFile(filePath)) : 'application/octet-stream')
			return { kind: 'file', path: filePath, contentType }
		} catch (error) {
			return invalid(`Failed to read --body-file: ${formatError(error)}`)
		}
	}

	if (options.body != null) {
		let text = options.body
		if (text === '-') {
			try {
				text = await readStdin()
			} catch (error) {
				return invalid(`Failed to read stdin: ${formatError(error)}`)
			}
		}
		const buffer = Buffer.from(text, 'utf8')
		if (buffer.length > NET_MOCK_MAX_BODY_BYTES) {
			return invalid(formatBodyLimit(buffer.length, '--body'))
		}
		return { kind: 'inline', base64: buffer.toString('base64'), contentType: inferContentType(null, buffer) }
	}

	return null
}

const CONTENT_TYPES_BY_EXTENSION: Record<string, string> = {
	'.json': 'application/json',
	'.html': 'text/html',
	'.htm': 'text/html',
	'.txt': 'text/plain',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.css': 'text/css',
	'.xml': 'application/xml',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
}

/** Infer content-type from the file extension, falling back to JSON sniffing on the payload. */
const contentTypeFromExtension = (filePath: string): string | undefined => CONTENT_TYPES_BY_EXTENSION[path.extname(filePath).toLowerCase()]

const inferContentType = (filePath: string | null, body: Buffer): string => {
	const byExtension = filePath ? contentTypeFromExtension(filePath) : undefined
	if (byExtension) {
		return byExtension
	}
	try {
		JSON.parse(body.toString('utf8'))
		return 'application/json'
	} catch {
		return 'text/plain'
	}
}

/** Parse repeatable "Name: value" header flags. Returns null after writing a warning. */
const parseHeaderFlags = (values: string[], flag: string, output: Output): NetMockHeader[] | null => {
	const headers: NetMockHeader[] = []
	for (const raw of values) {
		const separator = raw.indexOf(':')
		const name = separator >= 0 ? raw.slice(0, separator).trim() : ''
		const value = separator >= 0 ? raw.slice(separator + 1).trim() : ''
		if (!name) {
			output.writeWarn(`Invalid ${flag} value: "${raw}" (expected "Name: value")`)
			process.exitCode = 2
			return null
		}
		headers.push({ name, value })
	}
	return headers
}

// ---------------------------------------------------------------------------
// ls
// ---------------------------------------------------------------------------

export type NetMockListOptions = {
	json?: boolean
}

/** Execute `argus net mock ls <id>`. */
export const runNetMockList = defineWatcherCommand<NetMockListOptions, NetMockStatusResponse>({
	build: () => ({ path: '/net/mock', method: 'GET', timeoutMs: TIMEOUT_READ_MS }),
	formatHuman: (response, { output }) => {
		const lines: string[] = []
		lines.push(`attached: ${response.attached}`)
		lines.push(`enabled:  ${response.enabled}`)

		if (response.rules.length === 0) {
			lines.push('rules:    none')
		} else {
			lines.push(`rules (${response.rules.length}):`)
			for (const rule of response.rules) {
				lines.push(`  ${describeRule(rule)}`)
			}
		}

		if (response.lastError) {
			lines.push(`error:    ${response.lastError.message}`)
		}

		output.writeHuman(lines.join('\n'))
	},
})

// ---------------------------------------------------------------------------
// rm
// ---------------------------------------------------------------------------

export type NetMockRemoveOptions = {
	json?: boolean
}

/** Execute `argus net mock rm <rule> <id>`. */
export const runNetMockRemove = defineWatcherCommand<NetMockRemoveOptions, NetMockRemoveResponse, unknown, [ruleRaw: string]>({
	build: ([ruleRaw], _options, output) => {
		const id = Number(ruleRaw)
		if (!Number.isInteger(id) || id < 1) {
			output.writeWarn('Rule id must be an integer >= 1 (see `argus net mock ls`)')
			process.exitCode = 2
			return null
		}
		return { path: '/net/mock/remove', method: 'POST', body: { id }, timeoutMs: TIMEOUT_WRITE_MS }
	},
	formatHuman: (response, { output, args }) => {
		if (!response.removed) {
			output.writeWarn(`No mock rule with id ${args[0]}`)
			process.exitCode = 1
			return
		}
		output.writeHuman(`Removed mock rule #${args[0]}${response.enabled ? '' : ' (interception disabled)'}`)
	},
})

// ---------------------------------------------------------------------------
// clear
// ---------------------------------------------------------------------------

export type NetMockClearOptions = {
	json?: boolean
}

/** Execute `argus net mock clear <id>`. */
export const runNetMockClear = defineWatcherCommand<NetMockClearOptions, NetMockClearResponse>({
	build: () => ({ path: '/net/mock/clear', method: 'POST', body: {}, timeoutMs: TIMEOUT_WRITE_MS }),
	formatHuman: (response, { output }) => {
		output.writeHuman(
			response.removed > 0 ? `Removed ${response.removed} mock rule${response.removed === 1 ? '' : 's'}` : 'No mock rules to remove',
		)
	},
})

// ---------------------------------------------------------------------------
// shared rendering
// ---------------------------------------------------------------------------

/** One-line human summary of a rule: id, match, action, delay/times/hits. */
const describeRule = (rule: NetMockRule): string => {
	const match = [rule.match.url, rule.match.method?.toUpperCase(), rule.match.resourceType].filter(Boolean).join(' ')

	const extras: string[] = []
	if (rule.delayMs) {
		extras.push(`delay ${formatDuration(rule.delayMs)}`)
	}
	if (rule.times != null) {
		extras.push(`times ${Math.min(rule.hits, rule.times)}/${rule.times}`)
	}
	extras.push(`scope ${rule.scope ?? 'page'}`)
	extras.push(`hits ${rule.hits}`)

	return `#${rule.id}  ${match} → ${describeAction(rule)} [${extras.join(', ')}]`
}

/** ` (10.4 MB body, file, served)`; older watchers report no `body`, so fall back to the inline payload. */
const describeBody = (rule: NetMockRule): string => {
	if (rule.body) {
		const parts = [`${formatSize(rule.body.bytes)} body`, rule.body.source]
		if (rule.body.delivery === 'served') {
			parts.push('served')
		}
		return ` (${parts.join(', ')})`
	}
	const bytes = rule.action.kind === 'fulfill' && rule.action.bodyBase64 ? Buffer.from(rule.action.bodyBase64, 'base64').length : 0
	return bytes > 0 ? ` (${formatSize(bytes)} body)` : ''
}

const formatSize = (bytes: number): string => {
	if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
	if (bytes >= 10_000) return `${(bytes / 1_000).toFixed(1)} KB`
	return `${bytes}b`
}

const describeAction = (rule: NetMockRule): string => {
	const action = rule.action
	if (action.kind === 'block') {
		return 'block'
	}
	if (action.kind === 'fail') {
		return `fail ${action.reason}`
	}
	if (action.kind === 'fulfill') {
		return `respond ${action.status}${describeBody(rule)}`
	}
	const parts: string[] = []
	if (action.setHeaders && action.setHeaders.length > 0) {
		parts.push(`set ${action.setHeaders.map((header) => header.name).join(', ')}`)
	}
	if (action.rewriteHost) {
		parts.push(`host → ${action.rewriteHost}`)
	}
	if (action.kind === 'response') {
		if (action.delayMs) {
			parts.push(`hold response ${formatDuration(action.delayMs)}`)
		}
		if (action.fail) {
			parts.push(`fail ${action.fail} after response`)
		}
		if (action.patchJson !== undefined) {
			parts.push('patch json')
		}
	}
	return parts.length > 0 ? `continue (${parts.join('; ')})` : 'continue'
}

const formatDuration = (ms: number): string => {
	if (ms % 60_000 === 0 && ms >= 60_000) {
		return `${ms / 60_000}m`
	}
	if (ms % 1_000 === 0 && ms >= 1_000) {
		return `${ms / 1_000}s`
	}
	return `${ms}ms`
}
