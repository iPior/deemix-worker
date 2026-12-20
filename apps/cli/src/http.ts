import { setTimeout as delay } from "node:timers/promises";

// Only these errors are suitable for display. Never print response bodies,
// request URLs, parser diagnostics or arbitrary exceptions.
export class CliError extends Error {}
export class Transient extends CliError {
	constructor(message: string, readonly retryAfter = 0) {
		super(message);
	}
}

export function check(condition: unknown, message = "Invalid worker response."): asserts condition {
	if (!condition) throw new CliError(message);
}

export async function retry<T>(signal: AbortSignal, attempt: () => Promise<T>): Promise<T> {
	for (let n = 0; ; n++) {
		signal.throwIfAborted();
		try {
			return await attempt();
		} catch (error) {
			if (!(error instanceof Transient)) throw error;
			if (n === 3) throw new CliError(error.message);
			await delay(Math.max(200 * 2 ** n, error.retryAfter), undefined, { signal });
		}
	}
}

export function contentType(response: Response) {
	return response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
}

export async function* chunks(response: Response) {
	check(response.body);
	try {
		yield* response.body;
	} catch {
		throw new Transient("Connection interrupted.");
	}
}

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export class WorkerApi {
	constructor(private origin: string, private token: string, readonly signal: AbortSignal) {}

	// UUIDs are valid bearer values too. Do not turn a reflected credential
	// into a recovery ID, a request path or a local filename.
	checkReference(id: string, relativePath?: string) {
		check(id !== this.token && !relativePath?.split("/").some(part =>
			part === this.token || part.startsWith(this.token + ".")), "Unsafe job or file reference.");
	}

	async request(path: string, method = "GET", headers: Record<string, string> = {}, body?: string) {
		this.signal.throwIfAborted();
		const response = await fetch(this.origin + "/v1/jobs" + path, {
			method, body, signal: this.signal, redirect: "manual",
			headers: { authorization: "Bearer " + this.token, ...headers },
		}).catch(() => { throw new Transient("Cannot reach worker."); });

		if (response.ok) return response;
		await response.body?.cancel();
		const { status } = response;
		const message = `Worker request failed (HTTP ${status}).`;
		if (status === 429 || status === 408 || status >= 500 || (method === "DELETE" && status === 409)) {
			const wait = Number(response.headers.get("retry-after"));
			throw new Transient(message, Number.isFinite(wait) ? Math.min(60, wait) * 1000 : 0);
		}
		throw new CliError(message);
	}

	json<T>(path: string, schema: Schema<T>, options: { method?: string; body?: string; beforeSend?: () => void } = {}) {
		const { method, body, beforeSend } = options;
		const send = async () => {
			beforeSend?.();
			const response = await this.request(path, method, body ? { "content-type": "application/json" } : {}, body);
			if (response.status !== (body ? 202 : 200) || contentType(response) !== "application/json") {
				await response.body?.cancel();
				throw new CliError("Unexpected worker response.");
			}
			const json = await response.json().catch(error => {
				if (error instanceof SyntaxError) throw new CliError("Invalid JSON response.");
				throw new Transient("Connection interrupted.");
			});
			const parsed = schema.safeParse(json);
			check(parsed.success);
			return parsed.data;
		};
		// Only job creation has a body. Repeating it could create a second job.
		return body ? send() : retry(this.signal, send);
	}
}
