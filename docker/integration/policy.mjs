import { isDeepStrictEqual } from "node:util";

// Closed synthetic inventory. No external scope, destination or provider option.
export function fixtureScope(start) {
	return { start, expires: start + 120_000, account: "fixture", url: "https://deezer.com/playlist/1", tracks: [1, 2] };
}

export function check(ok) {
	if (!ok) throw new Error("Denied");
}

// Linux CLOCK_MONOTONIC has a common origin on this host and its local
// Docker containers. A per-process performance.now() would reset on restart.
const monotonic = () => Number(process.hrtime.bigint() / 1_000_000n);

export function openWindow(scope, now = Date.now, inherited) {
	check(Number.isSafeInteger(scope?.start) && Number.isSafeInteger(scope.expires));
	const expected = fixtureScope(scope.start);
	check(isDeepStrictEqual(scope, expected));
	const controller = new AbortController();
	const close = () => controller.abort();
	const initial = monotonic() + (expected.expires - now());
	const deadline = inherited === undefined ? initial : Math.min(initial, inherited);
	check(Number.isSafeInteger(deadline));
	function remaining() {
		const time = now();
		return time < expected.start ? 0 : Math.min(expected.expires - time, deadline - monotonic());
	}
	function active() {
		const budget = remaining();
		if (!(budget > 0)) close();
		check(!controller.signal.aborted);
		return budget;
	}
	// Check wall time while waiting on I/O, and independently enforce both
	// clocks in active() even when synchronous work delays callback delivery.
	function watch() {
		const budget = remaining();
		if (!(budget > 0)) close();
		else timer = setTimeout(watch, Math.min(100, budget));
	}
	const budget = active();
	let timer = setTimeout(watch, Math.min(100, budget));
	controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	return {
		active, close, deadline, signal: controller.signal,
		guard: runner => async (job, signal, ...args) => {
			active();
			check(job.url === expected.url && ["128", "320", "flac"].includes(job.bitrate));
			return runner(job, AbortSignal.any([signal, controller.signal]), ...args);
		},
	};
}
