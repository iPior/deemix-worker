import { expect, test, vi } from "vitest";
import { inspectAudio, trialWriter } from "../src/trial-storage.js";
import { MiB } from "../src/trial-transport.js";
import { audio } from "./audio.js";

const write = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({
	open: async () => ({ writeFile: write, close() {}, sync() {} }),
}));
vi.mock("node:fs", () => ({ statfsSync: () => ({ bsize: 4096, bavail: 1024 * 256 }) }));

test("charges concurrent outputs before write and never spends past the 512 MiB payload allowance", async () => {
	const deny = () => { throw new Error("Denied"); };
	const full = () => { throw new Error("Full"); };
	const own = vi.fn(async () => {});
	const save = trialWriter("/data", own, deny, full);
	const block = Buffer.alloc(MiB);
	async function* stream() {
		for (let n = 0; n < 128; n++) yield block;
	}
	await Promise.all([1, 2, 3, 4].map(n => save("/data/track-0" + n + ".mp3", stream())));
	expect(own).toHaveBeenCalledTimes(4);
	await expect(save("/data/track-05.mp3", stream())).rejects.toThrow("Full");
	expect(write).toHaveBeenCalledTimes(512);
	await expect(save("/data/../track-01.mp3", stream())).rejects.toThrow("Denied");
});
test.each(["private-token", "/private/path", "https://signed.invalid/q"])(
	"checks for contamination spanning digest chunks %#", value => {
		const scan = inspectAudio("track-01.mp3", ["private-token", "/private/path"]);
		scan(audio(3));
		scan(Buffer.from(value.slice(0, 4)));
		expect(() => scan(Buffer.from(value.slice(4)))).toThrow();
	}
);
