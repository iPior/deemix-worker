import type { Hooks, Options } from "got";
import { DeezerError } from "./errors.js";

export function providerUrl(input: string, expectedOrigin?: string): URL {
	const url = URL.parse(input);
	if (
		!url || url.protocol !== "https:" || url.username || url.password ||
		(expectedOrigin && url.origin !== expectedOrigin)
	) {
		throw new DeezerError("Invalid provider destination");
	}
	return url;
}

// Pin each chain to its original origin, including port. Only public,
// unauthenticated short links opt in to other canonical web origins.
export function providerHooks(destination: string, ...publicOrigins: string[]): Partial<Hooks> {
	const origin = providerUrl(destination).origin;
	function check({ url }: Options) {
		const target = providerUrl(String(url));
		if (target.origin !== origin && !publicOrigins.includes(target.origin)) {
			throw new DeezerError("Disallowed provider destination");
		}
	}
	return { beforeRequest: [check], beforeRedirect: [check] };
}

/** A restricted session has one transport for its entire lifetime, including
 * optional lookups. The caller owns resource accounting and terminal denial. */
export interface ProviderTransport {
	readonly trackLimit: number;
	observe(response: unknown): void;
	deny(): never;
	retry(repeated: boolean): void;
	json(kind: "api" | "gateway" | "media", url: URL, body?: unknown, cookie?: string): Promise<unknown>;
	destination(input: string): URL;
	stream(input: string): AsyncIterable<Buffer>;
	write(path: string, chunks: AsyncIterable<Buffer>): Promise<void>;
}
