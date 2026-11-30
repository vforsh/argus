import { createProgram } from './program.js'
import { coreProgramRegistrars } from './register/index.js'
import { registerPlugins } from './plugins/registerPlugins.js'
import { guardUnknownCommand } from './unknownCommand.js'
import { registerGuessedSpellings } from './register/guessedSpellings.js'
import { configureMachineSafeConsole, isJsonRequested, setPipedJsonDefault, writeJsonFailureFallback } from '../output/io.js'
import { isPipedJsonDefault } from './jsonDefault.js'

setPipedJsonDefault(isPipedJsonDefault())
configureMachineSafeConsole(process.argv.slice(2))

const program = createProgram()

for (const registerProgramPart of coreProgramRegistrars) {
	registerProgramPart(program)
}

const plugins = await registerPlugins(program)
registerGuessedSpellings(program, plugins.advertisedCommands())

program
	.parseAsync(guardUnknownCommand(program, process.argv.slice(2)), { from: 'user' })
	.then(() => {
		if (isJsonRequested(process.argv.slice(2))) writeJsonFailureFallback(Number(process.exitCode ?? 0))
	})
	.catch((error) => {
		console.error(error)
		process.exit(1)
	})
