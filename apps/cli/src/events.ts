import { JobEventSchema, type JobEvent } from "@deemix-worker/protocol";
import { check, chunks, CliError, contentType, retry, Transient, type WorkerApi } from "./http.js";

async function* messages(response: Response, jobId: string) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let buffer = "";
	for await (const chunk of chunks(response)) {
		buffer += decoder.decode(chunk, { stream: true });
		let boundary;
		while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
			const frame = buffer.slice(0, boundary.index);
			buffer = buffer.slice(boundary.index + boundary[0].length);
			const data: string[] = [];
			let id: string | undefined;
			for (const line of frame.split(/\r?\n/)) {
				if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
				if (line.startsWith("id:")) {
					check(id === undefined);
					id = line.slice(3).trimStart();
				}
			}
			if (!data.length) continue;
			const parsed = JobEventSchema.safeParse(JSON.parse(data.join("\n")));
			check(parsed.success && parsed.data.jobId === jobId && String(parsed.data.id) === id, "Invalid worker event.");
			yield parsed.data;
		}
		check(buffer.length < 1024 * 1024, "Oversized worker event.");
	}
}

// Advance the cursor only after handling the event, including its transfer.
// Backpressure keeps downloads serial and avoids an unbounded queue of files.
export async function watch(api: WorkerApi, jobId: string, handle: (event: JobEvent, gap: boolean) => Promise<void>) {
	let last = 0;
	return retry(api.signal, async () => {
		const headers: Record<string, string> = { accept: "text/event-stream" };
		if (last) headers["last-event-id"] = String(last);
		const response = await api.request(`/${jobId}/events`, "GET", headers);
		if (response.status !== 200 || contentType(response) !== "text/event-stream") {
			await response.body?.cancel();
			throw new CliError("Expected a worker event stream.");
		}
		for await (const event of messages(response, jobId)) {
			if (event.id <= last) continue;
			await handle(event, event.id !== last + 1);
			last = event.id;
			if (event.type === "jobCancelled" || event.type === "jobFailed" || event.type === "jobFinished") {
				return event;
			}
		}
		throw new Transient("Worker event stream ended early.");
	});
}
