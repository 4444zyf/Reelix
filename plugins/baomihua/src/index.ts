import { existsSync } from "node:fs";
import { OperationError, SETTINGS, Type, definePlugin } from "@reelix/plugin";
import { buildPlayArgs, parseSearchOutput, parseSourcesOutput, runBmh, validateCliPath, validateSshTarget } from "./bmh.ts";

const SEAM = "reelix:player@1";

export default definePlugin({
	config: Type.Object({
		cli_path: Type.Optional(Type.String({ [SETTINGS.required]: true })),
		ssh_target: Type.Optional(Type.String({ [SETTINGS.advanced]: true })),
		credentials_id: Type.Optional(Type.String({ [SETTINGS.advanced]: true })),
	}),
	async activate(ctx, settings) {
		const cliPath = settings.cli_path?.trim() ?? "";
		const sshTarget = settings.ssh_target?.trim() || undefined;
		const credentialsId = settings.credentials_id?.trim() || undefined;
		const pathErr = cliPath ? validateCliPath(cliPath) : undefined;
		const sshErr = sshTarget ? validateSshTarget(sshTarget) : undefined;

		if (cliPath) {
			await ctx.provide(SEAM, {
				id: "baomihua",
				label: ctx.t("label"),
				needsMediaServer: false,
				links: async (requests) => requests.map(() => null),
				canPlay: async (requests) => (pathErr || sshErr ? requests.map(() => false) : requests.map((r) => buildPlayArgs(r, { credentialsId }) !== null)),
				play: async (req, call) => {
					if (pathErr) return { ok: false, message: pathErr };
					if (sshErr) return { ok: false, message: sshErr };
					const args = buildPlayArgs(req, { credentialsId });
					if (!args) return { ok: false, message: "NetEase Popcorn needs a TMDB ID or a configured credentials ID with a media server item ID." };
					const res = await runBmh({ cliPath, sshTarget }, args, { signal: call.signal, timeoutMs: 15_000 });
					if (res.ok) return { ok: true, ...(res.stdout.trim() ? { message: res.stdout.trim().slice(0, 300) } : {}) };
					const hint = res.enoent
						? sshTarget
							? "Ensure ssh is installed and configured for passwordless access."
							: `CLI executable not found at "${cliPath}".`
						: "Check that NetEase Popcorn is running and CLI access is enabled in its settings.";
					return { outcome: "unavailable", message: `${res.error ?? "bmh failed."} ${hint}` };
				},
			});
		}

		await ctx.operation({
			name: "sources",
			summary: "List media sources configured in NetEase Popcorn (bmh list-filter-sources)",
			effect: "read",
			input: Type.Object({}),
			async run() {
				if (!cliPath) throw new OperationError("not_configured", "NetEase Popcorn CLI path is not configured.");
				if (pathErr) throw new OperationError("invalid_input", pathErr);
				if (sshErr) throw new OperationError("invalid_input", sshErr);
				const res = await runBmh({ cliPath, sshTarget }, ["list-filter-sources"], { signal: ctx.signal, timeoutMs: 10_000 });
				if (!res.ok) throw new OperationError("unavailable", res.error ?? "Failed to read sources from bmh.");
				return parseSourcesOutput(res.stdout);
			},
			toText: (o: { sources: { id: string; name?: string; type?: string }[]; raw: string }) =>
				o.sources.length ? o.sources.map((s) => `${s.id}${s.name ? ` | ${s.name}` : ""}${s.type ? ` (${s.type})` : ""}`).join("\n") : o.raw || "No sources reported.",
		});

		await ctx.operation({
			name: "search",
			summary: "Search titles inside NetEase Popcorn (bmh search --keyword)",
			effect: "read",
			input: Type.Object({ keyword: Type.String() }),
			async run(i) {
				if (!cliPath) throw new OperationError("not_configured", "NetEase Popcorn CLI path is not configured.");
				if (pathErr) throw new OperationError("invalid_input", pathErr);
				if (sshErr) throw new OperationError("invalid_input", sshErr);
				const keyword = i.keyword.trim();
				if (!keyword) throw new OperationError("invalid_input", "keyword must not be empty.");
				const res = await runBmh({ cliPath, sshTarget }, ["search", "--keyword", keyword], { signal: ctx.signal, timeoutMs: 10_000 });
				if (!res.ok) throw new OperationError("unavailable", res.error ?? "Failed to search with bmh.");
				return parseSearchOutput(res.stdout);
			},
			toText: (o: { results: unknown[]; raw: string }) => (o.results.length ? JSON.stringify(o.results, null, 2) : o.raw || "No matches."),
		});

		await ctx.check("baomihua", async () => {
			if (!cliPath) {
				return {
					state: "not_used",
					cause: { key: "checks.not_set_up" },
					action: { label: { key: "checks.set_up" }, setting: "cli_path" },
					raw: "not configured (optional)",
					cause_id: "setup",
				};
			}
			if (pathErr || sshErr) {
				return {
					state: "failed",
					cause: { key: "checks.bad_config" },
					impact: { key: "checks.off" },
					action: { label: { key: "checks.set_up" }, setting: pathErr ? "cli_path" : "ssh_target" },
					raw: pathErr ?? sshErr!,
					cause_id: "setup",
				};
			}
			if (!sshTarget && /[\\/]/.test(cliPath) && !existsSync(cliPath)) {
				return {
					state: "failed",
					cause: { key: "checks.not_found", values: { path: cliPath } },
					impact: { key: "checks.off" },
					action: { label: { key: "checks.set_up" }, setting: "cli_path" },
					raw: `missing executable: ${cliPath}`,
					cause_id: "unreachable",
				};
			}
			const res = await runBmh({ cliPath, sshTarget }, ["list-filter-sources"], { signal: ctx.signal, timeoutMs: 10_000 });
			if (res.ok) {
				return { state: "passed", cause: { key: "checks.ok" }, raw: res.stdout.trim().slice(0, 200) || "bmh ready" };
			}
			if (res.enoent) {
				return {
					state: "failed",
					cause: { key: sshTarget ? "checks.ssh_missing" : "checks.not_found", values: { path: cliPath } },
					impact: { key: "checks.off" },
					action: { label: { key: "checks.set_up" }, setting: "cli_path" },
					raw: res.error ?? "executable not found",
					cause_id: "unreachable",
				};
			}
			return {
				state: "failed",
				cause: { key: "checks.unreachable" },
				impact: { key: "checks.off" },
				action: { label: { key: "checks.set_up" }, setting: "cli_path" },
				raw: res.error ?? "bmh returned an error",
				cause_id: "unreachable",
			};
		});
	},
});
