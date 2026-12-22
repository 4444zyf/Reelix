import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

const FFMPEG = resolve(import.meta.dirname, "../../../.tools/bin/ffmpeg");

export function makeTestJpeg(kind: "scene" | "black" | "oversized"): Buffer {
	if (kind === "black") {
		return execFileSync(FFMPEG, [
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=c=black:s=320x180:d=1",
			"-frames:v",
			"1",
			"-c:v",
			"mjpeg",
			"-q:v",
			"5",
			"-f",
			"image2pipe",
			"pipe:1",
		]);
	}
	if (kind === "oversized") {
		return execFileSync(
			FFMPEG,
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"nullsrc=s=1600x900:d=1,geq=random(1)*255:128:128",
				"-frames:v",
				"1",
				"-c:v",
				"mjpeg",
				"-q:v",
				"1",
				"-f",
				"image2pipe",
				"pipe:1",
			],
			{ maxBuffer: 10 * 1024 * 1024 },
		);
	}
	return execFileSync(FFMPEG, [
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"lavfi",
		"-i",
		"testsrc=size=640x360:rate=1",
		"-frames:v",
		"1",
		"-c:v",
		"mjpeg",
		"-q:v",
		"4",
		"-f",
		"image2pipe",
		"pipe:1",
	]);
}

export type FakeRequest = {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body: Buffer;
};

export type FakeProvidersState = {
	traceMoeStatus: number;
	traceMoeSimilarity: number;
	traceMoePreviewStatus: number;
	traceMoeRedirectTo?: string;
	traceMoeDelayMs: number;
	traceMoeActive: number;
	traceMoeMaxActive: number;
	findSceneStatus: number;
	findSceneCalls: number;
	serpApiUploadBytes: number;
	animeTraceSearchStatus: number;
	animeTraceModels: { model: string; enabled: boolean }[];
	previewJpeg: Buffer;
};

