import BasePlugin from "@/plugins/base.js";
import { type Deezer } from "deezer-sdk";
import { resolveShortLink } from "./provider.js";
import { Downloader } from "./downloader.js";
import { LinkNotRecognized, LinkNotSupported } from "./errors.js";
import { generateTrackItem } from "./download-objects/generateTrackItem.js";
import { generateArtistTopItem } from "./download-objects/generateArtistTopItem.js";
import {
	generateArtistItem,
	generatePlaylistItem,
} from "./download-objects/generatePlaylistItem.js";
import { generateAlbumItem } from "./download-objects/generateAlbumItem.js";
import type { DownloadObject } from "./download-objects/DownloadObject.js";
import type { Listener } from "./types/listener.js";

async function parseLink(link: string) {
	if (link.includes("deezer.page.link")) {
		link = await resolveShortLink(
			link, "https://deezer.page.link", "https://www.deezer.com", "https://deezer.com"
		);
	}
	// Remove extra stuff
	if (link.includes("?")) link = link.slice(0, link.indexOf("?"));
	if (link.includes("&")) link = link.slice(0, link.indexOf("&"));
	if (link.endsWith("/")) link = link.slice(0, -1); // Remove last slash if present

	let link_type, link_id;
	let link_data;

	if (!link.includes("deezer")) return [link, link_type, link_id]; // return if not a deezer link

	if (link.search(/\/track\/(.+)/g) !== -1) {
		link_type = "track";
		link_id = /\/track\/(.+)/g.exec(link)[1];
	} else if (link.search(/\/playlist\/(\d+)/g) !== -1) {
		link_type = "playlist";
		link_id = /\/playlist\/(\d+)/g.exec(link)[1];
	} else if (link.search(/\/album\/(.+)/g) !== -1) {
		link_type = "album";
		link_id = /\/album\/(.+)/g.exec(link)[1];
	} else if (link.search(/\/artist\/(\d+)\/top_track/g) !== -1) {
		link_type = "artist_top";
		link_id = /\/artist\/(\d+)\/top_track/g.exec(link)[1];
	} else if (link.search(/\/artist\/(\d+)\/(.+)/g) !== -1) {
		link_data = /\/artist\/(\d+)\/(.+)/g.exec(link);
		link_type = `artist_${link_data[2]}`;
		link_id = link_data[1];
	} else if (link.search(/\/artist\/(\d+)/g) !== -1) {
		link_type = "artist";
		link_id = /\/artist\/(\d+)/g.exec(link)[1];
	}

	return [link, link_type, link_id];
}

async function generateDownloadObject(
	dz: Deezer,
	link: string,
	bitrate: number,
	plugins: Record<string, BasePlugin> = {},
	listener: Listener
): Promise<DownloadObject | DownloadObject[]> {
	let link_type: string | null = null;
	let link_id: string | null = null;

	// Restricted sessions cannot enter short-link resolution or plugins.
	if (dz.transport && !/^https:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?playlist\/[1-9]\d*\/?$/.test(link)) {
		dz.transport.deny();
	}
	[link, link_type, link_id] = await parseLink(link);

	// Link is not deezer - try to find a plugin that can handle it
	if (!link_type || !link_id) {
		for (const pluginName in plugins) {
			const downloadObject = await plugins[pluginName].generateDownloadObject(
				dz,
				link,
				bitrate,
				listener
			);

			if (downloadObject) return downloadObject;
		}

		throw new LinkNotRecognized(link);
	}

	if (link_type === "track") return generateTrackItem(dz, link_id, bitrate);
	if (link_type === "album") return generateAlbumItem(dz, link_id, bitrate);
	if (link_type === "playlist")
		return generatePlaylistItem(dz, link_id, bitrate);
	if (link_type === "artist")
		return generateArtistItem(dz, link_id, bitrate, listener, "all");
	if (link_type === "artist_top")
		return generateArtistTopItem(dz, link_id, bitrate);
	if (link_type.startsWith("artist_")) {
		const tab = link_type.slice(7);
		return generateArtistItem(dz, link_id, bitrate, listener, tab);
	}
	throw new LinkNotSupported(link);
}

const itemgen = {
	generateTrackItem,
	generateAlbumItem,
	generatePlaylistItem,
	generateArtistItem,
	generateArtistTopItem,
};

export * as decryption from "./decryption.js";
export * from "./credentials.js";
export * from "./plugins/index.js";
export * from "./settings.js";
export * as tagger from "./tagger.js";
export * from "./types/index.js";
export * as utils from "./utils/index.js";
export * from "./download-objects/index.js";

// Exporting the organized objects
export { Downloader, generateDownloadObject, itemgen, parseLink };
