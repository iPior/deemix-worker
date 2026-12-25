import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureScope, openWindow } from "./policy.mjs";

const start = 1_000_000;
const expected = fixtureScope(start);
const request = { url: expected.url, bitrate: "320" };
const now = () => start;

for (const [name, scope] of Object.entries({
	missing: undefined,
	future: fixtureScope(start + 1),
	expired: fixtureScope(start - 120_000),
	extended: { ...expected, expires: start + 120_001 },
	account: { ...expected, account: "other" },
	playlist: { ...expected, url: expected.url + "9" },
	excess: { ...expected, tracks: [1, 2, 3, 4, 5, 6] },
	changed: { ...expected, tracks: [2, 1] },
	live: { ...expected, live: true },
})) {
	test("refuses scope before setup: " + name, () => {
		let opened = false;
		assert.throws(() => {
			openWindow(scope, now);
			opened = true;
		}, /Denied/);
		assert(!opened);
	});
}

test("checks each dequeue, including recovery, before credential access", async () => {
	let reads = 0;
	const window = openWindow(expected, now);
	const runner = window.guard(async () => ++reads);
	try {
		assert.equal(await runner(request, new AbortController().signal), 1);
		for (const job of [{ ...request, url: request.url + "0" }, { ...request, bitrate: "auto" }]) {
			await assert.rejects(runner(job, new AbortController().signal), /Denied/);
		}
		assert.equal(reads, 1);
	} finally {
		window.close();
	}
});

test("expiry stops active work and prevents any later read even after clock rollback", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let time = start;
	const window = openWindow(expected, () => time);
	let reads = 0;
	const runner = window.guard(async (_, signal) => {
		reads++;
		return signal;
	});
	const active = await runner(request, new AbortController().signal);
	assert(!active.aborted);
	time = expected.expires;
	t.mock.timers.tick(time - start);
	assert(active.aborted);
	time = start;
	await assert.rejects(runner(request, new AbortController().signal), /Denied/);
	assert.equal(reads, 1);
	window.close();
});

for (const mode of ["frozen", "rolled back", "forward"]) {
	test("blocks late reads and aborts active work after a synchronous wait with wall clock " + mode, async () => {
		let time = expected.expires - 100;
		const window = openWindow(expected, () => time);
		let reads = 0;
		const runner = window.guard(async (_, signal) => {
			reads++;
			return signal;
		});
		try {
			const active = await runner(request, new AbortController().signal);
			assert(!active.aborted);
			if (mode === "forward") time = expected.expires;
			else {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
				if (mode === "rolled back") time = start;
			}
			await assert.rejects(runner(request, new AbortController().signal), /Denied/);
			assert.equal(reads, 1);
			assert(active.aborted);
			assert.throws(window.active, /Denied/);
		} finally {
			window.close();
		}
	});
}

test("recreation cannot renew an expired monotonic deadline after wall clock rollback", () => {
	const original = openWindow(expected, () => expected.expires - 50);
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		assert.throws(() => {
			const next = openWindow(expected, now, original.deadline);
			next.close();
		}, /Denied/);
	} finally {
		original.close();
	}
});
