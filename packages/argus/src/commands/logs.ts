import type { LogCursorResponse, LogEpochResponse, LogsResponse } from '@vforsh/argus-core'
import { defineReadCommand, defineWatcherCommand, type WatcherRequestPlan } from '../cli/defineWatcherCommand.js'
import { formatLogEvent } from '../output/format.js'
import type { Output } from '../output/io.js'
import { previewLogEvent } from '../output/preview.js'
import { pipedRowTail } from '../output/outputScope.js'
import { parseOutputShaping, shapeJsonRecords, writeHumanRecords, type OutputShaping, type OutputShapingOptions } from '../output/projection.js'
import { appendAfterLimitParams, appendLogFilterParams, appendSinceParam } from '../watchers/queryParams.js'

/** Options for the logs command. */
export type LogsOptions = OutputShapingOptions & {
	raw?: boolean
	json?: boolean
	jsonFull?: boolean
	levels?: string
	match?: string[]
	ignoreCase?: boolean
	caseSensitive?: boolean
	source?: string
	since?: string
	after?: string
	sinceEpoch?: string
	limit?: string
	/** Newest N events (`--limit` keeps the oldest N). */
	tail?: string
}

/** Options for reading the current watcher log cursor. */
export type LogCursorOptions = { json?: boolean }

/** Options for starting an opaque watcher log epoch. */
export type LogEpochOptions = { json?: boolean }

/** Return a baseline cursor without downloading buffered logs. */
export const runLogCursor = defineWatcherCommand<LogCursorOptions, LogCursorResponse>({
	build: () => ({ path: '/logs/cursor', timeoutMs: 5_000 }),
	formatHuman: (response, { output }) => output.writeHuman(response.cursor),
})

/** Return an opaque log epoch without downloading buffered logs. */
export const runLogEpoch = defineWatcherCommand<LogEpochOptions, LogEpochResponse>({
	build: () => ({ path: '/logs/epoch', timeoutMs: 5_000 }),
	formatHuman: (response, { output }) => output.writeHuman(response.epoch),
})

/** Execute the logs command for a watcher id. */
export const runLogs = defineReadCommand<LogsOptions, LogsResponse, unknown, [], OutputShaping>({
	isJson: (options) => options.jsonFull === true,
	build: (_args, options, output) => buildLogsPlan(options, output),
	formatJson: (response, { options, meta }) => {
		const events = options.jsonFull ? response.events : response.events.map((event) => previewLogEvent(event))
		return shapeJsonRecords(events, 'events', meta)
	},
	formatHuman: (response, { output, watcher, meta, options }) => {
		const bounded = [options.limit, options.tail, options.after, options.since, options.sinceEpoch].some((value) => value != null) || meta.maxChars !== undefined
		writeHumanRecords(response.events, meta, (event) => formatLogEvent(event, { includeTimestamps: watcher.includeTimestamps }), output, pipedRowTail(bounded))
	},
})

const buildLogsPlan = (options: LogsOptions, output: Output): WatcherRequestPlan<OutputShaping> | null => {
	const shaping = parseOutputShaping(options, output)
	if (!shaping) return null

	const params = new URLSearchParams()
	appendAfterLimitParams(params, options)
	const filters = appendLogFilterParams(params, options)
	if (filters.error) {
		output.writeWarn(filters.error)
		process.exitCode = 2
		return null
	}
	const since = appendSinceParam(params, options.since)
	if (since.error) {
		output.writeWarn(since.error)
		process.exitCode = 2
		return null
	}

	return {
		path: '/logs',
		query: params,
		timeoutMs: 5_000,
		meta: shaping,
	}
}
