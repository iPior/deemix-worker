import { pipeline } from "node:stream/promises";
import type { FastifyReply } from "fastify";
import type { JobFiles } from "./files.js";

export function byteRange(header: string, size: number) {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
	if (!match || !size) return;
	const [, from, to] = match;
	if (!from) {
		if (!Number(to)) return;
		return { start: Math.max(0, size - Number(to)), end: size - 1 };
	}
	const start = Number(from);
	const end = to ? Math.min(size - 1, Number(to)) : size - 1;
	if (start <= end) return { start, end };
}

export class Transfers {
	private readonly active = new Set<AbortController>();
	private stopped = false;
	private drained?: () => void;

	constructor(private readonly limit: number) {}

	async stop() {
		this.stopped = true;
		for (const controller of this.active) controller.abort();
		if (this.active.size) await new Promise<void>(resolve => { this.drained = resolve; });
	}

	async send(
		files: JobFiles, fileId: string, range: string | undefined, reply: FastifyReply, release: () => void,
	) {
		const file = files.get(fileId);
		if (!file || file.entry.status !== "ready") return "missing";
		const { size } = file.entry;
		const slice = range === undefined ? undefined : byteRange(range, size);
		if (range !== undefined && !slice) {
			reply.header("content-range", `bytes */${size}`).header("accept-ranges", "bytes");
			return "invalid";
		}
		if (this.stopped || this.active.size >= this.limit) return "busy";

		// Reserve before the first await, including the filesystem checks and descriptor open.
		const controller = new AbortController();
		this.active.add(controller);
		files.readers++;
		let handle;
		try {
			handle = await files.open(file);
			if (reply.raw.destroyed || controller.signal.aborted) {
				reply.raw.destroy();
				return;
			}
			const stream = handle.createReadStream(slice ?? (size ? { end: size - 1 } : {}));
			reply.hijack();
			reply.raw.writeHead(slice ? 206 : 200, {
				"Content-Type": "application/octet-stream",
				"Cache-Control": "no-store",
				"Accept-Ranges": "bytes",
				"Content-Length": slice ? slice.end - slice.start + 1 : size,
				...(slice && { "Content-Range": `bytes ${slice.start}-${slice.end}/${size}` }),
			});
			await pipeline(stream, reply.raw, { signal: controller.signal });
		} catch {
			if (!reply.sent) return "missing";
			// The client may have gone away. Never send a second response or log a local path.
			reply.raw.destroy();
		} finally {
			try {
				await handle?.close();
			} finally {
				this.active.delete(controller);
				files.readers--;
				release();
				if (!this.active.size) this.drained?.();
			}
		}
	}
}
