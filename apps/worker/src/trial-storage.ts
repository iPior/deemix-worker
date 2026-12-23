import { statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { MiB } from "./trial-transport.js";

const payloadLimit = 512 * MiB;
const reserve = 64 * MiB;
export function capacity(directory: string, bytes = payloadLimit) {
	const { bavail, bsize } = statfsSync(directory);
	if (bavail * bsize < reserve + bytes) throw Object.assign(new Error("Storage exhausted"), { code: "ENOSPC" });
}

export function trialWriter(
	directory: string, own: (name: string) => Promise<void>, deny: () => never, full: () => never,
	secrets: string[] = [],
) {
	let remaining = payloadLimit;
	let pending = 0;
	return async (path: string, chunks: AsyncIterable<Buffer>) => {
		const name = basename(path);
		if (path !== join(directory, name) || !/^track-0[1-5]\.(mp3|flac)$/.test(name)) deny();
		try {
			let checked = secrets.length;
			const inspect = secrets.length ? inspectAudio(name, secrets, deny) : undefined;
			const file = await open(path, "wx+", 0o600);
			try {
				// Wait for durable ownership before writing even the first byte.
				await own(name);
				for await (const chunk of chunks) {
					inspect?.(chunk);
					remaining -= chunk.length;
					if (remaining < 0) return full();
					const { bsize } = statfsSync(directory);
					const charge = Math.ceil(chunk.length / bsize) * bsize;
					pending += charge;
					try {
						capacity(directory, pending);
						await file.writeFile(chunk);
					} finally {
						pending -= charge;
					}
				}
				inspect?.();
				await file.sync();
				// A parallel lookup may have learned a new token during the
				// transfer. Check the same descriptor again before completion.
				while (checked < secrets.length) {
					const scan = inspectAudio(name, secrets.slice(checked), deny);
					checked = secrets.length;
					for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) scan(chunk);
					scan();
				}
			} finally {
				await file.close();
			}
		} catch (error) {
			if (["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "")) return full();
			throw error;
		}
	};
}

// Scan the exact descriptor while computing the public digest. No extra
// paths or parser side effects. Reject source tags instead of retaining them.
export function inspectAudio(
	name: string, secrets: string[], reject = () => { throw new Error("Invalid provider output"); },
) {
	let learned = secrets.length;
	const needles = secrets.filter(Boolean).map(value => Buffer.from(value));
	for (const version of [2, 3, 4]) needles.push(Buffer.from([0x49, 0x44, 0x33, version, 0]));
	// Keep enough overlap for a newly observed token spanning this boundary.
	const overlap = Math.max(4096, ...needles.map(value => value.length));
	let tail: Buffer = Buffer.alloc(0);
	let header: Buffer = Buffer.alloc(0);
	return (chunk?: Buffer) => {
		if (chunk) {
			while (learned < secrets.length) needles.push(Buffer.from(secrets[learned++]!));
			const window = Buffer.concat([tail, chunk]);
			if (needles.some(value => window.includes(value)) || /https?:\/\/|APETAGEX/i.test(window.toString("latin1"))) reject();
			if (header.length < 44) header = Buffer.concat([header, chunk.subarray(0, 44 - header.length)]);
			tail = window.subarray(-overlap);
			return;
		}
		if (tail.subarray(-128, -125).toString() === "TAG") reject();
		if (name.endsWith(".mp3")) {
			if (header.length < 4 || header[0] !== 255 || (header[1]! & 0xe6) !== 0xe2) reject();
		} else {
			// Permit only a final STREAMINFO metadata block followed by frame sync.
			if (header.length !== 44 || header.toString("latin1", 0, 4) !== "fLaC" ||
				header.readUInt32BE(4) !== 0x80000022 || header[42] !== 255 || (header[43]! & 0xfe) !== 0xf8) reject();
		}
	};
}
