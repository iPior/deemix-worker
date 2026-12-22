import { SpotifyApi, type AccessToken } from "@spotify/web-api-ts-sdk";
import { providerUrl } from "deezer-sdk";
import { DeemixError } from "../errors.js";

// The SDK's built-in client credentials strategy uses global fetch directly,
// bypassing the SDK's configured fetch and redirect policy.
export function createSpotifyClient(clientId: string, clientSecret: string) {
	let cached: AccessToken | null = null;
	async function requestToken(): Promise<AccessToken> {
		try {
			const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
			const response = await fetch("https://accounts.spotify.com/api/token", {
				method: "POST",
				redirect: "error",
				headers: {
					Authorization: "Basic " + basic,
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: "grant_type=client_credentials",
			});
			if (response.ok) {
				const token = (await response.json()) as AccessToken;
				if (typeof token.access_token === "string" && token.expires_in > 0) {
					return { ...token, expires: Date.now() + token.expires_in * 1000 };
				}
			}
		} catch {
			// Drop fetch and JSON errors, which can include response data.
		}
		throw new DeemixError("Spotify authentication failed");
	}

	return new SpotifyApi({
		setConfiguration() {},
		async getAccessToken() {
			return cached;
		},
		async getOrCreateAccessToken() {
			if (!cached || cached.expires <= Date.now()) cached = await requestToken();
			return cached;
		},
		removeAccessToken() {
			cached = null;
		},
	}, {
		async fetch(input, options) {
			try {
				const url = providerUrl(String(input), "https://api.spotify.com");
				return await fetch(url.href, { ...options, redirect: "error" });
			} catch {
				throw new DeemixError("Spotify request failed");
			}
		},
		responseValidator: {
			async validateResponse(response) {
				if (!response.ok) {
					throw Object.assign(new DeemixError("Spotify request rejected"), {
						status: response.status,
					});
				}
			},
		},
		deserializer: {
			async deserialize<T>(response: Response) {
				try {
					return await response.json() as T;
				} catch {
					throw new DeemixError("Invalid Spotify response");
				}
			},
		},
	});
}
