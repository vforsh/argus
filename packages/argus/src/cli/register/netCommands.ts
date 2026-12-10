import type { ArgusCommandDefinition, ArgusCommandOption } from '../defineCommand.js'
import { collectMatch, collectValues } from '../validation.js'
import { jsonOption, outputShapingOptions, readWaitOptions } from './sharedOptions.js'
import { lazyAction } from '../lazyAction.js'

const runNetCacheClear = lazyAction(() => import('../../commands/netCacheClear.js').then((mod) => mod.runNetCacheClear))
const runNetClear = lazyAction(() => import('../../commands/netClear.js').then((mod) => mod.runNetClear))
const runNetExport = lazyAction(() => import('../../commands/netExport.js').then((mod) => mod.runNetExport))
const runNetInspect = lazyAction(() => import('../../commands/netInspect.js').then((mod) => mod.runNetInspect))
const runNet = lazyAction(() => import('../../commands/net.js').then((mod) => mod.runNet))
const runNetBody = lazyAction(() => import('../../commands/netBody.js').then((mod) => mod.runNetBody))
const runNetShow = lazyAction(() => import('../../commands/netShow.js').then((mod) => mod.runNetShow))
const runNetSummary = lazyAction(() => import('../../commands/netSummary.js').then((mod) => mod.runNetSummary))
const runNetSse = lazyAction(() => import('../../commands/netSse.js').then((mod) => mod.runNetSse))
const runNetTail = lazyAction(() => import('../../commands/netTail.js').then((mod) => mod.runNetTail))
const runNetWatch = lazyAction(() => import('../../commands/netWatch.js').then((mod) => mod.runNetWatch))
const runNetMockAdd = lazyAction(() => import('../../commands/netMock.js').then((mod) => mod.runNetMockAdd))
const runNetMockClear = lazyAction(() => import('../../commands/netMock.js').then((mod) => mod.runNetMockClear))
const runNetMockList = lazyAction(() => import('../../commands/netMock.js').then((mod) => mod.runNetMockList))
const runNetMockRemove = lazyAction(() => import('../../commands/netMock.js').then((mod) => mod.runNetMockRemove))
const runNetWebSocket = lazyAction(() => import('../../commands/netWebSocket.js').then((mod) => mod.runNetWebSocket))
const runNetWebSocketShow = lazyAction(() => import('../../commands/netWebSocket.js').then((mod) => mod.runNetWebSocketShow))
const runNetWebSocketFrames = lazyAction(() => import('../../commands/netWebSocket.js').then((mod) => mod.runNetWebSocketFrames))
const runNetWebSocketTail = lazyAction(() => import('../../commands/netWebSocket.js').then((mod) => mod.runNetWebSocketTail))

const RELOAD_SELECTED_SCOPE_NOTE = '\n\nNote:\n  --reload does not support --scope selected or --frame selected.\n'

const netFilterOptions = (input: { includeSince?: boolean; includeGrep?: boolean } = {}): ArgusCommandOption[] => {
	const options: ArgusCommandOption[] = []
	if (input.includeSince) {
		options.push({ flags: '--since <duration>', description: 'Filter by time window (e.g. 10m, 2h, 30s)' })
	}
	if (input.includeGrep !== false) {
		options.push({ flags: '--grep <substring>', description: 'Substring match over redacted URLs' })
	}
	options.push(
		{ flags: '--host <host>', description: 'Only include requests to host (repeatable)', parser: collectValues, defaultValue: [] },
		{ flags: '--method <method>', description: 'Only include HTTP method (repeatable)', parser: collectValues, defaultValue: [] },
		{
			flags: '--status <status>',
			description: 'Only include HTTP status or class like 2xx (repeatable)',
			parser: collectValues,
			defaultValue: [],
		},
		{ flags: '--resource-type <type>', description: 'Only include resource type (repeatable)', parser: collectValues, defaultValue: [] },
		{ flags: '--mime <mime>', description: 'Only include MIME type prefix (repeatable)', parser: collectValues, defaultValue: [] },
		{
			flags: '--scope <scope>',
			description: 'selected|page|tab (default: selected when an extension watcher has an iframe selected, else tab)',
		},
		{ flags: '--frame <id>', description: 'Only include a frame id, or the special values selected/page' },
		{ flags: '--first-party', description: 'Only include first-party requests' },
		{ flags: '--third-party', description: 'Only include third-party requests' },
		{ flags: '--failed-only', description: 'Only include failed requests' },
		{ flags: '--slow-over <duration>', description: 'Only include requests slower than this threshold' },
		{ flags: '--large-over <size>', description: 'Only include requests larger than this threshold (for example 100kb, 2mb)' },
		{ flags: '--ignore-host <host>', description: 'Ignore requests to host (repeatable)', parser: collectValues, defaultValue: [] },
		{
			flags: '--ignore-pattern <substring>',
			description: 'Ignore requests whose URL contains substring (repeatable)',
			parser: collectValues,
			defaultValue: [],
		},
	)
	return options
}

