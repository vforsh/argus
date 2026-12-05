import type { ArgusCommandDefinition, ArgusCommandOption } from '../defineCommand.js'
import { collectMatch, usageError, validateCaseFlags, validateMatchOptions } from '../validation.js'
import { lazyAction } from '../lazyAction.js'
import { outputShapingOptions, readWaitOptions } from './sharedOptions.js'

const runLogCursor = lazyAction(() => import('../../commands/logs.js').then((mod) => mod.runLogCursor))
const runLogEpoch = lazyAction(() => import('../../commands/logs.js').then((mod) => mod.runLogEpoch))
const runLogs = lazyAction(() => import('../../commands/logs.js').then((mod) => mod.runLogs))
const runTail = lazyAction(() => import('../../commands/tail.js').then((mod) => mod.runTail))

const sharedFilterOptions: readonly ArgusCommandOption[] = [
	{ flags: '--raw', description: 'Read immediately with generated locations and value previews (no enrichment)' },
	{ flags: '--levels <levels>', description: 'Comma-separated log levels' },
	{ flags: '--match <regex>', description: 'Filter by regex (repeatable)', parser: collectMatch, defaultValue: [] },
	{ flags: '--ignore-case', description: 'Use case-insensitive regex matching' },
	{ flags: '--case-sensitive', description: 'Use case-sensitive regex matching' },
	{ flags: '--source <pattern>', description: 'Filter by source substring' },
	// Spellings agents guessed often enough to cost a retry each time; folded in by normalizeLogsAliases.
	{ flags: '--level <levels>', description: 'Alias for --levels', hidden: true },
	{ flags: '--grep <regex>', description: 'Alias for --match', hidden: true, parser: collectMatch, defaultValue: [] },
]

/** Fold the hidden alias spellings into the documented flags before validation reads them. */
const normalizeLogsAliases = (options: { levels?: string; level?: string; match?: string[]; grep?: string[] }): void => {
	if (options.levels == null && options.level != null) options.levels = options.level
	if (options.grep && options.grep.length > 0) options.match = [...(options.match ?? []), ...options.grep]
}

const validateLogsOptions = (options: {
	json?: boolean
	jsonFull?: boolean
	ignoreCase?: boolean
	caseSensitive?: boolean
	match?: string[]
	limit?: string
	tail?: string
}): boolean => {
	if (options.json && options.jsonFull) {
		return usageError(options, 'Cannot combine --json with --json-full.')
	}
	if (options.tail != null && options.limit != null) {
		return usageError(options, 'Cannot combine --tail with --limit: --tail <n> is the newest n events, --limit <n> the oldest n.')
	}
	return validateCaseFlags(options) && validateMatchOptions(options)
}

export const logsCommands: readonly ArgusCommandDefinition[] = [
	{
		name: 'logs',
		alias: 'log',
		description: 'Fetch recent logs from a watcher',
		arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
		options: [
			...sharedFilterOptions,
			{ flags: '--since <duration>', description: 'Filter by time window (e.g. 10m, 2h, 30s)' },
			{ flags: '--after <cursor>', description: 'Only return events after this opaque cursor' },
			{ flags: '--since-epoch <epoch>', description: 'Only return events after this opaque epoch' },
			{ flags: '--limit <count>', description: 'Maximum number of events, oldest first' },
			{ flags: '--tail <count>', description: 'Only the newest N events' },
			{ flags: '--json', description: 'Output bounded JSON preview for automation' },
			{ flags: '--json-full', description: 'Output full JSON (can be very large)' },
			...outputShapingOptions,
			...readWaitOptions,
		],
		examples: [
			'argus logs app',
			'argus logs app --after "$c" --levels error --settle',
			'argus logs app --since 10m --levels error,warning',
			'argus logs app --tail 20 --levels error',
			'argus logs app --json',
			'argus logs app --json-full',
			'argus logs app --json --fields level,text,source --max-chars 4000',
		],
		action: async (id, options) => {
			normalizeLogsAliases(options)
			if (!validateLogsOptions(options)) return
			await runLogs(id, options)
		},
		subcommands: [
			{
				name: 'epoch',
				description: 'Return an opaque watcher-session log epoch without downloading events',
				arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
				options: [{ flags: '--json', description: 'Output one JSON document for automation' }],
				examples: ['argus logs epoch app', 'argus logs epoch app --json'],
				action: async (id, options) => {
					await runLogEpoch(id, options)
				},
			},
			{
				name: 'cursor',
				description: 'Return the current log cursor without downloading events',
				arguments: [{ flags: '[id]', description: 'Watcher id to query' }],
				options: [{ flags: '--json', description: 'Output one JSON document for automation' }],
				examples: ['argus logs cursor app', 'argus logs cursor app --json'],
				action: async (id, options) => {
					await runLogCursor(id, options)
				},
			},
			{
				name: 'tail',
				description: 'Stream logs via long-polling',
				arguments: [{ flags: '[id]', description: 'Watcher id to follow' }],
				options: [
					...sharedFilterOptions,
					{ flags: '--after <cursor>', description: 'Start after this opaque cursor' },
					{ flags: '--since-epoch <epoch>', description: 'Start after this opaque epoch' },
					{ flags: '--limit <count>', description: 'Maximum number of events per poll' },
					{ flags: '--timeout <ms>', description: 'Long-poll timeout in milliseconds' },
					{ flags: '--json', description: 'Output bounded newline-delimited JSON events' },
					{ flags: '--json-full', description: 'Output full newline-delimited JSON events (can be very large)' },
				],
				examples: [
					'argus logs tail app',
					'argus logs tail app --levels error',
					'argus logs tail app --json',
					'argus logs tail app --json-full',
				],
				action: async (id, options) => {
					const resolvedOptions = options
					normalizeLogsAliases(resolvedOptions)
					if (!validateLogsOptions(resolvedOptions)) return
					await runTail(id, resolvedOptions)
				},
			},
		],
	},
]
