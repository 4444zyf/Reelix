import { type Config, ReelixError } from "@reelix/core";
import type { BrowserContextOptions } from "playwright-core";

export const LOOPBACK_BYPASS = "localhost,127.0.0.1,[::1]";

export function browserProxy(config: Config, options: { model?: string; plugin?: string; bypass?: string } = {}): BrowserContextOptions["proxy"] {
	const { proxy } = config;
	const selected = options.model !== undefined
		? (proxy.models[options.model] ?? "none")
		: options.plugin !== undefined
			? (proxy.per_service[options.plugin] ?? (proxy.use_for.includes(options.plugin) ? "default" : undefined) ?? proxy.per_service.browser ?? (proxy.use_for.includes("browser") ? "default" : "none"))
			: (proxy.per_service.browser ?? (proxy.use_for.includes("browser") ? "default" : "none"));
	const address = selected === "default" ? proxy.default : selected;
	if (!address || address === "none") return undefined;
	try {
		const url = new URL(address.replace(/^socks:/i, "socks5:"));
		if (!["http:", "https:", "socks4:", "socks5:"].includes(url.protocol) || !url.hostname) throw new Error();
		const authenticated = !!(url.username || url.password);
		if (authenticated && url.protocol.startsWith("socks")) {
			throw new ReelixError("unsupported_proxy", "Chromium does not support authenticated SOCKS proxies. Choose HTTP(S) or an unauthenticated SOCKS proxy.");
		}
		return {
			server: `${url.protocol}//${url.host}`,
			...(authenticated ? { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) } : {}),
			...(options.bypass ? { bypass: options.bypass } : {}),
		};
	} catch (error) {
		if (error instanceof ReelixError) throw error;
		throw new ReelixError("unsupported_proxy", "Use a valid HTTP(S), SOCKS4, or SOCKS5 proxy address for Chromium.");
	}
}
