import type { Command } from 'commander'
import { defineCommand, type ArgusCommandDefinition } from '../defineCommand.js'
import { emulationSetCommand, gotoCommand, pageUrlCommand } from './pageCommands.js'
import { watcherStopCommand } from './watcherCommands.js'
import { domScrollCommand } from './domCommands.js'
import { keydownCommand } from './keydownCommand.js'

const renameExamples = (definition: ArgusCommandDefinition, from: RegExp, to: string): string[] =>
	(definition.examples ?? []).map((example) => example.replace(from, to))

/**
 * Hidden top-level spellings agents keep typing (transcript audits): `argus stop app`, `argus url app`,
 * `argus navigate app <url>`, `argus scroll app --by 0,300`, `argus key app Enter`, `argus viewport app --width 390 --height 844`.
 *
 * Hidden commands, not aliases: Commander lists a command's first alias in `argus --help` (`keydown|key`),
 * and an alias on a core command would take the name from a plugin that owns it. Aliases of the copies
 * are dropped for the same reason (`argus kill`/`detach`/`wheel` were never guessed).
 */
const guessedSpellings: readonly ArgusCommandDefinition[] = [
	{ ...watcherStopCommand, alias: undefined, aliases: undefined, hidden: true },
	{ ...pageUrlCommand, hidden: true },
	{ ...gotoCommand, name: 'navigate', alias: undefined, hidden: true, examples: renameExamples(gotoCommand, /argus page goto/, 'argus navigate') },
	{ ...domScrollCommand, alias: undefined, hidden: true, examples: renameExamples(domScrollCommand, /argus dom (scroll|wheel)/, 'argus scroll') },
	{ ...keydownCommand, name: 'key', hidden: true },
	{ ...keydownCommand, name: 'keypress', hidden: true },
	{ ...emulationSetCommand, name: 'viewport', hidden: true },
	{ ...emulationSetCommand, name: 'emulate', hidden: true },
]

/**
 * Register the guessed spellings that nothing else owns. Runs after plugins: a loaded plugin command, or a
 * root a lazy plugin's manifest advertises, keeps its name and the built-in fallback is skipped.
 *
 * @param program Command tree with core and eagerly loaded plugin commands already registered.
 * @param reserved Root names claimed by plugin manifests that may register later (`PluginLoader.advertisedCommands`).
 */
export const registerGuessedSpellings = (program: Command, reserved: ReadonlySet<string>): void => {
	const taken = new Set([...reserved, ...program.commands.flatMap((command) => [command.name(), ...command.aliases()])])
	for (const definition of guessedSpellings) {
		if (taken.has(definition.name)) continue
		defineCommand(program, definition)
	}
}
