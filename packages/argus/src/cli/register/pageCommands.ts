import type { ArgusCommandDefinition } from '../defineCommand.js'
import { listPresetNames } from '../../emulation/devices.js'
import { collectParam, usageError } from '../validation.js'
import { actionOptions, jsonOption } from './sharedOptions.js'
import { lazyAction } from '../lazyAction.js'
import { foldViewportFlag, viewportFlagOption } from './viewportFlag.js'

const runChromeTargets = lazyAction(() => import('../../commands/chrome.js').then((mod) => mod.runChromeTargets))
const runChromeOpen = lazyAction(() => import('../../commands/chrome.js').then((mod) => mod.runChromeOpen))
const runChromeActivate = lazyAction(() => import('../../commands/chrome.js').then((mod) => mod.runChromeActivate))
const runChromeClose = lazyAction(() => import('../../commands/chrome.js').then((mod) => mod.runChromeClose))
const runPageReload = lazyAction(() => import('../../commands/page.js').then((mod) => mod.runPageReload))
const runPageEmulationSet = lazyAction(() => import('../../commands/pageEmulation.js').then((mod) => mod.runPageEmulationSet))
const runPageEmulationClear = lazyAction(() => import('../../commands/pageEmulation.js').then((mod) => mod.runPageEmulationClear))
const runPageEmulationStatus = lazyAction(() => import('../../commands/pageEmulation.js').then((mod) => mod.runPageEmulationStatus))
const runPageBack = lazyAction(() => import('../../commands/pageNavigate.js').then((mod) => mod.runPageBack))
const runPageForward = lazyAction(() => import('../../commands/pageNavigate.js').then((mod) => mod.runPageForward))
const runPageGoto = lazyAction(() => import('../../commands/pageNavigate.js').then((mod) => mod.runPageGoto))
const runPageUrl = lazyAction(() => import('../../commands/pageUrl.js').then((mod) => mod.runPageUrl))
const runPageShow = lazyAction(() => import('../../commands/pageVisibility.js').then((mod) => mod.runPageShow))
const runPageHide = lazyAction(() => import('../../commands/pageVisibility.js').then((mod) => mod.runPageHide))
const runPageVisibilityStatus = lazyAction(() => import('../../commands/pageVisibility.js').then((mod) => mod.runPageVisibilityStatus))
const runPageInitScriptAdd = lazyAction(() => import('../../commands/pageInitScript.js').then((mod) => mod.runPageInitScriptAdd))
const runPageInitScriptList = lazyAction(() => import('../../commands/pageInitScript.js').then((mod) => mod.runPageInitScriptList))
const runPageInitScriptRemove = lazyAction(() => import('../../commands/pageInitScript.js').then((mod) => mod.runPageInitScriptRemove))
const runPageInitScriptClear = lazyAction(() => import('../../commands/pageInitScript.js').then((mod) => mod.runPageInitScriptClear))

const cdpTargetOptions = [
	{ flags: '--cdp <host:port>', description: 'CDP host:port' },
	{ flags: '--id <watcherId>', description: 'Use chrome config from a registered watcher' },
	jsonOption,
] as const

const presetList = listPresetNames().join(', ')

/** Wait/timeout flags shared by `goto`, `back`, and `forward`. */
const navigationWaitOptions = [
	{ flags: '--wait <mode>', description: 'Wait for: load (default), domcontentloaded, none' },
	{ flags: '--timeout <duration>', description: 'Wait budget (e.g. 30s, 5000). Default: 30s' },
	...actionOptions,
	jsonOption,
] as const

/** History-stepping flags shared by `back` and `forward`. */
const historyOptions = [
	{ flags: '-n, --steps <n>', description: 'Number of history entries to move (default: 1)' },
	...navigationWaitOptions,
] as const

export const gotoCommand: ArgusCommandDefinition = {
	name: 'goto',
	alias: 'nav',
	description: 'Navigate the attached page to a URL (absolute, scheme-less, or relative)',
	arguments: [
		{ flags: '[id]', description: 'Watcher ID' },
		{ flags: '[url]', description: 'Target URL. Omit to rewrite query params of the current URL' },
	],
	options: [
		{
			flags: '--param <key=value>',
			description: 'Set query param (repeatable, overwrite semantics)',
			parser: collectParam,
			defaultValue: [],
		},
		{ flags: '--params <a=b&c=d>', description: 'Set query params from string (overwrite semantics)' },
		...navigationWaitOptions,
	],
	examples: [
		'argus page goto app http://localhost:3000/checkout',
		'argus page goto app localhost:3000',
		'argus page goto app /settings',
		'argus page goto app "?tab=2"',
		'argus page goto app --param debug=1',
		'argus page goto app /slow --wait domcontentloaded',
		'argus page goto app /slow --wait none',
		'argus page goto app /settings --timeout 5s --json',
	],
	action: async (id, url, options) => {
		await runPageGoto(id, url, options)
	},
}

