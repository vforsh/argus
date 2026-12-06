/**
 * Close-once, even when the request beats the close routine into existence.
 *
 * Every caller (`close()`, `POST /shutdown`, the lifecycle guard, a failed startup) awaits the same run.
 * The runtime now arms before the HTTP server exists, so the "request beats arm" path is a safety net;
 * it dates from when arming followed `startHttpServer` and four flags (`closing`, `readyForShutdown`,
 * `shutdownRequested`, a nullable `closeOnce`) tracked that window.
 */
export type ShutdownLatch = {
	/** Publish the teardown routine. A shutdown that already arrived runs as soon as this lands. */
	arm: (close: () => Promise<void>) => void
	/** Run teardown exactly once, waiting for {@link arm} if the request got there first. */
	close: () => Promise<void>
}

export const createShutdownLatch = (): ShutdownLatch => {
	let arm!: (close: () => Promise<void>) => void
	const armed = new Promise<() => Promise<void>>((resolve) => {
		arm = resolve
	})
	let running: Promise<void> | null = null

	return {
		arm: (close) => {
			arm(close)
		},
		close: async () => {
			running ??= armed.then((run) => run())
			await running
		},
	}
}
