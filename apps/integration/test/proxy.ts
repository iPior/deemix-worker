import { statSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { vi } from "vitest";

export const prefix = 64 * 1024;
export type Fault = "interrupt" | "corrupt";

interface Exchange {
	method: string;
	path: string;
	body: string;
	cursor?: string | string[];
	range?: string;
	status?: number;
	contentRange?: string;
}

export function proxy(origin: () => string, output: string, fault?: Fault) {
	const requests: Exchange[] = [];
	let cutAfter: string | undefined;
	let transfers = 0;
	const errors: Error[] = [];

	async function relay(reply: IncomingMessage, client: ServerResponse, call: Exchange) {
		call.status = reply.statusCode!;
		call.contentRange = reply.headers["content-range"];
		client.writeHead(call.status, reply.headers);

		// End the first stream at a complete fileReady frame, even if the
		// worker coalesced several events into one chunk.
		if (fault === "interrupt" && !cutAfter && call.path.endsWith("/events")) {
			let frames = "";
			reply.setEncoding("utf8");
			for await (const chunk of reply) {
				frames += chunk;
				const match = /id: (\d+)\ndata: [^\n]*"type":"fileReady"[^\n]*\n\n/.exec(frames);
				if (match) {
					cutAfter = match[1];
					client.end(frames.slice(0, match.index + match[0].length));
					return;
				}
			}
			throw new Error("Worker stream ended before fileReady");
		}

		const file = /^\/v1\/jobs\/([^/]+)\/files\/([^/]+)$/.exec(call.path);
		if (file && call.status === 200) {
			transfers++;
			if (fault === "interrupt" && transfers === 1) {
				const bytes = await buffer(reply);
				client.write(bytes.subarray(0, prefix));
				const partial = join(output, `.deemix-worker-${file[1]}-${file[2]}.part`);
				// Keep the real Content-Length and reset only after the client
				// has persisted a known, nonempty prefix.
				await vi.waitFor(() => {
					if (statSync(partial).size !== prefix) throw new Error("Waiting for partial transfer");
				}, { timeout: 5000 });
				client.destroy();
				return;
			}
			if (fault === "corrupt" && transfers === 2) {
				const bytes = await buffer(reply);
				bytes[0] = bytes[0]! ^ 1;
				client.end(bytes);
				return;
			}
		}
		reply.pipe(client);
	}

	const server = createServer((client, response) => {
		const { method, url, headers } = client;
		const call: Exchange = {
			method: method!, path: url!, body: "", cursor: headers["last-event-id"], range: headers.range,
		};
		requests.push(call);
		if (url === "/v1/jobs") client.on("data", chunk => { call.body += chunk; });
		const upstream = request(origin() + url, { method, headers, agent: false }, reply => {
			reply.on("error", () => response.destroy());
			relay(reply, response, call).catch(error => {
				// Forced teardown can abort the worker stream while we read a frame.
				if (server.listening) errors.push(error);
				response.destroy();
			});
		});
		upstream.on("error", () => response.destroy());
		response.on("close", () => upstream.destroy());
		client.pipe(upstream);
	});
	return { server, requests, errors, get cutAfter() { return cutAfter; } };
}
