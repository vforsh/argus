import type { ArgusCommandOption } from '../defineCommand.js'
import { usageError } from '../validation.js'

/** Hidden `--viewport <WxH>`: the spelling agents guess for `--width W --height H` (transcript audits). */
export const viewportFlagOption: ArgusCommandOption = { flags: '--viewport <WxH>', description: 'Shorthand for --width and --height (e.g. 1280x800)', hidden: true }

/**
 * Fold `--viewport WxH` into `width`/`height` before the command validates them.
 *
 * @returns `false` after a usage error (malformed value, or combined with `--width`/`--height`).
 */
export const foldViewportFlag = (options: { viewport?: string; width?: string; height?: string; json?: boolean }): boolean => {
	if (options.viewport == null) return true
	if (options.width != null || options.height != null) {
		return usageError(options, 'Use either --viewport <WxH> or --width/--height, not both.')
	}
	const match = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(options.viewport)
	if (!match) {
		return usageError(options, `Invalid --viewport '${options.viewport}': expected WIDTHxHEIGHT, e.g. --viewport 1280x800.`)
	}
	options.width = match[1]
	options.height = match[2]
	return true
}
