import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, SocketAddress } from "node:net";
import { connect } from "node:tls";
import type { ProviderTransport } from "deezer-sdk";

export const MiB = 1024 * 1024;
const forbidden = new BlockList();
for (const cidr of [
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.0.0.0/24", "192.0.2.0/24", "192.31.196.0/24", "192.52.193.0/24", "192.88.99.0/24",
	"192.168.0.0/16", "192.175.48.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
	"224.0.0.0/3", "2001::/23", "2001:db8::/32", "2002::/16", "2620:4f:8000::/48", "3fff::/20",
]) {
	const [address, prefix] = cidr.split("/");
	forbidden.addSubnet(address!, Number(prefix), address!.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(address: string) {
	if (isIP(address) === 4) return !forbidden.check(address);
	// Only global unicast. This also excludes translated and mapped IPv4.
	return isIP(address) === 6 && !address.includes("%") && /^[23][a-f\d]{3}:/i.test(address)
		&& !forbidden.check(address, "ipv6");
}

class Unavailable extends Error {}

type Exchange = IncomingMessage & { framed: Promise<boolean> };

const hosts = { api: "api.deezer.com", gateway: "www.deezer.com", media: "media.deezer.com" };
type Purpose = keyof typeof hosts;

function boundedStructure(value: unknown, depth = 0): boolean {
	if (!value || typeof value !== "object") return true;
	const children = Object.values(value);
	return depth < 16 && children.length <= 512 && children.every(child => boundedStructure(child, depth + 1));
}

// One instance per process. A terminal denial exits synchronously even inside
// an optional lookup or while sibling tracks are awaiting a response.
export class TrialTransport implements ProviderTransport {
	readonly trackLimit = 5;
	private attempts = 64;
	private retries = 3;
	private remaining = 512 * MiB;
	protected readonly cdns: ReadonlySet<string> = new Set();
	protected readonly inactivity: number = 15_000;

	constructor(
		readonly deny: () => never, readonly write: ProviderTransport["write"],
		private readonly secrets: string[] = [],
	) {}

	// Observe bounded JSON before the SDK maps, drops or replaces tokens.
	// Retain old values across refresh, only in the one-job child.
	observe(response: unknown) {
		if (!response || typeof response !== "object") return;
		for (const [key, value] of Object.entries(response)) {
			if (typeof value === "object") this.observe(value);
			if (typeof value !== "string" || !value || !/^(?:checkForm|(?:access_|license_|track_|api_)?token)$/i.test(key)) continue;
			if (this.secrets.includes(value)) continue;
			if (this.secrets.length >= 128 || Buffer.byteLength(value) > 4096) return this.deny();
			this.secrets.push(value);
		}
	}

	retry(repeated: boolean) {
		if (repeated || --this.retries < 0) this.deny();
	}

	destination(input: string) {
		if (typeof input !== "string" || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?]|$)/i.test(input)) return this.deny();
		const url = URL.parse(input);
		if (!url || !this.cdns.has(url.hostname) || !this.allowed(url)) return this.deny();
		return url;
	}

	private allowed(url: URL) {
		return url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash
			&& !isIP(url.hostname.replace(/^\[|\]$/g, ""));
	}

	protected answers(hostname: string) {
		return lookup(hostname, { all: true, verbatim: true });
	}

	protected async resolve(hostname: string) {
		const answers = await this.answers(hostname);
		if (!answers.length || answers.some(({ address }) => !publicAddress(address))) return this.deny();
		return answers[0]!.address;
	}

	protected dial(host: string, servername: string) {
		return connect({ host, servername, port: 443, rejectUnauthorized: true });
	}

	private async open(url: URL, body?: unknown, cookie?: string) {
		if (--this.attempts < 0) return this.deny();
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("Timeout")), this.inactivity);
		});
		let address: string;
		try {
			address = await Promise.race([timeout, this.resolve(url.hostname)]);
		} finally {
			clearTimeout(timer);
		}
		const pinned = new SocketAddress({ address, family: isIP(address) === 6 ? "ipv6" : "ipv4" });
		const socket = this.dial(pinned.address, url.hostname);
		socket.setTimeout(this.inactivity, () => socket.destroy(new Error("Timeout")));
		return new Promise<Exchange>((resolve, reject) => {
			socket.once("error", reject);
			socket.once("close", () => reject(new Error("Disconnected")));
			socket.once("secureConnect", () => {
				if (!socket.authorized || socket.remoteAddress !== pinned.address) return socket.destroy();
				// The HTTP parser can report a complete message and then emit
				// an error for trailing bytes. Wait for the dedicated peer to
				// close, including bytes arriving in a separate TLS record.
				let failed = false;
				let response: IncomingMessage | undefined;
				let header: Buffer = Buffer.alloc(0);
				let bodyBytes: number | undefined;
				const framed = new Promise<boolean>(finish => {
					socket.once("error", () => { failed = true; });
					socket.once("close", () => {
						const size = response?.headers["content-length"];
						finish(!failed && socket.readableEnded && (size === undefined || Number(size) === bodyBytes));
					});
				});
				socket.on("data", (chunk: Buffer) => {
					if (response?.complete) {
						failed = true;
						socket.destroy();
						return;
					}
					if (bodyBytes !== undefined) bodyBytes += chunk.length;
					else {
						header = Buffer.concat([header, chunk]);
						const end = header.indexOf("\r\n\r\n");
						if (end >= 0) {
							bodyBytes = header.length - end - 4;
							header = Buffer.alloc(0);
						}
					}
				});
				// Hand HTTP only the already authenticated socket. No agent,
				// second resolution, ambient proxy or connection reuse.
				const req = request(url, {
					createConnection: () => socket,
					maxHeaderSize: 16 * 1024,
					method: body === undefined ? "GET" : "POST",
					headers: {
						"accept-encoding": "identity", connection: "close",
						...(cookie && { cookie }), ...(body !== undefined && { "content-type": "application/json" }),
					},
				}, message => {
					response = message;
					// The wire request already said Connection: close. Detach
					// the parser at the declared length without locally closing
					// the connection. There is no agent to reuse this socket.
					req.shouldKeepAlive = true;
					resolve(Object.assign(message, { framed }));
				});
				// Keep the strict byte ceiling but never let Node omit late
				// framing or encoding headers after its field-count cutoff.
				req.maxHeadersCount = 0;
				req.on("information", () => socket.destroy());
				req.on("error", error => {
					failed = true;
					reject(error);
				});
				req.on("upgrade", () => socket.destroy());
				req.end(JSON.stringify(body));
			});
		});
	}

	private async *read(url: URL, limit: number, body?: unknown, cookie?: string): AsyncGenerator<Buffer> {
		try {
			for (let hops = 0; ; hops++) {
				const response = await this.open(url, body, cookie);
				const { location, "content-encoding": encoding, "content-length": length } = response.headers;
				// Check individual fields before yielding any bytes, including
				// duplicate lines that could be hidden by header coalescing.
				const codings = response.headersDistinct?.["transfer-encoding"];
				if (codings && (length !== undefined || codings.length !== 1 || codings[0]?.toLowerCase() !== "chunked")) this.deny();
				if ((encoding !== undefined && encoding !== "identity") || Number(length) > Math.min(limit, this.remaining)) this.deny();
				const status = response.statusCode!;
				let size = 0;
				for await (const chunk of response) {
					size += chunk.length;
					this.remaining -= chunk.length;
					if (size > limit || this.remaining < 0) this.deny();
					if (status === 200) yield chunk;
				}
				if (!response.complete || !(await response.framed) || (length !== undefined && size !== Number(length))) this.deny();
				if (status === 200) return;
				if (status === 401 || status === 403) this.deny();
				if (![301, 302, 303, 307, 308].includes(status)) throw new Unavailable("Provider unavailable");
				// Never replay a credentialed request or submit a form twice.
				if (location && /^(?:[a-z]+:)?[\\/]{2}[^/]*@/i.test(location)) return this.deny();
				const next = location && URL.parse(location, url.href);
				if (body !== undefined || cookie || hops >= 2 || !next || next.origin !== url.origin || !this.allowed(next)) return this.deny();
				url = next;
			}
		} catch (error) {
			if (error instanceof Unavailable) throw error;
			return this.deny();
		}
	}

	async json(kind: Purpose, url: URL, body?: unknown, cookie?: string) {
		if (!this.allowed(url) || url.hostname !== hosts[kind] || (cookie && kind !== "gateway")) return this.deny();
		const bytes: Buffer[] = [];
		for await (const chunk of this.read(url, 2 * MiB, body, cookie)) bytes.push(chunk);
		try {
			const data: unknown = JSON.parse(Buffer.concat(bytes).toString());
			if (!boundedStructure(data)) return this.deny();
			return data;
		} catch {
			return this.deny();
		}
	}

	stream(input: string) {
		return this.read(this.destination(input), 128 * MiB);
	}
}
