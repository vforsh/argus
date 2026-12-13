import { Command, Option } from 'commander'
import { addUniversalOutputOptions, runWithUniversalOutput } from './universalOutput.js'
import { takesWatcherArgument } from './watcherArgument.js'

export type ArgusCommandOption = {
	flags: string
	description: string
	defaultValue?: string | boolean | string[]
	required?: boolean
	/** Custom Commander argParser, e.g. accumulating repeatable flags into an array. */
	parser?: (value: string, previous: any) => any
	/**
	 * Accept the flag but leave it out of `--help`: for spellings agents keep guessing
	 * (`logs --level` for `--levels`) whose action folds them into the documented flag.
	 */
	hidden?: boolean
}

export type ArgusCommandDefinition = {
	name: string
	alias?: string
	aliases?: readonly string[]
	description?: string
	arguments?: readonly { flags: string; description: string }[]
	options?: readonly ArgusCommandOption[]
	examples?: readonly string[]
	configure?: (command: Command) => void
	/**
	 * Command body. Always invoked as `(...declaredArgs, options, command)`.
	 *
	 * `options` is `optsWithGlobals()`, so a subcommand already sees its parent's flags
	 * merged in — register files must not re-derive that themselves.
	 *
	 * The parameter list stays `any[]` on purpose: arity varies per command, and under
	 * `strictFunctionTypes` a `unknown[]` rest would reject every action that names its
	 * own parameters, forcing ~230 `as` casts into files that should read as inert option
	 * tables. What used to make this signature dangerous was not the `any` but the
	 * unpredictable `options` argument, which {@link createActionRunner} now pins down.
	 */
	action?: (...args: any[]) => Promise<void> | void
	subcommands?: readonly ArgusCommandDefinition[]
	/**
	 * Accept the command but leave it out of `--help` listings: for top-level spellings agents keep
	 * guessing (`argus stop <id>` for `argus watcher stop`) without growing the documented top level.
	 */
	hidden?: boolean
}

/** Register a declarative command definition with Commander. */
export const defineCommand = (parent: Command, definition: ArgusCommandDefinition): Command => {
	const command = parent.command(definition.name, { hidden: definition.hidden })

	if (definition.alias) {
		command.alias(definition.alias)
	}
	for (const alias of definition.aliases ?? []) {
		command.alias(alias)
	}
	if (definition.description) {
		command.description(definition.description)
	}
	for (const argument of definition.arguments ?? []) {
		command.argument(argument.flags, argument.description)
	}
	for (const option of definition.options ?? []) {
		if (option.required) {
			addRequiredOption(command, option)
		} else {
			addOption(command, option)
		}
	}
	const examples = definition.examples?.length ? definition.examples : groupExamples(definition)
	if (examples.length > 0) {
		command.addHelpText('after', formatExamples(examples))
	}

	definition.configure?.(command)
	if (definition.action) {
		addUniversalOutputOptions(command)
	}
	for (const subcommand of definition.subcommands ?? []) {
		defineCommand(command, subcommand)
	}
	if (definition.action) {
		command.action(createActionRunner(command, definition.action))
	}

	return command
}

/**
 * Normalize Commander's action arguments once, for every command.
 *
 * Commander invokes an action as `(...declaredArgs, options, command)`, but which object
 * arrives as `options` shifts with `enablePositionalOptions` and with whether a command
 * is also a subcommand parent. Every register file that hit this invented its own
 * defensive fix — two verbatim copies of a `resolveActionOptions` helper, three
 * `command.optsWithGlobals?.() ?? options` call sites, and a 135-line shadow argv parser
 * — while 30-plus other actions did nothing at all. Deriving everything from the trailing
 * Command instance makes all of that unnecessary.
 */
const createActionRunner =
	(command: Command, action: NonNullable<ArgusCommandDefinition['action']>) =>
	async (...args: unknown[]): Promise<void> => {
		const last = args.at(-1)
		const instance = last instanceof Command ? last : command
		const declaredArgs = last instanceof Command ? args.slice(0, -2) : args
		const options = mergeCommandOptions(instance)

		await runWithUniversalOutput(instance, options, async () => {
			// Only an `@` selector costs an await; everything else starts the action synchronously.
			if (isPageSelector(instance, declaredArgs[0]) && !(await resolvePageSelector(declaredArgs, options))) return
			await action(...declaredArgs, options, instance)
		})
	}

const isPageSelector = (command: Command, value: unknown): value is string =>
	typeof value === 'string' &&
	value.startsWith('@') &&
	(takesWatcherArgument(command) || command.registeredArguments[0]?.name() === 'watcherId')

/**
 * Turn an `@<url or title>` watcher argument into the watcher's id before the action sees it.
 *
 * Most commands resolve their watcher through `resolveWatcher`, which understands `@` itself, but some
 * compare the positional to tab records directly (`ext mute`, `ext detach`); resolving it once here
 * gives every command the same selector. Loaded lazily: most invocations never pay for it.
 */
