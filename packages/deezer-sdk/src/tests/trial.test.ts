import { Deezer, type ProviderTransport } from "../index.js";

const rows = Array.from({ length: 5 }, (_, i) => ({ SNG_ID: i + 1 }));
function tracks(results: unknown) {
	const transport = { trackLimit: 5, deny() { throw new Error("Denied"); } } as ProviderTransport;
	const { gw } = new Deezer(undefined, transport);
	const request = vi.spyOn(gw, "api_call").mockResolvedValue(results);
	return { response: gw.get_playlist_tracks("42"), request };
}
test("requests one overflow row and preserves each position at the five-track boundary", async () => {
	const { request, response } = tracks({ data: rows, total: 5 });
	expect((await response).map(track => track.POSITION)).toEqual([0, 1, 2, 3, 4]);
	expect(request).toHaveBeenCalledWith("playlist.getSongs", { PLAYLIST_ID: "42", nb: 6 });
});
test.each([
	{ data: [...rows, { SNG_ID: 6 }] }, { data: rows, total: 6 }, { data: rows, next: "more" },
	{ data: [{}] }, { data: [{ SNG_ID: [1] }] }, { data: null }, { data: "invalid" },
])("rejects an oversized, truncated or malformed list before mapping %#", async results => {
	await expect(tracks(results).response).rejects.toThrow("Denied");
});