export async function startFakeProviders(previewJpeg: Buffer) {
	const requests: FakeRequest[] = [];
	const state: FakeProvidersState = {
		traceMoeStatus: 200,
		traceMoeSimilarity: 0.94,
		traceMoePreviewStatus: 200,
		traceMoeDelayMs: 0,
		traceMoeActive: 0,
		traceMoeMaxActive: 0,
		findSceneStatus: 200,
		findSceneCalls: 0,
		serpApiUploadBytes: 0,
		animeTraceSearchStatus: 200,
		animeTraceModels: [
			{ model: "disabled_model_v0", enabled: false },
			{ model: "anime_model_lovelive", enabled: true },
		],
		previewJpeg,
	};

	let baseUrl = "";

	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			const url = req.url ?? "/";
			const parsed = new URL(url, baseUrl || "http://127.0.0.1");
			requests.push({ method: req.method ?? "GET", url, headers: req.headers, body });

			// trace.moe
			if (parsed.pathname === "/trace/search") {
				state.traceMoeActive++;
				state.traceMoeMaxActive = Math.max(state.traceMoeMaxActive, state.traceMoeActive);
				const finish = () => {
					state.traceMoeActive--;
					if (state.traceMoeRedirectTo) {
						res.writeHead(302, { location: state.traceMoeRedirectTo });
						res.end();
						return;
					}
					if (state.traceMoeStatus !== 200) {
						res.writeHead(state.traceMoeStatus, {
							"content-type": "application/json",
							"retry-after": "30",
						});
						res.end(JSON.stringify({ error: `error ${state.traceMoeStatus}` }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							result: [
								{
									anilist: {
										id: 21519,
										title: { english: "Your Name.", romaji: "Kimi no Na wa.", native: "君の名は。" },
										seasonYear: 2016,
									},
									episode: 1,
									episode_start: 1,
									episode_end: 2,
									from: 123.4,
									to: 125.0,
									similarity: state.traceMoeSimilarity,
									image: `${baseUrl}/trace/image/preview1?token=signed-ephemeral`,
								},
							],
						}),
					);
				};
				if (state.traceMoeDelayMs > 0) setTimeout(finish, state.traceMoeDelayMs);
				else finish();
				return;
			}

			if (parsed.pathname === "/trace/image/preview1") {
				if (state.traceMoePreviewStatus !== 200) {
					res.writeHead(state.traceMoePreviewStatus, { "content-type": "text/plain" });
					res.end("expired");
					return;
				}
				res.writeHead(200, { "content-type": "image/jpeg" });
				res.end(state.previewJpeg);
				return;
			}

			if (parsed.pathname === "/trace/me") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ quotaUsed: 5, quota: 1000, concurrency: 1 }));
				return;
			}

			// AnimeTrace
			if (parsed.pathname === "/animetrace/v1/model/list") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ data: state.animeTraceModels }));
				return;
			}

			if (parsed.pathname === "/animetrace/v1/search") {
				if (state.animeTraceSearchStatus !== 200) {
					res.writeHead(state.animeTraceSearchStatus, { "content-type": "application/json", "retry-after": "30" });
					res.end(JSON.stringify({ error: `error ${state.animeTraceSearchStatus}` }));
					return;
				}
				const bodyText = body.toString("latin1");
				if (bodyText.includes("disabled_model_v0")) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "disabled model was selected" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						code: 0,
						data: [
							{
								character: [{ name: "Mitsuha Miyamizu", work: "Your Name." }],
							},
						],
					}),
				);
				return;
			}

			// Google Vision
			if (parsed.pathname === "/vision/v1/images:annotate") {
				const parsedBody = JSON.parse(body.toString("utf8")) as {
					requests?: { image?: { content?: string }; features?: { type?: string }[] }[];
				};
				const hasKey = Boolean(req.headers["x-goog-api-key"]);
				const hasBase64 = Boolean(parsedBody.requests?.[0]?.image?.content);
				if (!hasKey || !hasBase64) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "missing key or base64" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						responses: [
							{
								webDetection: {
									bestGuessLabels: [{ label: "Inception 2010" }],
									webEntities: [{ description: "Inception", score: 0.92 }],
									pagesWithMatchingImages: [{ url: "https://example.org/inception", pageTitle: "<b>Inception</b> (2010)" }],
								},
							},
						],
					}),
				);
				return;
			}

			// SerpApi two-step
			if (parsed.pathname === "/serpapi/image") {
				state.serpApiUploadBytes = body.length;
				if (body.length > 500 * 1024) {
					res.writeHead(413, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "image exceeds 500 KB" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ image_id: "img_abc123" }));
				return;
			}

			if (parsed.pathname === "/serpapi/search.json") {
				if (parsed.searchParams.get("engine") !== "google_lens" || parsed.searchParams.get("image_id") !== "img_abc123") {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "missing image_id" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						knowledge_graph: [{ title: "Interstellar", subtitle: "2014 film", link: "https://example.org/interstellar" }],
						visual_matches: [{ title: "Interstellar (2014) scene", source: "Example", link: "https://example.org/still" }],
					}),
				);
				return;
			}

			// SauceNAO
			if (parsed.pathname === "/saucenao/search.php") {
				const text = body.toString("latin1");
				if (!text.includes("output_type") || !text.includes("2")) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ header: { status: -1, message: "missing output_type=2" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						header: { status: 0, short_remaining: 3, long_remaining: 199 },
						results: [
							{
								header: { similarity: "91.50", index_id: 21 },
								data: {
									source: "Your Name.",
									anidb_aid: 11829,
									part: "1",
									year: "2016",
									est_time: "00:02:03",
									ext_urls: ["https://anidb.net/anime/11829"],
								},
							},
						],
					}),
				);
				return;
			}

			// find-scene
			if (parsed.pathname === "/findscene/search") {
				state.findSceneCalls++;
				const payload = JSON.parse(body.toString("utf8")) as { _token?: string; query?: string };
				if (!payload._token) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "missing _token" }));
					return;
				}
				if (state.findSceneStatus !== 200) {
					res.writeHead(state.findSceneStatus, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "boom" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						results: [
							{
								title: "The Matrix",
								year: 1999,
								timestamp_s: 1625.5,
								score: 0.93,
								line: "There is no spoon.",
							},
						],
					}),
				);
				return;
			}

			// Offline anime mapping
			if (parsed.pathname === "/mappings/anime-list-mini.json") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify([
						{ anilist_id: 21519, themoviedb_id: 372058, type: "MOVIE" },
						{ anilist_id: 11061, themoviedb_id: 46298, type: "TV", season: { tmdb: 2 }, episode_offset: -12 },
					]),
				);
				return;
			}

			res.writeHead(404);
			res.end("not found");
		});
	});

	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const addr = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${addr.port}`;

	return {
		baseUrl,
		requests,
		state,
		urls: {
			traceMoe: `${baseUrl}/trace`,
			animeTrace: `${baseUrl}/animetrace`,
			googleVision: `${baseUrl}/vision`,
			serpApi: `${baseUrl}/serpapi`,
			sauceNao: `${baseUrl}/saucenao`,
			findScene: `${baseUrl}/findscene`,
			animeMapping: `${baseUrl}/mappings/anime-list-mini.json`,
		},
		close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
	};
}
