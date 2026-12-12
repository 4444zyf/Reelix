import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Reelix, http, proxyFor } from "@reelix/core";

/** A TMDB poster path as TMDB writes it: "/abc.jpg". */
export const POSTER_PATH = /^\/[A-Za-z0-9_.-]+\.(jpg|png|webp)$/;

/**
 * A TMDB poster kept in cache/posters, fetched by the server (through the proxy) the first time, so the owner's
 * phone need not reach TMDB (§10). Undefined when TMDB has no such poster; throws when TMDB cannot be reached.
 */
export async function posterFile(app: Reelix, path: string, size = "w342"): Promise<string | undefined> {
	if (!POSTER_PATH.test(path)) return undefined;
	const dir = join(app.paths.cache, "posters");
	const file = join(dir, `${size}${path.replace(/\//g, "_")}`);
	if (existsSync(file)) return file;
	const res = await http(`${app.config.tmdb.image_base_url.replace(/\/+$/, "")}/${size}${path}`, { proxy: proxyFor(app.config, "tmdb"), timeoutMs: 20_000 });
	if (!res.ok) return undefined;
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, await res.bytes());
	return file;
}
