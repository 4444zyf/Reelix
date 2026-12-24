import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Reelix } from "@reelix/core";

/** Single-user login (§7.3): scrypt password hash, HMAC-signed HttpOnly SameSite=Strict cookie. */

export function hashPassword(pw: string): string {
	const salt = randomBytes(16);
	const h = scryptSync(pw, salt, 32);
	return `scrypt$${salt.toString("base64")}$${h.toString("base64")}`;
}

export function verifyPassword(pw: string, stored: string | undefined): boolean {
	if (!stored?.startsWith("scrypt$")) return false;
	const [, salt, hash] = stored.split("$");
	const h = scryptSync(pw, Buffer.from(salt!, "base64"), 32);
	const want = Buffer.from(hash!, "base64");
	return want.length === h.length && timingSafeEqual(h, want);
}

function sessionSecret(app: Reelix): string {
	let s = app.secrets["web.session_secret"];
	if (!s) {
		s = randomBytes(32).toString("base64url");
		app.setSecret("web.session_secret", s);
	}
	return s;
}

export const COOKIE = "reelix_session";
const MAX_AGE_S = 30 * 86400;

export function makeSessionCookie(app: Reelix, secure: boolean): string {
	const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
	// Signing with the password hash too means changing the password logs every session out.
	const body = `v1.${exp}`;
	const sig = createHmac("sha256", sessionSecret(app) + (app.secrets["web.password_hash"] ?? "")).update(body).digest("base64url");
	return `${COOKIE}=${body}.${sig}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_S}${secure ? "; Secure" : ""}`;
}

export function clearCookie(): string {
	return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export function validSession(app: Reelix, cookieHeader: string | undefined): boolean {
	if (!cookieHeader || !app.secrets["web.password_hash"]) return false;
	const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookieHeader);
	if (!m) return false;
	const parts = m[1]!.split(".");
	if (parts.length !== 3) return false;
	const [v, exp, sig] = parts as [string, string, string];
	if (Number(exp) < Date.now() / 1000) return false;
	const want = createHmac("sha256", sessionSecret(app) + app.secrets["web.password_hash"]).update(`${v}.${exp}`).digest("base64url");
	return want.length === sig.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

/** Wrong attempts per address: five, then 15 minutes of waiting. Each door keeps its own count, so none can lock another. */
export class AttemptLimit {
	private attempts = new Map<string, { n: number; until: number }>();
	allowed(address: string): boolean {
		const a = this.attempts.get(address);
		return !a || a.until < Date.now() || a.n < 5;
	}
	failed(address: string): void {
		const now = Date.now();
		if (this.attempts.size > 64) for (const [k, entry] of this.attempts) if (entry.until < now) this.attempts.delete(k);
		const a = this.attempts.get(address);
		if (!a || a.until < now) this.attempts.set(address, { n: 1, until: now + 15 * 60_000 });
		else a.n++;
	}
	succeeded(address: string): void {
		this.attempts.delete(address);
	}
}
