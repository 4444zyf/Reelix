import { existsSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type PluginDefinition, isPluginDefinition } from "@reelix/plugin";

/**
 * TypeScript without a build step, with `@reelix/plugin` always mapped to Reelix's own copy
 * (docs/plugins.md §13.1). Shipped built-in plugins load natively via Node's TypeScript execution
 * so jiti/Babel is never loaded in the common case; third-party/dev plugins fall back to lazy jiti.
 * It imports nothing of Reelix beyond `@reelix/plugin`: a plugin's own process loads it too (§11.7).
 */
type JitiInstance = ReturnType<(typeof import("jiti"))["createJiti"]>;
let jiti: JitiInstance | undefined;

async function getJiti(): Promise<JitiInstance> {
	if (jiti) return jiti;
	const { createJiti } = await import("jiti");
	jiti = createJiti(import.meta.url, {
		alias: { "@reelix/plugin": fileURLToPath(import.meta.resolve("@reelix/plugin")) },
		moduleCache: false,
		fsCache: false,
		interopDefault: false,
	});
	return jiti;
}

/** Load the loader's own modules (its TypeScript compiler) now: a plugin's process does this before it refuses modules (§11.7). */
export async function prepareLoader(): Promise<void> {
	(await getJiti()).transform({ source: "export const ready: boolean = true;", filename: "prepare.ts", ts: true });
}

/** Drop the jiti/Babel reference after loading so V8 can reclaim transient transform caches. */
export function releaseLoader(): void {
	jiti = undefined;
}

function hasNativePluginPackage(root: string): boolean {
	for (let dir = root; ; dir = dirname(dir)) {
		if (existsSync(join(dir, "node_modules", "@reelix", "plugin"))) return true;
		const parent = dirname(dir);
		if (parent === dir) return false;
	}
}

/** Load the entry file. It must have exactly one export: the default `definePlugin(...)`. */
export async function loadPlugin(dir: string, entry: string, options: { native?: boolean; mappedPackages?: boolean } = {}): Promise<PluginDefinition> {
	const root = realpathSync(dir);
	const file = realpathSync(join(root, entry));
	if (!file.startsWith(root + sep)) throw new Error("the entry file is outside the plugin's folder");
	if (file.split(sep).includes("node_modules")) throw new Error("a plugin's entry cannot be under node_modules");
	const useNative = Boolean(options.native && (options.mappedPackages || hasNativePluginPackage(root)));
	const mod = (useNative ? await import(pathToFileURL(file).href) : await (await getJiti()).import(file)) as Record<string, unknown>;
	const names = Object.keys(mod);
	if (names.length !== 1 || names[0] !== "default") throw new Error(`the entry file must have exactly one export, the default; it has: ${names.join(", ") || "none"}`);
	if (!isPluginDefinition(mod.default)) throw new Error("the default export must be the result of definePlugin()");
	return mod.default;
}
