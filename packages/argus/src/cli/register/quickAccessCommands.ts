import type { Command } from 'commander'
import type { ArgusCommandDefinition } from '../defineCommand.js'
import { gotoCommand, pageUrlCommand } from './pageCommands.js'
import { watcherStopCommand } from './watcherCommands.js'
import { isCliProvided, resolveOptionsWithConfig } from '../../config/configContext.js'
import { mergeChromeStartOptionsWithConfig, mergeWatcherStartOptionsWithConfig } from '../../config/mergeConfig.js'
import { actionOptions, jsonOption, labelFilterOption, watcherLifecycleOptions } from './sharedOptions.js'
import { usageError } from '../validation.js'
import { lazyAction } from '../lazyAction.js'

const runList = lazyAction(() => import('../../commands/list.js').then((mod) => mod.runList))
const runStart = lazyAction(() => import('../../commands/start.js').then((mod) => mod.runStart))
const runDoctor = lazyAction(() => import('../../commands/doctor.js').then((mod) => mod.runDoctor))
const runReload = lazyAction(() => import('../../commands/reload.js').then((mod) => mod.runReload))

export const quickAccessCommands: readonly ArgusCommandDefinition[] = [
	{
		name: 'list',
		alias: 'ls',
		description: 'List watchers: id · state · title · age (--verbose adds cwd, URLs, Chrome instances, version skew)',
		options: [
			jsonOption,
			{ flags: '-v, --verbose', description: 'Full table: host:port, match rules, cwd, target URLs, Chrome instances, version skew' },
			{ flags: '--by-cwd <substring>', description: 'Filter watchers by working directory substring' },
			labelFilterOption,
			{ flags: '--quiet', description: 'Omit watcher version-skew markers and summary (also ARGUS_NO_VERSION_WARNINGS=1)' },
		],
		examples: [
			'argus list',
			'argus ls',
			'argus list --verbose',
			'argus list --json',
			'argus list --by-cwd my-project',
			'argus list --label session=abc',
			'argus list --quiet',
		],
		action: async (options) => {
			await runList(options)
		},
	},
	{
		name: 'start',
		alias: 'up',
		description: 'Launch Chrome and attach a watcher in one command',
		options: [
			{ flags: '--id <watcherId>', description: 'Watcher id (fails with watcher_id_taken if a live watcher holds it)', required: true },
			{ flags: '--url <url>', description: 'URL to open in Chrome and match for the watcher' },
			{
				flags: '--auth-from <watcherId>',
				description: 'Clone auth state from another watcher into a fresh temp Chrome session before attaching',
			},
			{
				flags: '--profile <type>',
				description: 'Chrome profile mode: temp, default-full, default-medium, or default-lite (default: default-lite)',
			},
			{ flags: '--dev-tools', description: 'Open DevTools for new tabs' },
			{ flags: '--headless', description: 'Run Chrome in headless mode' },
			{ flags: '--detach', description: 'Return once attached; keep Chrome and watcher running in the background' },
			{ flags: '--width <pixels>', description: 'Viewport width in CSS pixels (headless default: 1280)' },
			{ flags: '--height <pixels>', description: 'Viewport height in CSS pixels (headless default: 900)' },
			{ flags: '--dpr <number>', description: 'Device pixel ratio (default: 1 when setting a viewport)' },
			{ flags: '--user-agent <value>', description: 'Startup user agent: regular-chrome or an exact literal value' },
			{ flags: '--no-mute', description: 'Allow audio playback (Chrome is muted by default)' },
			{ flags: '--type <type>', description: 'Filter by target type (e.g., page, iframe, worker)' },
			{ flags: '--origin <origin>', description: 'Match against URL origin only (protocol + host + port)' },
			{ flags: '--target <targetId>', description: 'Connect to a specific target by its Chrome target ID' },
			{ flags: '--parent <pattern>', description: 'Filter by parent target URL pattern' },
			{
				flags: '--visibility <policy>',
				description: 'Hold the page shown once attached: foreground (may raise its window) or background (never activates it)',
			},
			{ flags: '--no-page-indicator', description: 'Disable the in-page watcher indicator' },
			{ flags: '--inject <path>', description: 'Path to JavaScript file to inject on watcher attach' },
			{ flags: '--artifacts <dir>', description: 'Artifacts base directory' },
			...watcherLifecycleOptions,
			{ flags: '--config <path>', description: 'Path to Argus config file' },
			jsonOption,
		],
		examples: [
			'argus start --id app --url localhost:3000',
			'argus start --id app --url localhost:3000 --headless --profile temp --detach --owner-pid $PPID --idle-exit 15m --label session=abc',
			'argus up --id app --url localhost:3000',
			'argus start --id app --auth-from extension-2',
			'argus start --id app --auth-from extension-2 --url https://target.app/',
			'argus start --id app --url localhost:3000 --dev-tools',
			'argus start --id app --url localhost:3000 --profile temp',
			'argus start --id app --type page --headless',
			'argus start --id game --url localhost:3000 --headless --profile temp --detach --width 900 --height 1250 --dpr 2 --json',
			'argus start --id app --url https://example.com --headless --user-agent regular-chrome',
			'argus start --id app --url localhost:3000 --no-mute',
			'argus start --id game --url localhost:3000 --headless --profile temp --detach --visibility foreground',
			'argus start --id app --url localhost:3000 --inject ./debug.js',
			'argus start --id app --url localhost:3000 --json',
		],
		action: async (options, command) => {
			const { config: configPath, inject, ...rest } = options
			const cliOptions = {
				...rest,
				inject: inject ? { file: inject } : undefined,
			}
			if (!normalizeStartAuthOptions(command, cliOptions)) {
				return
			}
			const merged = resolveOptionsWithConfig(command, cliOptions, configPath, (options, sources, config) => {
				const withChrome = mergeChromeStartOptionsWithConfig(options, sources, config)
				return withChrome ? mergeWatcherStartOptionsWithConfig(withChrome, sources, config) : null
			})
			if (!merged) return

			await runStart(applyStartAuthOverrides(command, merged))
		},
	},
	{
		name: 'doctor',
		description: 'Run environment diagnostics for Argus',
		options: [jsonOption],
		examples: ['argus doctor', 'argus doctor --json'],
		action: async (options) => {
			await runDoctor(options)
		},
	},
	{
		name: 'reload',
		description:
			'Reload the page attached to a watcher. A selected extension iframe stays selected; --until polls inside it once the host page re-creates it',
		arguments: [{ flags: '[id]', description: 'Watcher id to reload' }],
		options: [
			{ flags: '--ignore-cache', description: 'Bypass browser cache' },
			{ flags: '--timeout <duration>', description: 'Budget for the reload request itself (default 60s); --until-timeout starts after it returns' },
			...actionOptions,
			jsonOption,
		],
		examples: [
			'argus reload app',
			'argus reload app --ignore-cache',
			'argus reload app --timeout 2m',
			'argus reload app --json',
			'argus reload app --until "typeof window.app !== \'undefined\'" --until-timeout 60s',
			// Extension watcher with an iframe selected: polls inside the re-created iframe, not the host page.
			'argus reload app --until "window.app?.ready" --until-timeout 60s',
		],
		action: async (id, options) => {
			await runReload(id, options)
		},
	},
	// The only navigation command that also lives at the top level, mirroring `reload` <-> `page reload`.
	// `back`/`forward` stay under `page` so the top level does not grow a verb per CDP command.
	{ ...gotoCommand, examples: (gotoCommand.examples ?? []).map((example) => example.replace('argus page goto', 'argus goto')) },
	// Hidden spellings agents keep typing (`argus stop app`, `argus url app`): they work, but stay out of
	// `argus --help` so the documented top level does not grow. Aliases are dropped: `argus kill`/`detach` were never guessed.
	{ ...watcherStopCommand, alias: undefined, aliases: undefined, hidden: true },
	{ ...pageUrlCommand, hidden: true },
]

const normalizeStartAuthOptions = (command: Command, options: { json?: boolean; authFrom?: string; profile?: string }): boolean => {
	if (!options.authFrom) {
		return true
	}

	if (isCliProvided(command, 'profile')) {
		if (options.profile && options.profile !== 'temp') {
			return usageError(options, 'Cannot combine --auth-from with a copied Chrome profile. Use --profile temp or omit --profile.')
		}
		return true
	}

	options.profile = undefined
	return true
}

const applyStartAuthOverrides = <T extends { authFrom?: string; profile?: string; url?: string }>(command: Command, options: T): T => {
	if (!options.authFrom) {
		return options
	}

	options.profile = 'temp'
	if (!isCliProvided(command, 'url')) {
		options.url = undefined
	}
	return options
}