const netSettleOptions = (description: string): ArgusCommandOption[] => [
	{ flags: '--settle <duration>', description: `${description} (e.g. 3s, 500ms)` },
	{ flags: '--settle-after <expression>', description: 'Wait for this JS expression to become truthy before the quiet window can start' },
	{ flags: '--settle-after-interval <duration>', description: 'Polling interval for --settle-after (default: 250ms)' },
]

/** Filters shared by `net ws frames` and `net ws tail`. */
const webSocketFrameOptions: readonly ArgusCommandOption[] = [
	{ flags: '--socket <socket>', description: 'Only this socket: Argus connection id (from `net ws`) or raw CDP requestId' },
	{ flags: '--direction <dir>', description: 'Only sent or received frames (aliases: out, in)' },
	{ flags: '--grep <substring>', description: 'Only sockets whose URL contains substring' },
	{
		flags: '--match <regex>',
		description: 'Payload regex, repeatable (any matches); binary payloads match as base64',
		parser: collectMatch,
		defaultValue: [],
	},
	{ flags: '--case-sensitive', description: 'Case-sensitive --match (default: insensitive)' },
	{ flags: '--since <duration>', description: 'Only frames from this time window (e.g. 30s, 5m)' },
	{ flags: '--after <id>', description: 'Only frames after this frame id' },
	{ flags: '--limit <count>', description: 'Maximum number of frames (per poll for tail)' },
	{ flags: '--max-chars <n>', description: 'Cut each payload to N characters (marked truncated); text as-is, binary as base64' },
]

const netMockCommand: ArgusCommandDefinition = {
	name: 'mock',
	description: 'Intercept matching requests: block, fail with a network error, stub the response, delay, or rewrite',
	subcommands: [
		{
			name: 'add',
			description: 'Add a mock rule (first match wins, rules persist until removed)',
			arguments: [{ flags: '[id]', description: 'Watcher id' }],
			options: [
				{ flags: '--url <pattern>', description: 'URL wildcard pattern; substring match when it contains no *' },
				{ flags: '--method <method>', description: 'Only match this HTTP method' },
				{ flags: '--resource-type <type>', description: 'Only match this CDP resource type (Fetch, XHR, Document, ...)' },
				{
					flags: '--scope <scope>',
					description: 'page|selected (default: selected when the watcher has an iframe selected, else page)',
				},
				{ flags: '--frame <frame>', description: 'Alias for --scope; accepts page or selected' },
				{ flags: '--block', description: 'Abort matching requests as BlockedByClient' },
				{ flags: '--fail <reason>', description: 'Abort with a network error (TimedOut, ConnectionRefused, ...)' },
				{ flags: '--status <code>', description: 'Stub a response with this HTTP status (default 200 when a body is given)' },
				{ flags: '--body <value>', description: 'Stub response body (inline string, or - for stdin)' },
				{
					flags: '--body-file <path>',
					description: 'Stub response body from file (up to 128 MB; the watcher reads it once when the rule is added)',
				},
				{
					flags: '--header <header>',
					description: 'Stub response header "Name: value" (repeatable)',
					parser: collectValues,
					defaultValue: [],
				},
				{
					flags: '--set-header <header>',
					description: 'Override a request header "Name: value" before sending (repeatable)',
					parser: collectValues,
					defaultValue: [],
				},
				{ flags: '--rewrite-host <host>', description: 'Rewrite the request URL host (or origin when the value contains ://)' },
				{ flags: '--delay <duration>', description: 'Delay before the action executes (e.g. 2s, 500ms)' },
				{ flags: '--delay-response <duration>', description: 'Forward the request, then hold the real response before delivering it' },
				{
					flags: '--fail-after-response <reason>',
					description: 'Forward the request, then abort toward the page once the server answered (lost response)',
				},
				{ flags: '--patch-json <json>', description: 'JSON merge patch (RFC 7396) for the real JSON response body (inline, or - for stdin)' },
				{ flags: '--patch-json-file <path>', description: 'JSON merge patch for the real response body, from file' },
				{ flags: '--times <count>', description: 'Apply the rule at most N times, then let requests through' },
				jsonOption,
			],
			examples: [
				'argus net mock add app --url "*/analytics/*" --block',
				'argus net mock add app --url "*/api/save" --fail ConnectionRefused --times 1',
				'argus net mock add app --url "*/api/config" --status 200 --body-file ./fixtures/config.json',
				'argus net mock add extension --scope selected --url "*/api/config" --status 200 --body-file ./fixtures/config.json',
				`argus net mock add app --url "*/game/init" --status 500 --body '{"error":"maintenance"}'`,
				'argus net mock add app --url "*/api/*" --delay 2s --method POST',
				'argus net mock add app --url "cdn.prod.com" --rewrite-host localhost:3000',
				'argus net mock add app --url "*/api/purchase" --fail-after-response ConnectionReset --times 1',
				'argus net mock add app --url "*/api/state" --delay-response 3s',
				`argus net mock add app --url "*/api/profile" --patch-json '{"error":{"code":"AUTH_EXPIRED"},"data":null}'`,
			],
			action: async (id, options) => {
				await runNetMockAdd(id, options)
			},
		},
		{
			name: 'ls',
			alias: 'list',
			description: 'List mock rules with hit counts',
			arguments: [{ flags: '[id]', description: 'Watcher id' }],
			options: [jsonOption],
			examples: ['argus net mock ls app', 'argus net mock ls app --json'],
			action: async (id, options) => {
				await runNetMockList(id, options)
			},
		},
		{
			name: 'rm',
			alias: 'remove',
			description: 'Remove one mock rule',
			arguments: [
				{ flags: '<rule>', description: 'Rule id (see `argus net mock ls`)' },
				{ flags: '[id]', description: 'Watcher id' },
			],
			options: [jsonOption],
			examples: ['argus net mock rm 2 app', 'argus net mock rm 2 app --json'],
			action: async (rule, id, options) => {
				await runNetMockRemove(id, rule, options)
			},
		},
		{
			name: 'clear',
			description: 'Remove all mock rules and disable interception',
			arguments: [{ flags: '[id]', description: 'Watcher id' }],
			options: [jsonOption],
			examples: ['argus net mock clear app', 'argus net mock clear app --json'],
			action: async (id, options) => {
				await runNetMockClear(id, options)
			},
		},
	],
}

