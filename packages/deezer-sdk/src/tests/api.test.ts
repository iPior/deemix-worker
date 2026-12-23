import got from "got";
import { Deezer } from "../deezer.js";
import { DataException } from "../errors.js";

vi.mock("got", () => ({ default: { get: vi.fn() } }));

const title = "MONTERO (Call Me By Your Name)";
const track = {
	id: 1283264142, title, title_short: title, title_version: "", type: "track", readable: true,
	isrc: "USSM12100531", duration: 120, rank: 0, explicit_lyrics: false, link: "", share: "",
	explicit_content_lyrics: 0, explicit_content_cover: 0, preview: "", md5_image: "",
	track_position: 1, disk_number: 1, release_date: "", bpm: 90, gain: 0, available_countries: ["CA"],
	track_token: "synthetic", artist: { type: "artist", id: 2, name: "artist", picture: "" },
	album: { type: "album", id: 1, title: "album", link: "", cover: "", cover_small: "", cover_medium: "",
		cover_big: "", cover_xl: "", md5_image: "", tracklist: "" },
};

test.each(["1283264142", "isrc:USSM12100531"])("retrieves and validates a track by %s", async key => {
	vi.mocked(got.get).mockReturnValue({ json: async () => track } as ReturnType<typeof got.get>);
	const { api } = new Deezer();
	const fetchTrack = () => key.startsWith("isrc:") ? api.getTrackByISRC(track.isrc) : api.getTrack(track.id);
	expect((await fetchTrack()).title).toBe(title);
	expect(got.get).toHaveBeenLastCalledWith("https://api.deezer.com/track/" + key, expect.anything());
	vi.mocked(got.get).mockReturnValue({ json: async () => ({ ...track, alternative: { ...track, id: "bad" } }) } as ReturnType<typeof got.get>);
	await expect(fetchTrack()).rejects.toThrow(DataException);
});
