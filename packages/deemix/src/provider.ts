import { providerHooks, providerUrl } from "deezer-sdk";
import got from "got";
import { DeemixError, DownloadCanceled } from "./errors.js";

export async function resolveShortLink(
	link: string, origin: string, ...redirectOrigins: string[]
) {
	try {
		const url = providerUrl(link, origin);
		const response = await got.get(url, {
			hooks: providerHooks(origin, ...redirectOrigins),
		});
		return response.url;
	} catch {
		throw new DeemixError("Could not resolve provider link");
	}
}

// Rebuild diagnostics from known categories. Never pass through a request,
// response, original stack, cause or provider-controlled error message.
export function safeFailure(error: unknown, message: string) {
	if (error instanceof DownloadCanceled) return new DownloadCanceled();
	const code = (error as NodeJS.ErrnoException)?.code;
	if (code === "ENOSPC" || code === "EDQUOT") {
		return Object.assign(new DeemixError(`${code}: Storage exhausted`), { code });
	}
	return new DeemixError(message);
}
