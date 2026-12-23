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

const restricted = { trackLimit: 5, deny() { throw new Error("Denied"); } } as ProviderTransport;
for (const method of ["get_playlist_tracks", "get_album_tracks", "get_artist_top_tracks"] as const) {
	test.each([
		0, -0, "0", "-0", "01", "-01", "+1", " 1", "1 ", "1\n", "1.0", "1e2", 1.1,
		Number.MAX_SAFE_INTEGER + 1, "9007199254740993", "-9007199254740993", null, {}, [1], true,
	])(`${method} rejects noncanonical IDs before assigning any positions %#`, async id => {
		const { gw } = new Deezer(undefined, restricted);
		const first = { SNG_ID: 2 };
		vi.spyOn(gw, "api_call").mockResolvedValue({ data: [first, { SNG_ID: id }] });
		await expect(gw[method]("42")).rejects.toThrow("Denied");
		expect(first).not.toHaveProperty("POSITION");
	});

	test.each([
		{ next: "" }, { next: false }, { next: 0 }, { prev: "" }, { prev: false },
		{ prev: "more" }, { previous: "more" }, { total: "1" }, { total: 2 }, { total: null },
	])(`${method} rejects incomplete pages before mapping %#`, async fields => {
		const { gw } = new Deezer(undefined, restricted);
		const row = { SNG_ID: 1 };
		vi.spyOn(gw, "api_call").mockResolvedValue({ data: [row], ...fields });
		await expect(gw[method]("42")).rejects.toThrow("Denied");
		expect(row).not.toHaveProperty("POSITION");
	});

	test(`${method} accepts canonical local and public IDs and requests one overflow row`, async () => {
		const { gw } = new Deezer(undefined, restricted);
		const data = [1, "-1", Number.MAX_SAFE_INTEGER, String(Number.MIN_SAFE_INTEGER)].map(SNG_ID => ({ SNG_ID }));
		const call = vi.spyOn(gw, "api_call").mockResolvedValue({ data, next: null, prev: null, total: 4 });
		expect((await gw[method]("42")).map(row => row.POSITION)).toEqual([0, 1, 2, 3]);
		expect(call).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ nb: 6 }));
	});
}

test.each(["get_playlist_tracks", "get_album_tracks", "get_artist_top"] as const)(
	"%s restricts API track pages to canonical rows and a single complete page", async method => {
		const { api } = new Deezer(undefined, restricted);
		const call = vi.spyOn(api, "call").mockResolvedValueOnce({ data: [{ id: "01" }] })
			.mockResolvedValueOnce({ data: [{ id: "1" }], prev: false })
			.mockResolvedValueOnce({ data: [{ id: "-1" }], total: 1 });
		await expect(api[method](42)).rejects.toThrow("Denied");
		await expect(api[method](42)).rejects.toThrow("Denied");
		await expect(api[method](42)).resolves.toEqual({ data: [{ id: "-1" }], total: 1 });
		expect(call).toHaveBeenCalledWith(expect.any(String), { index: 0, limit: 6 });
	}
);

test.each([[2, 1], [1, 3]])("compares all gateway rows to embedded identities before mapping %i %i", async (first, second) => {
	const { gw } = new Deezer(undefined, restricted);
	const data = [{ SNG_ID: first }, { SNG_ID: second }];
	vi.spyOn(gw, "api_call").mockResolvedValue({ data });
	await expect(gw.get_playlist_tracks("42", [1, 2])).rejects.toThrow("Denied");
	expect(data[0]).not.toHaveProperty("POSITION");
});
