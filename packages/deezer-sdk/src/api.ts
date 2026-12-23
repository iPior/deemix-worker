import type { ProviderTransport } from "./transport.js";
import got from "got";
import { providerHooks, validateTrackPage } from "./transport.js";
import { CookieJar } from "tough-cookie";
import {
	APIError,
	DataException,
	IndividualAccountChangedNotAllowedException,
	InvalidQueryException,
	InvalidTokenException,
	ItemsLimitExceededException,
	MissingParameterException,
	PermissionException,
	WrongParameterException,
} from "./errors.js";
import { SearchOrder, type APIAlbum, type APIOptions } from "./index.js";
import { trackSchema, type DeezerTrack } from "./schema/track-schema.js";

type APIArgs = Record<string | number, string | number>;

export class API {
	httpHeaders: { "User-Agent": string };
	cookieJar: CookieJar;
	access_token: string | null;

	constructor(cookieJar: CookieJar, headers: { "User-Agent": string }, private readonly transport?: ProviderTransport) {
		this.httpHeaders = headers;
		this.cookieJar = cookieJar;
		this.access_token = null;
	}

	async call(endpoint: string, args: APIArgs = {}, repeated = false): Promise<unknown> {
		if (this.access_token) args = { ...args, access_token: this.access_token };

		let response;
		try {
			if (this.transport) {
				const url = new URL("https://api.deezer.com/" + endpoint);
				for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
				response = await this.transport.json("api", url);
			} else response = await got
				.get("https://api.deezer.com/" + endpoint, {
					searchParams: args,
					cookieJar: this.cookieJar,
					headers: this.httpHeaders,
					hooks: providerHooks("https://api.deezer.com"),
				})
				.json();
		} catch (e) {
			if (this.transport) throw new APIError("Deezer API request failed");
			if (
				[
					"ECONNABORTED",
					"ECONNREFUSED",
					"ECONNRESET",
					"ENETRESET",
					"ETIMEDOUT",
				].includes(e.code)
			) {
				await new Promise((resolve) => setTimeout(resolve, 2000)); // sleep(2000ms)
				return this.call(endpoint, args, true);
			}
			throw new APIError("Deezer API request failed");
		}

		this.transport?.observe(response);
		if (response?.error) {
			// Only data absence and the two bounded transient codes are
			// non-terminal for restricted sessions, including optional lookups.
			if (![4, 700, 800].includes(response.error.code)) this.transport?.deny();
			switch (response.error.code) {
				case 4:
				case 700:
					this.transport?.retry(repeated);
					await new Promise((resolve) => setTimeout(resolve, 5000));
					return this.call(endpoint, args, true);
				case 100:
					throw new ItemsLimitExceededException("Item limit exceeded");
				case 200:
					throw new PermissionException("Permission denied");
				case 300:
					throw new InvalidTokenException("Invalid access token");
				case 500:
					throw new WrongParameterException("Invalid parameter");
				case 501:
					throw new MissingParameterException("Missing parameter");
				case 600:
					throw new InvalidQueryException("Invalid query");
				case 800:
					throw new DataException("Data unavailable");
				case 901:
					throw new IndividualAccountChangedNotAllowedException("Account change denied");
				default:
					throw new APIError("Deezer API request rejected");
			}
		}

		return response;
	}

	// -----===== Tracks =====-----

	async getTrack(song_id: string | number): Promise<DeezerTrack> {
		const response = await this.call(`track/${song_id}`);
		const track = trackSchema.safeParse(response);
		if (!track.success) throw new DataException("Invalid track response");
		return track.data;
	}

	getTrackByISRC(isrc: string): Promise<DeezerTrack> {
		return this.getTrack(`isrc:${isrc}`);
	}

	// -----===== Albums =====-----

	async get_album(album_id: string | number): Promise<APIAlbum> {
		return this.call(`album/${album_id}`) as Promise<APIAlbum>;
	}

	get_album_by_UPC(upc: string) {
		return this.get_album(`upc:${upc}`);
	}