const netCacheCommand: ArgusCommandDefinition = {
	name: 'cache',
	description: 'Browser HTTP cache (one-shot clear; use `throttle net set --no-cache` to keep cache disabled)',
	subcommands: [
		{
			name: 'clear',
			description: 'Clear the browser HTTP cache, so the next load is cold (whole browser profile, not just this page)',
			arguments: [{ flags: '[id]', description: 'Watcher id' }],
			options: [jsonOption],
			examples: ['argus net cache clear app', 'argus net cache clear app && argus reload app', 'argus net cache clear app --json'],
			action: async (id, options) => {
				await runNetCacheClear(id, options)
			},
		},
	],
}

export const netCommands: readonly ArgusCommandDefinition[] = [
	{
		name: 'net',
		alias: 'network',
		description: 'Fetch recent network request summaries from a watcher',
		arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
		options: [
			{ flags: '--after <id>', description: 'Only return requests after this id' },
			{ flags: '--limit <count>', description: 'Maximum number of requests, oldest first' },
			{ flags: '--tail <count>', description: 'Only the newest N requests' },
			...netFilterOptions({ includeSince: true }),
			jsonOption,
			...outputShapingOptions,
			...readWaitOptions,
		],
		examples: [
			'argus net app --since 5m',
			'argus net app --tail 20 --failed-only',
			'argus net app --after 120 --settle',
			'argus net app --grep api',
			'argus net app --ignore-host mc.yandex.ru',
			'argus net app --json',
			'argus net app --json --fields id,method,url,status --max-chars 4000',
		],
		action: async (id, options) => {
			await runNet(id, options)
		},
		subcommands: [
			{
				name: 'tail',
				description: 'Tail network request summaries via long-polling',
				arguments: [{ flags: '[id]', description: 'Watcher id to follow' }],
				options: [
					{ flags: '--after <id>', description: 'Start after this request id' },
					{ flags: '--limit <count>', description: 'Maximum number of requests per poll' },
					{ flags: '--timeout <ms>', description: 'Long-poll timeout in milliseconds' },
					...netFilterOptions({ includeSince: true }),
					{ flags: '--json', description: 'Output newline-delimited JSON requests' },
				],
				examples: [
					'argus net tail app',
					'argus net tail app --grep api',
					'argus net tail app --ignore-host mc.yandex.ru',
					'argus net tail app --json',
				],
				action: async (id, options) => {
					await runNetTail(id, options)
				},
			},
			{
				name: 'clear',
				description: 'Clear buffered network requests for a watcher',
				arguments: [{ flags: '[id]', description: 'Watcher id to clear' }],
				options: [jsonOption],
				examples: ['argus net clear app', 'argus net clear app --json'],
				action: async (id, options) => {
					await runNetClear(id, options)
				},
			},
			{
				name: 'watch',
				description: 'Optionally clear/reload, then wait until network activity settles',
				arguments: [{ flags: '[id]', description: 'Watcher id to watch' }],
				options: [
					{ flags: '--reload', description: 'Reload the attached page before watching' },
					{ flags: '--ignore-cache', description: 'Bypass browser cache when used with --reload' },
					{ flags: '--max-timeout <duration>', description: 'Stop after this total watch duration even if the page stays chatty' },
					{ flags: '--no-clear', description: 'Keep the existing buffer instead of starting fresh' },
					...netSettleOptions('Quiet window before finishing'),
					...netFilterOptions(),
					jsonOption,
				],
				configure: (command) => {
					command.addHelpText(
						'after',
						`\nExamples:\n  $ argus net watch app --reload --settle 3s\n  $ argus net watch app --reload --settle-after "window.appReady" --settle 2s\n  $ argus net watch app --reload --ignore-host mc.yandex.ru\n  $ argus net watch app --max-timeout 30s --json${RELOAD_SELECTED_SCOPE_NOTE}`,
					)
				},
				action: async (id, options) => {
					await runNetWatch(id, options)
				},
			},
			{
				name: 'export',
				description: 'Export buffered network requests in a portable format',
				arguments: [{ flags: '[id]', description: 'Watcher id to export' }],
				options: [
					{ flags: '--format <format>', description: 'Export format (currently: har)', defaultValue: 'har' },
					{ flags: '--out <path>', description: 'Write the exported file to this path' },
					{ flags: '--reload', description: 'Reload the attached page before exporting' },
					{ flags: '--ignore-cache', description: 'Bypass browser cache when used with --reload' },
					{ flags: '--max-timeout <duration>', description: 'Stop reload capture after this total duration even if the page stays chatty' },
					{ flags: '--no-clear', description: 'Keep the existing buffer instead of starting fresh when used with --reload' },
					...netSettleOptions('Quiet window before finishing reload capture'),
					...netFilterOptions({ includeSince: true }),
					{ flags: '--json', description: 'Output JSON metadata for automation' },
				],
				configure: (command) => {
					command.addHelpText(
						'after',
						`\nExamples:\n  $ argus net export app --out boot.har\n  $ argus net export app --reload --settle 3s --out boot.har\n  $ argus net export app --reload --settle-after "window.appReady" --settle 2s --out boot.har\n  $ argus net export app --format har --first-party --out boot.har --json${RELOAD_SELECTED_SCOPE_NOTE}`,
					)
				},
				action: async (id, options) => {
					await runNetExport(id, options)
				},
			},
			{
				name: 'show',
				description: 'Show detailed information for one buffered request',
				arguments: [
					{ flags: '<request>', description: 'Argus request id or raw CDP requestId' },
					{ flags: '[id]', description: 'Watcher id to query' },
				],
				options: [jsonOption],
				examples: ['argus net show 42 app', 'argus net show 90829.507 extension --json'],
				action: async (request, id, options) => {
					await runNetShow(id, request, options)
				},
			},
			{
				name: 'body',
				description: 'Print one buffered request or response body',
				arguments: [
					{ flags: '<request>', description: 'Argus request id or raw CDP requestId' },
					{ flags: '[id]', description: 'Watcher id to query' },
				],
				options: [
					{ flags: '--request', description: 'Return the request body instead of the response body' },
					{ flags: '--json', description: 'Output JSON metadata for automation' },
				],
				examples: ['argus net body 42 app', 'argus net body 42 app --request', 'argus net body 90829.507 extension --json'],
				action: async (request, id, options) => {
					await runNetBody(id, request, options)
				},
			},
			{
				name: 'inspect',
				description: 'Clear/reload, wait for network quiet, then inspect the newest matching request',
				arguments: [
					{ flags: '<pattern>', description: 'Substring match over redacted URLs; newest match wins' },
					{ flags: '[id]', description: 'Watcher id to inspect' },
				],
				options: [
					{ flags: '--reload', description: 'Reload the attached page before inspecting (default)' },
					{ flags: '--ignore-cache', description: 'Bypass browser cache during reload' },
					{ flags: '--max-timeout <duration>', description: 'Stop after this total capture duration even if the page stays chatty' },
					{ flags: '--no-clear', description: 'Keep the existing buffer instead of starting fresh' },
					{ flags: '--request', description: 'Include the request body' },
					{ flags: '--response', description: 'Include the response body' },
					...netSettleOptions('Quiet window before finishing capture'),
					...netFilterOptions({ includeSince: false, includeGrep: false }),
					{ flags: '--json', description: 'Output JSON metadata for automation' },
				],
				examples: [
					'argus net inspect game/init extension --reload',
					'argus net inspect game/init extension --reload --request --response',
					'argus net inspect /api/post app --settle-after "window.appReady" --settle 400ms --json',
				],
				action: async (pattern, id, options) => {
					await runNetInspect(id, pattern, options)
				},
			},
			{
				name: 'summary',
				description: 'Summarize buffered network requests',
				arguments: [{ flags: '[id]', description: 'Watcher id to summarize' }],
				options: [...netFilterOptions({ includeSince: true }), jsonOption],
				examples: ['argus net summary app', 'argus net summary app --ignore-host mc.yandex.ru', 'argus net summary app --json'],
				action: async (id, options) => {
					await runNetSummary(id, options)
				},
			},
			{
				name: 'ws',
				description: 'List WebSocket connections captured by a watcher',
				arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
				options: [
					{ flags: '--after <id>', description: 'Only return connections after this id' },
					{ flags: '--limit <count>', description: 'Maximum number of connections' },
					...netFilterOptions({ includeSince: true }),
					jsonOption,
				],
				examples: [
					'argus net ws app',
					'argus net ws app --grep socket',
					'argus net ws app --json',
					'argus net ws show 1 app',
					'argus net ws frames app --socket 1',
					'argus net ws tail app --direction sent',
				],
				action: async (id, options) => {
					await runNetWebSocket(id, options)
				},
				subcommands: [
					{
						name: 'show',
						description: 'Show detailed information for one WebSocket connection',
						arguments: [
							{ flags: '<connection>', description: 'Argus WebSocket connection id or raw CDP requestId' },
							{ flags: '[id]', description: 'Watcher id to query' },
						],
						options: [jsonOption],
						examples: ['argus net ws show 1 app', 'argus net ws show 90829.42 app --json'],
						action: async (connection, id, options) => {
							await runNetWebSocketShow(id, connection, options)
						},
					},
					{
						name: 'frames',
						description: 'Read buffered WebSocket frames: direction, time, opcode, size, payload',
						arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
						options: [...webSocketFrameOptions, jsonOption],
						examples: [
							'argus net ws frames app',
							'argus net ws frames app --socket 1 --direction sent',
							'argus net ws frames app --grep usedesk --match "message" --since 2m',
							'argus net ws frames app --json --fields id,direction,payload --max-chars 300',
						],
						action: async (id, options) => {
							await runNetWebSocketFrames(id, options)
						},
					},
					{
						name: 'tail',
						description: 'Follow new WebSocket frames via long-polling (starts at the newest frame unless --after/--since)',
						arguments: [{ flags: '[id]', description: 'Watcher id to follow' }],
						options: [
							...webSocketFrameOptions,
							{ flags: '--timeout <ms>', description: 'Long-poll timeout in milliseconds' },
							{ flags: '--json', description: 'Output newline-delimited JSON frames' },
						],
						examples: ['argus net ws tail app', 'argus net ws tail app --socket 1 --json', 'argus net ws tail app --match "typing" --max-chars 200'],
						action: async (id, options) => {
							await runNetWebSocketTail(id, options)
						},
					},
				],
			},
			netMockCommand,
			netCacheCommand,
			{
				name: 'sse',
				description: 'List SSE/EventSource streams captured by a watcher',
				arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
				options: [
					{ flags: '--after <id>', description: 'Only return streams after this id' },
					{ flags: '--limit <count>', description: 'Maximum number of streams' },
					...netFilterOptions({ includeSince: true }),
					jsonOption,
				],
				examples: ['argus net sse app', 'argus net sse app --mime text/event-stream', 'argus net sse app --json'],
				action: async (id, options) => {
					await runNetSse(id, options)
				},
			},
		],
	},
]