const initScriptCommand: ArgusCommandDefinition = {
	name: 'init-script',
	description: 'Scripts that run before page scripts in every new document; kept across reloads and reattach until removed',
	subcommands: [
		{
			name: 'add',
			description: 'Add an init script (runs in registration order on every navigation)',
			arguments: [
				{ flags: '[id]', description: 'Watcher ID' },
				{ flags: '[code]', description: 'Inline JS code (or use --file / --stdin)' },
			],
			options: [
				{ flags: '-f, --file <path>', description: 'Read JS from file' },
				{ flags: '--stdin', description: 'Read JS from stdin (also triggered by - as code arg)' },
				{ flags: '--name <label>', description: 'Label shown in `init-script ls` (default: file name)' },
				{ flags: '--run-now', description: 'Also run it in the already loaded document (only for this add, not on reattach)' },
				jsonOption,
			],
			examples: [
				'argus page init-script add app --file ./fixtures/spy-fetch.js',
				`argus page init-script add app "localStorage.setItem('debug', '1')"`,
				'argus page init-script add app --file ./hooks.js --run-now',
				'cat hooks.js | argus page init-script add app --stdin',
			],
			action: async (id, code, options) => {
				await runPageInitScriptAdd(id, code, options)
			},
		},
		{
			name: 'ls',
			alias: 'list',
			description: 'List init scripts',
			arguments: [{ flags: '[id]', description: 'Watcher ID' }],
			options: [jsonOption],
			examples: ['argus page init-script ls app', 'argus page init-script ls app --json'],
			action: async (id, options) => {
				await runPageInitScriptList(id, options)
			},
		},
		{
			name: 'rm',
			alias: 'remove',
			description: 'Remove one init script (affects future documents only)',
			arguments: [
				{ flags: '<script>', description: 'Script id (see `argus page init-script ls`)' },
				{ flags: '[id]', description: 'Watcher ID' },
			],
			options: [jsonOption],
			examples: ['argus page init-script rm 1 app'],
			action: async (script, id, options) => {
				await runPageInitScriptRemove(id, script, options)
			},
		},
		{
			name: 'clear',
			description: 'Remove all init scripts',
			arguments: [{ flags: '[id]', description: 'Watcher ID' }],
			options: [jsonOption],
			examples: ['argus page init-script clear app'],
			action: async (id, options) => {
				await runPageInitScriptClear(id, options)
			},
		},
	],
}

/** `argus page emulation set`; also registered as the hidden top-level `argus viewport` / `argus emulate`. */
export const emulationSetCommand: ArgusCommandDefinition = {
	name: 'set',
	description: 'Set device emulation on the watcher-attached page',
	arguments: [{ flags: '[id]', description: 'Watcher ID' }],
	options: [
		{ flags: '--device <name>', description: `Device preset (${presetList})` },
		{ flags: '--width <n>', description: 'Viewport width (px)' },
		{ flags: '--height <n>', description: 'Viewport height (px)' },
		{ flags: '--dpr <n>', description: 'Device pixel ratio' },
		viewportFlagOption,
		{ flags: '--mobile', description: 'Enable mobile emulation' },
		{ flags: '--no-mobile', description: 'Disable mobile emulation' },
		{ flags: '--touch', description: 'Enable touch emulation' },
		{ flags: '--no-touch', description: 'Disable touch emulation' },
		{ flags: '--ua <string>', description: 'Override user-agent string' },
		jsonOption,
	],
	examples: [
		'argus page emulation set app --device iphone-14',
		'argus page emulation set app --width 390 --height 844 --dpr 2 --mobile --touch',
		'argus page emulation set app --width 1600 --height 900',
		'argus page emulation set app --device pixel-7 --width 500',
		'argus page emu set app --device desktop-1440',
	],
	configure: (command) => {
		command.addHelpText('after', `\nAvailable devices: ${presetList}\n`)
	},
	action: async (id, options) => {
		if (!foldViewportFlag(options)) return
		await runPageEmulationSet(id, options)
	},
}

