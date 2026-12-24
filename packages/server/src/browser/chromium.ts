import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Find the configured Chromium, a system install, or a Playwright download. */
export function findChromium(configured?: string): string | undefined {
	if (configured) return executable(configured) ? configured : undefined;
	for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) if (executable(p)) return p;
	const pw = join(homedir(), ".cache/ms-playwright");
	if (existsSync(pw)) {
		for (const d of readdirSync(pw).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
			for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) if (executable(join(pw, d, sub))) return join(pw, d, sub);
		}
	}
	return undefined;
}