const resolvePageSelector = async (declaredArgs: unknown[], options: Record<string, unknown>): Promise<boolean> => {
	const selector = declaredArgs[0] as string
	const [{ resolveWatcherOrExit }, { createOutput }] = await Promise.all([import('../watchers/requestWatcher.js'), import('../output/io.js')])
	const resolved = await resolveWatcherOrExit({ id: selector }, createOutput({ json: options.json === true }))
	if (!resolved) return false
	declaredArgs[0] = resolved.watcher.id
	return true
}

/**
 * Merge a command's options with its ancestors'.
 *
 * Not `optsWithGlobals()`: that reduces from the command outwards, so an ancestor's value
 * — including an untouched default — overwrites the subcommand's own.
 *
 * The rule here is that **the nearest command declaring an option owns it**, even when
 * the user supplied no value. That matters because a parent and a subcommand can declare
 * the same flag name with different shapes: `net --resource-type` is a repeatable filter
 * defaulting to `[]`, while `net mock add --resource-type` is a scalar. Merging by value
 * alone would hand the subcommand its parent's empty array, which is what the deleted
 * shadow argv parser had to keep un-arraying.
 *
 * An ancestor still wins when it is the only declarer, or when the user actually typed it
 * and the nearer command's value is only a default.
 */
const mergeCommandOptions = (command: Command): Record<string, unknown> => {
	const chain: Command[] = []
	for (let current: Command | null = command; current; current = current.parent) {
		chain.push(current)
	}

	const merged: Record<string, unknown> = {}
	const owned = new Set<string>()
	const typed = new Set<string>()

	// Nearest first, so a subcommand claims every flag it declares.
	for (const current of chain) {
		const values = current.opts() as Record<string, unknown>
		for (const key of declaredOptionKeys(current)) {
			const fromCli = current.getOptionValueSource(key) === 'cli'
			if (owned.has(key) && !(fromCli && !typed.has(key))) {
				continue
			}
			merged[key] = values[key]
			owned.add(key)
			if (fromCli) {
				typed.add(key)
			}
		}
	}

	// Values Commander exposes without a declaration on that command (Commander stores
	// `program.opts()` entries this way for globals) fill in whatever is still unset.
	for (const current of chain) {
		for (const [key, value] of Object.entries(current.opts())) {
			if (!owned.has(key)) {
				merged[key] = value
				owned.add(key)
			}
		}
	}

	return merged
}

/** Attribute names of the options a command declares itself. */
const declaredOptionKeys = (command: Command): string[] => command.options.map((option) => option.attributeName())

/** Register a list of command definitions in order. */
export const defineCommands = (parent: Command, definitions: readonly ArgusCommandDefinition[]): void => {
	for (const definition of definitions) {
		defineCommand(parent, definition)
	}
}

const addRequiredOption = (command: Command, option: ArgusCommandOption): void => {
	if (option.parser) {
		command.requiredOption(option.flags, option.description, option.parser, option.defaultValue)
		return
	}
	if (option.defaultValue === undefined) {
		command.requiredOption(option.flags, option.description)
		return
	}
	command.requiredOption(option.flags, option.description, option.defaultValue)
}

const addOption = (command: Command, option: ArgusCommandOption): void => {
	if (option.hidden) {
		const hidden = new Option(option.flags, option.description).hideHelp()
		if (option.parser) hidden.argParser(option.parser)
		if (option.defaultValue !== undefined) hidden.default(option.defaultValue)
		command.addOption(hidden)
		return
	}
	if (option.parser) {
		command.option(option.flags, option.description, option.parser, option.defaultValue)
		return
	}
	if (option.defaultValue === undefined) {
		command.option(option.flags, option.description)
		return
	}
	command.option(option.flags, option.description, option.defaultValue)
}

/**
 * Examples for a group (`throttle`, `net mock`, `page emulation`) that declares none: the first example
 * of each visible subcommand, nested groups included, capped at GROUP_EXAMPLE_LIMIT.
 *
 * A group's help used to list only subcommand names, so agents ran `--help` twice (group, then leaf)
 * before the first real call; this makes the group page enough for the common case.
 */
const groupExamples = (definition: ArgusCommandDefinition): readonly string[] =>
	(definition.subcommands ?? [])
		.filter((subcommand) => !subcommand.hidden)
		.flatMap((subcommand) => (subcommand.examples?.length ? subcommand.examples : groupExamples(subcommand)).slice(0, 1))
		.slice(0, GROUP_EXAMPLE_LIMIT)

const GROUP_EXAMPLE_LIMIT = 8

const formatExamples = (examples: readonly string[]): string => `\nExamples:\n${examples.map((example) => `  $ ${example}`).join('\n')}\n`
