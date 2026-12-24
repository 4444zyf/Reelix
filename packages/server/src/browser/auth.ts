import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Config, type Reelix, originAllowed, ReelixError } from "@reelix/core";
import { COOKIE, validSession } from "../auth.ts";

export const BROWSER_GRANT_COOKIE = "reelix_browser_grant";
const FRAME_DESTINATIONS = new Set(["iframe", "frame", "embed", "object", "fencedframe"]);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export type PluginProfile = { plugin: string; profile: string };
export type TabOwner =
	| { kind: "owner" }
	| { kind: "agent"; threadId: string; profile?: PluginProfile }
	| { kind: "plugin"; plugin: string; profile: string; generation: object }
	| { kind: "ephemeral"; handoffId: string; attemptGen: number };

export type AccessTab = { id: string; owner: TabOwner; rootTabId: string; handoff?: { id: string; active: boolean } };
export type ViewBinding = { handoffId: string; attemptGen: number; rootTabId: string };
type Grant = ViewBinding & { cookieHash: string; sessionHash: string; expires: number };
export type BrowserRevocation = { handoffId: string } | { sessionHash: string } | "all";

export type BrowserActor =
	| { kind: "owner"; sessionHash: string; handoffId?: string; diagnostic?: boolean }
	| { kind: "agent"; threadId: string; profile?: PluginProfile }
	| { kind: "plugin"; plugin: string; generation: object };

function cookieValue(header: string | undefined, name: string): string | undefined {
	const matches = (header ?? "").split(";").map((entry) => entry.trim()).filter((entry) => entry.startsWith(name + "="));
	return matches.length === 1 ? matches[0]!.slice(name.length + 1) : undefined;
}

export function browserRequestProblem(app: { config: Config }, header: (name: string) => string | undefined, method: string, requireOrigin = false): string | undefined {
	const origin = header("origin");
	const site = header("sec-fetch-site");
	if (requireOrigin && origin) {
		try {
			const url = new URL(origin);
			if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) return "cross-site request refused";
		} catch {
			return "cross-site request refused";
		}
	}
	if (origin !== undefined ? !originAllowed(app, origin, header("host")) : requireOrigin || (method !== "GET" && !!site && site !== "same-origin")) {
		return "cross-site request refused";
	}
	if (FRAME_DESTINATIONS.has(header("sec-fetch-dest") ?? "")) return "Reelix's API is not shown inside a frame";
	return undefined;
}

export function browserOwner(app: Reelix, cookies: string | undefined): Extract<BrowserActor, { kind: "owner" }> | undefined {
	const session = cookieValue(cookies, COOKIE);
	return session && validSession(app, cookies) ? { kind: "owner", sessionHash: hash(session) } : undefined;
}

export function browserGrantToken(cookies: string | undefined): string | undefined {
	return cookieValue(cookies, BROWSER_GRANT_COOKIE);
}

export function browserGrantCookie(value: string, maxAge: number, secure: boolean): string {
	return `${BROWSER_GRANT_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/api/browser; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

const sameProfile = (a?: PluginProfile, b?: PluginProfile) => a?.plugin === b?.plugin && a?.profile === b?.profile;

export class BrowserAuthorization<T extends AccessTab> {
	private grants = new Map<string, Grant>();
	private revocationListeners = new Set<(revocation: BrowserRevocation) => void>();

	private tab: (id: string) => T | undefined;

	constructor(tab: (id: string) => T | undefined) {
		this.tab = tab;
	}

	private grantKey(sessionHash: string, handoffId: string): string {
		return `${sessionHash}:${handoffId}`;
	}

	onRevocation(listener: (revocation: BrowserRevocation) => void): () => void {
		this.revocationListeners.add(listener);
		return () => this.revocationListeners.delete(listener);
	}

	issueViewGrant(actor: Extract<BrowserActor, { kind: "owner" }>, binding: ViewBinding, ttlSeconds: number, secure: boolean): string {
		const now = Date.now();
		const maxAge = Math.max(1, Math.min(3600, Math.floor(ttlSeconds)));
		this.revokeHandoff(binding.handoffId);
		for (const [key, grant] of this.grants) if (grant.expires <= now) this.grants.delete(key);
		const token = randomBytes(32).toString("base64url");
		this.grants.set(this.grantKey(actor.sessionHash, binding.handoffId), { ...binding, sessionHash: actor.sessionHash, cookieHash: hash(token), expires: now + maxAge * 1000 });
		return browserGrantCookie(token, maxAge, secure);
	}

	revokeHandoff(handoffId: string): void {
		for (const [key, grant] of this.grants) if (grant.handoffId === handoffId) this.grants.delete(key);
		for (const listener of this.revocationListeners) listener({ handoffId });
	}

	revokeSession(sessionHash: string): void {
		for (const [key, grant] of this.grants) if (grant.sessionHash === sessionHash) this.grants.delete(key);
		for (const listener of this.revocationListeners) listener({ sessionHash });
	}

	clear(): void {
		this.grants.clear();
		for (const listener of this.revocationListeners) listener("all");
	}

	listVisible(tab: T, actor: BrowserActor): boolean {
		return actor.kind === "owner" && tab.owner.kind !== "ephemeral" && (tab.owner.kind !== "plugin" || actor.diagnostic === true || tab.handoff?.active === true);
	}

	authorizeTabAccess(actor: BrowserActor, tabId: string, token?: string): T {
		const tab = this.tab(tabId);
		if (!tab || !this.canAccess(actor, tab, token)) throw new ReelixError("not_found", "no such tab");
		return tab;
	}

	private canAccess(actor: BrowserActor, tab: T, token?: string): boolean {
		const { owner } = tab;
		if (owner.kind === "ephemeral") {
			if (actor.kind !== "owner" || !token || token.length !== 43) return false;
			const grant = this.grants.get(this.grantKey(actor.sessionHash, owner.handoffId));
			return !!grant && grant.expires > Date.now() && grant.sessionHash === actor.sessionHash
				&& grant.handoffId === owner.handoffId && grant.attemptGen === owner.attemptGen && grant.rootTabId === tab.rootTabId
				&& timingSafeEqual(Buffer.from(grant.cookieHash), Buffer.from(hash(token)));
		}
		if (actor.kind === "owner") return actor.handoffId === undefined || (tab.handoff?.active === true && tab.handoff.id === actor.handoffId);
		if (actor.kind === "plugin") return owner.kind === "plugin" && owner.plugin === actor.plugin && owner.generation === actor.generation;
		if (owner.kind === "plugin") return !!actor.profile && sameProfile(actor.profile, owner);
		return owner.kind === "agent" && owner.threadId === actor.threadId && sameProfile(actor.profile, owner.profile);
	}
}