	get_album_comments(album_id: number, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`album/${album_id}/comments`, { index, limit });
	}

	get_album_fans(album_id: number, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 100;
		return this.call(`album/${album_id}/fans`, { index, limit });
	}

	private async trackPage(endpoint: string, index: number, limit: number) {
		if (!this.transport) return this.call(endpoint, { index, limit });
		if (index !== 0) this.transport.deny();
		const page = await this.call(endpoint, { index, limit: this.transport.trackLimit + 1 });
		validateTrackPage(this.transport, page, "id");
		return page;
	}

	get_album_tracks(album_id: number, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || -1;
		return this.trackPage(`album/${album_id}/tracks`, index, limit);
	}

	// -----===== Artists =====-----

	get_artist(artist_id) {
		return this.call(`artist/${artist_id}`);
	}

	get_artist_top(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.trackPage(`artist/${artist_id}/top`, index, limit);
	}

	get_artist_albums(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || -1;
		return this.call(`artist/${artist_id}/albums`, { index, limit });
	}

	get_artist_comments(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`artist/${artist_id}/comments`, { index, limit });
	}

	get_artist_fans(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 100;
		return this.call(`artist/${artist_id}/fans`, { index, limit });
	}

	get_artist_related(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 20;
		return this.call(`artist/${artist_id}/related`, { index, limit });
	}

	get_artist_radio(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`artist/${artist_id}/radio`, { index, limit });
	}

	get_artist_playlists(artist_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || -1;
		return this.call(`artist/${artist_id}/playlists`, { index, limit });
	}

	// -----===== Charts =====-----

	get_chart(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}`, { index, limit });
	}

	get_chart_tracks(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}/tracks`, { index, limit });
	}

	get_chart_albums(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}/albums`, { index, limit });
	}

	get_chart_artists(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}/artists`, { index, limit });
	}

	get_chart_playlists(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}/playlists`, { index, limit });
	}

	get_chart_podcasts(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`chart/${genre_id}/podcasts`, { index, limit });
	}

	get_comment(comment_id) {
		return this.call(`comment/${comment_id}`);
	}

	get_editorials(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call("editorial", { index, limit });
	}

	get_editorial(genre_id = 0) {
		return this.call(`editorial/${genre_id}`);
	}

	get_editorial_selection(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`editorial/${genre_id}/selection`, { index, limit });
	}

	get_editorial_charts(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`editorial/${genre_id}/charts`, { index, limit });
	}

	get_editorial_releases(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`editorial/${genre_id}/releases`, { index, limit });
	}

	// -----===== Genres =====-----

	get_genres(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call("genre", { index, limit });
	}

	get_genre(genre_id = 0) {
		return this.call(`genre/${genre_id}`);
	}

	get_genre_artists(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`genre/${genre_id}/artists`, { index, limit });
	}

	get_genre_radios(genre_id = 0, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`genre/${genre_id}/radios`, { index, limit });
	}

	get_infos() {
		return this.call("infos");
	}

	get_options() {
		return this.call("options");
	}

	// -----===== Playlists =====-----

	get_playlist(playlist_id) {
		return this.call(`playlist/${playlist_id}`, this.transport ? { limit: this.transport.trackLimit + 1 } : {});
	}

	get_playlist_comments(album_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call(`playlist/${album_id}/comments`, { index, limit });
	}

	get_playlist_fans(album_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 100;
		return this.call(`playlist/${album_id}/fans`, { index, limit });
	}

	get_playlist_tracks(album_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || -1;
		return this.trackPage(`playlist/${album_id}/tracks`, index, limit);
	}

	get_playlist_radio(album_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 100;
		return this.call(`playlist/${album_id}/radio`, { index, limit });
	}

	get_radios(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 10;
		return this.call("radio", { index, limit });
	}

	get_radios_genres(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call("radio/genres", { index, limit });
	}

	get_radios_top(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 50;
		return this.call("radio/top", { index, limit });
	}

	get_radios_lists(options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call("radio/lists", { index, limit });
	}

	get_radio(radio_id) {
		return this.call(`radio/${radio_id}`);
	}

	get_radio_tracks(radio_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 40;
		return this.call(`radio/${radio_id}/tracks`, { index, limit });
	}

	_generate_search_advanced_query(filters) {
		let query = "";
		if (filters.artist) query += `artist:"${filters.artist}" `;
		if (filters.album) query += `album:"${filters.album}" `;
		if (filters.track) query += `track:"${filters.track}" `;
		if (filters.label) query += `label:"${filters.label}" `;
		if (filters.dur_min) query += `dur_min:"${filters.dur_min}" `;
		if (filters.dur_max) query += `dur_max:"${filters.dur_max}" `;
		if (filters.bpm_min) query += `bpm_min:"${filters.bpm_min}" `;
		if (filters.bpm_max) query += `bpm_max:"${filters.bpm_max}" `;
		return query.trim();
	}

	_generate_search_args(query, options: APIOptions = {}) {
		const strict = options.strict || false;
		const order = options.order || SearchOrder.RANKING;
		const index = options.index || 0;
		const limit = options.limit || 25;
		const args: APIArgs = { q: query, index, limit };
		if (strict) args.strict = "on";
		if (order) args.order = order;
		return args;
	}

	// -----===== Search =====-----

	search(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search", args);
	}

	advanced_search(filters, options: APIOptions = {}) {
		const query = this._generate_search_advanced_query(filters);
		return this.search(query, options);
	}

	search_album(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/album", args);
	}

	search_artist(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/artist", args);
	}

	search_playlist(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/playlist", args);
	}

	search_radio(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/radio", args);
	}

	search_track(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/track", args);
	}

	search_user(query, options: APIOptions = {}) {
		const args = this._generate_search_args(query, options);
		return this.call("search/user", args);
	}

	get_user(user_id) {
		return this.call(`user/${user_id}`);
	}

	get_user_albums(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/albums`, { index, limit });
	}

	get_user_artists(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/artists`, { index, limit });
	}

	get_user_flow(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/flow`, { index, limit });
	}

	get_user_following(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/followings`, { index, limit });
	}

	get_user_followers(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/followers`, { index, limit });
	}

	get_user_playlists(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/playlists`, { index, limit });
	}

	get_user_radios(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/radios`, { index, limit });
	}

	get_user_tracks(user_id, options: APIOptions = {}) {
		const index = options.index || 0;
		const limit = options.limit || 25;
		return this.call(`user/${user_id}/tracks`, { index, limit });
	}

	// Extra calls

	async get_countries_charts() {
		const temp: any = await this.get_user_playlists("637006841", {
			index: 0,
			limit: -1,
		});
		const result = temp.data.sort((a, b) => a.title.localeCompare(b.title)); // Sort all playlists
		if (!result[0].title.startsWith("Top")) result.shift(); // Remove loved tracks playlist
		return result;
	}

	async get_track_id_from_metadata(artist, track, album) {
		artist = artist.replace("–", "-").replace("’", "'");
		track = track.replace("–", "-").replace("’", "'");
		album = album.replace("–", "-").replace("’", "'");

		let resp: any = await this.advanced_search({ artist, track, album });
		if (resp.data.length) return resp.data[0].id;

		resp = await this.advanced_search({ artist, track });
		if (resp.data.length) return resp.data[0].id;

		// Try removing version
		if (
			track.indexOf("(") !== -1 &&
			track.indexOf(")") !== -1 &&
			track.indexOf("(") < track.indexOf(")")
		) {
			resp = await this.advanced_search({ artist, track: track.split("(")[0] });
			if (resp.data.length) return resp.data[0].id;
		} else if (track.indexOf(" - ") !== -1) {
			resp = await this.advanced_search({
				artist,
				track: track.split(" - ")[0],
			});
			if (resp.data.length) return resp.data[0].id;
		}

		return "0";
	}
}
