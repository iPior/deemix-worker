import { isDeepStrictEqual } from "node:util";

// Closed synthetic inventory. No external scope, destination or provider option.
export function fixtureScope(start) {
	return { start, expires: start + 120_000, account: "fixture", url: "https://deezer.com/playlist/1", tracks: [1, 2] };
}

export function check(ok) {
	if (!ok) throw new Error("Denied");
}

export function openWindow(scope, now = Date.now) {
	check(Number.isSafeInteger(scope?.start) && Number.isSafeInteger(scope.expires));
	const expected = fixtureScope(scope.start);
	check(isDeepStrictEqual(scope, expected));
	const controller = new AbortController();
	const close = () => controller.abort();
	function active() {
		const time = now();
		if (!(expected.start <= time && time < expected.expires)) close();
		check(!controller.signal.aborted);
		return expected.expires - time;
	}
	// A wall-clock rollback cannot extend this relative timer.
	const timer = setTimeout(close, active());
	controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	return {
		active, close, signal: controller.signal,
		guard: runner => async (job, signal, ...args) => {
			active();
			check(job.url === expected.url && ["128", "320", "flac"].includes(job.bitrate));
			return runner(job, AbortSignal.any([signal, controller.signal]), ...args);
		},
	};
}