const emulationCommand: ArgusCommandDefinition = {
	name: 'emulation',
	alias: 'emu',
	aliases: ['emulate', 'viewport'],
	description: 'Device emulation controls (viewport, touch, user-agent)',
	subcommands: [
		emulationSetCommand,
		{
			name: 'clear',
			description: 'Clear device emulation (restore defaults)',
			arguments: [{ flags: '[id]', description: 'Watcher ID' }],
			options: [jsonOption],
			examples: ['argus page emulation clear app', 'argus page emu clear app --json'],
			action: async (id, options) => {
				await runPageEmulationClear(id, options)
			},
		},
		{
			name: 'status',
			description: 'Show current emulation state',
			arguments: [{ flags: '[id]', description: 'Watcher ID' }],
			options: [jsonOption],
			examples: ['argus page emulation status app', 'argus page emu status app --json'],
			action: async (id, options) => {
				await runPageEmulationStatus(id, options)
			},
		},
	],
}

/** `argus page url`; also registered as the hidden top-level `argus url`. */
export const pageUrlCommand: ArgusCommandDefinition = {
	name: 'url',
	description: "Print the attached page's URL (bare URL, pipe-friendly)",
	arguments: [{ flags: '[id]', description: 'Watcher ID' }],
	options: [jsonOption],
	examples: ['argus page url app', 'argus page url app --json'],
	action: async (id, options) => {
		await runPageUrl(id, options)
	},
}

