import { TrialTransport } from "./trial-transport.js";
import { trialWriter } from "./trial-storage.js";
import { basename, join } from "node:path";
import { Deezer } from "deezer-sdk";
import { createDeemixRunner } from "./deemix.js";
import { storageFull } from "./files.js";
import type { ProviderMessage, ProviderRequest } from "./provider.js";

function send(message: ProviderMessage) {
	process.send!(message);
}

function authenticated(session: Deezer) {
	const user = session.currentUser;
	return session.loggedIn && typeof user?.id === "number" && Number.isSafeInteger(user.id) && user.id > 0
		&& typeof user.license_token === "string" && user.license_token.trim() !== "";
}

// One request per process. Only the offline fixture installs this handler.
// No raw engine events, exceptions, credentials or absolute paths go back.
export function serveProvider(generate?: Parameters<typeof createDeemixRunner>[1]) {
	process.once("disconnect", () => process.exit(1));
	process.once("message", async ({ job, directory, arl }: ProviderRequest) => {
		// Optional lookups can swallow errors and other tracks may be in flight.
		// Stop this one-job child synchronously. The parent treats closure
		// without a result as a private failure and waits before advancing.
		const fail = () => process.exit(1);
		const own = (name: string) => new Promise<void>(resolve => {
			function confirm(value: unknown) {
				if (value !== name) return;
				process.off("message", confirm);
				resolve();
			}
			process.on("message", confirm);
			send({ type: "own", name });
		});
		const secrets = [arl, directory];
		const writer = trialWriter(directory, own, fail, () => process.exit(2), secrets);
		const session = new Deezer(fail, new TrialTransport(fail, writer, secrets));
		try {
			if (!await session.loginViaArl(arl) || !authenticated(session)) return send({ type: "failed" });
		} catch {
			return send({ type: "failed" });
		}

		// Wait for the parent to confirm the login deadline hasn't elapsed.
		process.once("message", async () => {
			const runner = createDeemixRunner(session, generate, { valid: () => authenticated(session), expire: fail });
			try {
				const result = await runner(job, new AbortController().signal, percent => {
					send({ type: "progress", percent });
				}, {
					directory,
					track: fail,
					complete(path) {
						const name = basename(path);
						if (join(directory, name) !== path || !/^track-\d+\.(mp3|flac)$/.test(name)) return fail();
						send({ type: "file", name });
					},
				});
				if (!authenticated(session)) return fail();
				send({ type: "done", result });
			} catch (error) {
				if (!authenticated(session)) return fail();
				send({ type: storageFull(error) ? "storage" : "failed" });
			}
		});
		send({ type: "authenticated" });
	});
}
