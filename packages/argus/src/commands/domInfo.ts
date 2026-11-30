import type { DomInfoResponse } from '@vforsh/argus-core'
import { formatDomInfo } from '../output/dom.js'
import { parsePositiveInt } from '../cli/parse.js'
import { defineReadCommand, type WatcherRequestPlan } from '../cli/defineWatcherCommand.js'
import { createOutput, type Output } from '../output/io.js'
import { requireElementTarget, writeNoElementFound } from './dom/shared.js'
import { runDomInfoRows, type DomInfoRowsOptions } from './domInfoRows.js'

/** Options for the dom info command. */
export type DomInfoOptions = {
	selector?: string
	ref?: string
	all?: boolean
	outerHtmlMax?: string
	text?: string
	json?: boolean
	/** First N matches only; implies `--all` (agents reach for it beside `--all`, as on `logs`/`net`). */
	limit?: string
}

/** Execute the dom info command for a watcher id: `--props`/`--pick` read compact rows, otherwise the fixed node shape. */
export const runDomInfo = async (id: string | undefined, options: DomInfoOptions & Omit<DomInfoRowsOptions, 'limit'>): Promise<void> => {
	const limit = parsePositiveInt(options.limit)
	if (options.limit !== undefined && limit === undefined) {
		createOutput(options).writeWarn('--limit must be a positive integer')
		process.exitCode = 2
		return
	}
	const limited = limit === undefined ? options : { ...options, all: true }
	if (options.props != null || options.pick != null) return runDomInfoRows(id, { ...limited, limit })
	return runDomInfoNodes(id, limit, limited)
}

const runDomInfoNodes = defineReadCommand<DomInfoOptions, DomInfoResponse, unknown, [limit: number | undefined]>({
	build: ([limit], options, output) => buildDomInfoPlan(options, limit, output),
	// The watcher caps the request; slicing again covers older watchers that ignore `limit`. `matches` stays the full count.
	formatJson: (response, { args: [limit] }) => ({ ...response, elements: response.elements.slice(0, limit) }),
	formatHuman: (response, { output, options, args: [limit] }) => {
		const target = { selector: options.selector, ref: options.ref }
		if (response.matches === 0) {
			writeNoElementFound(target.selector ?? target.ref!, output)
			return
		}

		output.writeHuman(formatDomInfo(response.elements.slice(0, limit)))
		if (limit !== undefined && response.matches > limit) output.writeWarn(`… ${response.matches - limit} more matches (raise --limit)`)
	},
})

const buildDomInfoPlan = (options: DomInfoOptions, limit: number | undefined, output: Output): WatcherRequestPlan | null => {
	const target = requireElementTarget({ selector: options.selector, ref: options.ref }, output)
	if (!target) {
		return null
	}

	const outerHtmlMaxChars = parsePositiveInt(options.outerHtmlMax)
	if (options.outerHtmlMax !== undefined && outerHtmlMaxChars === undefined) {
		output.writeWarn('--outer-html-max must be a positive integer')
		process.exitCode = 2
		return null
	}

	return {
		path: '/dom/info',
		method: 'POST',
		body: {
			selector: target.selector,
			ref: target.ref,
			all: options.all ?? false,
			outerHtmlMaxChars,
			text: options.text,
			limit,
		},
		timeoutMs: 30_000,
	}
}