export const pageCommands: readonly ArgusCommandDefinition[] = [
	{
		name: 'page',
		alias: 'tab',
		description: 'Page/tab management, including viewport/device emulation (argus page emu set)',
		subcommands: [
			{
				name: 'ls',
				aliases: ['targets', 'list'],
				description: 'List Chrome targets (tabs, extensions, etc.)',
				// Named `watcher`, not `id`: a leading `[id]` makes `session`/`run` inject their own watcher ahead of
				// an explicit `--id`/`--cdp` (`takesWatcherArgument`); this command keeps targeting only what it is given.
				arguments: [{ flags: '[watcher]', description: 'Watcher whose Chrome to list (same as --id)' }],
				options: [
					{ flags: '--type <type>', description: 'Filter by target type (e.g. page, worker, iframe)' },
					{ flags: '--tree', description: 'Show targets as a tree with parent-child relationships' },
					...cdpTargetOptions,
				],
				examples: [
					'argus page ls',
					'argus page ls --type page',
					'argus page ls --type iframe',
					'argus page ls --tree',
					'argus page ls --json',
					'argus page ls app',
				],
				action: async (watcher, options) => {
					if (watcher && (options.id || options.cdp)) {
						const explicit = options.id ? `--id ${options.id}` : `--cdp ${options.cdp}`
						usageError(options, `Pass the watcher once: positional "${watcher}" conflicts with ${explicit}`)
						return
					}
					await runChromeTargets(watcher ? { ...options, id: watcher } : options)
				},
			},
			{
				name: 'open',
				alias: 'new',
				description: 'Open a new tab in Chrome',
				options: [
					{ flags: '--url <url>', description: 'URL to open', required: true },
					{ flags: '--attach', description: 'Attach a watcher to the new tab and stay running (requires --as)' },
					{ flags: '--as <watcherId>', description: 'Watcher id to register with --attach' },
					{ flags: '--no-page-indicator', description: 'Disable the in-page watcher indicator (with --attach)' },
					{ flags: '--artifacts <dir>', description: 'Artifacts base directory (with --attach)' },
					...cdpTargetOptions,
				],
				examples: [
					'argus page open --url http://localhost:3000',
					'argus page open --url localhost:3000',
					'argus page open --url http://example.com --json',
					'argus page open --url http://localhost:3000 --attach --as app',
				],
				action: async (options) => {
					await runChromeOpen(options)
				},
			},
			{
				name: 'activate',
				description: 'Activate (focus) a Chrome target',
				arguments: [{ flags: '[targetId]', description: 'Target ID to activate' }],
				options: [
					{ flags: '--title <substring>', description: 'Case-insensitive substring match against target title' },
					{ flags: '--url <substring>', description: 'Case-insensitive substring match against target URL' },
					{ flags: '--match <substring>', description: 'Case-insensitive substring match against title + URL' },
					...cdpTargetOptions,
				],
				examples: [
					'argus page activate ABCD1234',
					'argus page activate --title "Docs"',
					'argus page activate --url localhost:3000',
					'argus page activate --match "Argus" --json',
				],
				action: async (targetId, options) => {
					await runChromeActivate({ ...options, targetId })
				},
			},
			{
				name: 'close',
				description: 'Close a Chrome target',
				arguments: [{ flags: '<targetId>', description: 'Target ID to close' }],
				options: cdpTargetOptions,
				examples: ['argus page close ABCD1234', 'argus page close ABCD1234 --json'],
				action: async (targetId, options) => {
					await runChromeClose({ ...options, targetId })
				},
			},
			{
				name: 'show',
				description: 'Lock the attached page as shown+focused (unthrottles rAF/timers when window is covered)',
				arguments: [{ flags: '[id]', description: 'Watcher ID' }],
				options: [
					{ flags: '--policy <policy>', description: 'Visibility policy: foreground or background (omit to preserve current)' },
					{ flags: '--no-activate', description: 'Do not activate the browser tab/window for this apply' },
					jsonOption,
				],
				configure: (command) => {
					command.addHelpText(
						'after',
						'\nExamples:\n  $ argus page show app\n  $ argus page show app --policy background\n  $ argus page show app --policy foreground --no-activate\n  $ argus page show app --json\n\nForces focus emulation on the attached page so boot/preview flows keep\nmaking progress even if the Chrome window is backgrounded or covered.\n`background` keeps the page running without activating the tab or OS window.\nLock and policy persist until changed; both survive watcher reattach.\n',
					)
				},
				action: async (id, options) => {
					await runPageShow(id, options)
				},
			},
			{
				name: 'hide',
				description: 'Release the visibility lock (restore default Chrome throttling behavior)',
				arguments: [{ flags: '[id]', description: 'Watcher ID' }],
				options: [
					{ flags: '--policy <policy>', description: 'Visibility policy to retain: foreground or background' },
					{ flags: '--no-activate', description: 'Do not activate the browser tab/window for this apply' },
					jsonOption,
				],
				examples: ['argus page hide app', 'argus page hide app --policy background', 'argus page hide app --no-activate --json'],
				action: async (id, options) => {
					await runPageHide(id, options)
				},
			},
			{
				name: 'visibility',
				description: 'Read the desired visibility lock and policy',
				arguments: [{ flags: '[id]', description: 'Watcher ID' }],
				options: [jsonOption],
				examples: ['argus page visibility app', 'argus page visibility app --json'],
				action: async (id, options) => {
					await runPageVisibilityStatus(id, options)
				},
			},
			{
				name: 'reload',
				description: 'Reload a Chrome target',
				arguments: [{ flags: '[targetId]', description: 'Target ID to reload (omit with --id to reload the attached page)' }],
				options: [
					{ flags: '--cdp <host:port>', description: 'CDP host:port' },
					{ flags: '--id <watcherId>', description: 'Use chrome config from a registered watcher' },
					{
						flags: '--param <key=value>',
						description: 'Update query param (repeatable, overwrite semantics)',
						parser: collectParam,
						defaultValue: [],
					},
					{ flags: '--params <a=b&c=d>', description: 'Update query params from string (overwrite semantics)' },
					jsonOption,
				],
				examples: [
					'argus page reload ABCD1234',
					'argus page reload --id app',
					'argus page reload ABCD1234 --json',
					'argus page reload ABCD1234 --param foo=bar',
					'argus page reload ABCD1234 --param foo=bar --param baz=qux',
					'argus page reload ABCD1234 --params "a=1&b=2"',
				],
				action: async (targetId, options) => {
					await runPageReload({ ...options, targetId })
				},
			},
			// Help lists only the first alias (`goto|nav`), so the guessed spelling stays out of the listing.
			{ ...gotoCommand, aliases: ['navigate'] },
			{
				name: 'back',
				description: 'Go back in the session history',
				arguments: [{ flags: '[id]', description: 'Watcher ID' }],
				options: [...historyOptions],
				examples: ['argus page back app', 'argus page back app -n 2', 'argus page back app --wait domcontentloaded --json'],
				action: async (id, options) => {
					await runPageBack(id, options)
				},
			},
			{
				name: 'forward',
				description: 'Go forward in the session history',
				arguments: [{ flags: '[id]', description: 'Watcher ID' }],
				options: [...historyOptions],
				examples: ['argus page forward app', 'argus page forward app -n 2', 'argus page forward app --json'],
				action: async (id, options) => {
					await runPageForward(id, options)
				},
			},
			pageUrlCommand,
			emulationCommand,
			initScriptCommand,
		],
	},
]
