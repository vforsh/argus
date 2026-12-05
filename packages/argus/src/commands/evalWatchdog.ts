import type { Output } from '../output/io.js'
import { inSessionRequest } from '../session/requestContext.js'

/** Watcher lookup, output, and process teardown on top of the per-request budgets. */
const WATCHDOG_SLACK_MS = 10_000

export type EvalWatchdog = { disarm: () => void }

/**
 * Hard ceiling for a one-shot `argus eval`.
 *
 * Every request already carries its own timeout, yet an agent saw `argus eval` hang for 30 minutes
 * (issue #41): whatever stalls outside a bounded request must still end the process. Armed for the
 * sum of the command's own budgets plus slack, so it only fires once each of them has been missed.
 * The timer is unref'd and never keeps a finished process alive. Inside `argus session` / `argus run`
 * it does nothing: those enforce their own request deadline and must not exit the shared process.
 *
 * @param budgetMs Every budget the eval may legitimately spend (waits, attempts × request timeout).
 * @param watcherId Watcher named in the diagnosis.
 */
export const armEvalWatchdog = (budgetMs: number, watcherId: string, output: Output): EvalWatchdog => {
	if (inSessionRequest()) return { disarm: () => {} }

	const ceilingMs = budgetMs + WATCHDOG_SLACK_MS
	const timer = setTimeout(() => {
		const message =
			`argus eval got no result within ${Math.ceil(ceilingMs / 1_000)}s, past all of its own timeouts, so the watcher or its ` +
			`browser connection is stalled. Check \`argus watcher status ${watcherId}\` and \`argus doctor\`.`
		if (output.json) output.writeJsonLine({ ok: false, error: { message, code: 'eval_watchdog' } })
		else output.writeWarn(message)
		process.exitCode = 1
		process.stdout.write('', () => process.exit(1))
		setTimeout(() => process.exit(1), 1_000).unref()
	}, ceilingMs)
	timer.unref()
	return { disarm: () => clearTimeout(timer) }
}
