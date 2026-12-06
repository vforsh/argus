// Preload for `npm run test:unit`. Code under test logs on purpose (bridge reconnects, simulated API failures),
// and Bun prints logged Error objects with a code frame, so a green run looked like it had failures in it.
// Failures still surface through Bun's reporter, which does not go through console. ARGUS_TEST_LOGS=1 restores logs.
if (process.env.ARGUS_TEST_LOGS !== '1') {
	const silent = (): void => {}
	for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
		console[method] = silent
	}
}
