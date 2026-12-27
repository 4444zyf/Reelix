import { outsideLine } from "@reelix/plugin";
import { type Reelix, type WatchState, activeDownloader, addInbox, errorMessage, fileDownload, getDownload, getTitle, mcpDownloadClient, unfiledCompleteDownloads, watchTick, tr } from "@reelix/core";
import type { JobRunner } from "./jobs.ts";

/**
 * The completion watcher (§5.3): ordinary code, no model. Polls the active downloader, files
 * routine downloads by code, and hands anything unexpected to a background agent job.
 */
export class Watcher {
	app: Reelix;
	jobs: JobRunner;
	private state: WatchState = { known: new Map() };
	private timer?: NodeJS.Timeout;
	private stopped = false;
	private inflight?: Promise<void>;
	private failingSince?: number;
	private backoffMs = 10_000;
	private notified = false;

	constructor(app: Reelix, jobs: JobRunner) {
		this.app = app;
		this.jobs = jobs;
		jobs.register("file_download", async (ctx) => {
			const hash = ctx.payload.hash as string;
			const current = getDownload(ctx.app, hash);
			if (!current || current.state === "removed" || current.state === "filed") return { state: "succeeded", summary: "Skipped: download already filed or removed." };
			const out = await fileDownload(ctx.app, hash).catch((e) => ({ filed: false, problems: [errorMessage(e)], plan: { items: [] } }) as any);
			if (out.filed) return { state: "succeeded", summary: `Filed ${out.plan.items.length} items by code.` };
			const d = getDownload(ctx.app, hash);
			// A download another agent's ask started is left to the owner: an agent job has a shell, outside that client's grant (docs/mcp-server.md §5.2).
			const client = mcpDownloadClient(ctx.app, hash);
			if (client) {
				addInbox(ctx.app, { kind: "notice", title: tr(ctx.app, "watcher.mcpFilingTitle", { client }), body: tr(ctx.app, "watcher.mcpFilingBody", { name: d?.name ?? hash, client, problems: out.problems.join("; ") }), payload: { hash, urgent: true }, dedupeKey: `mcp-filing:${hash}` });
				return { state: "succeeded", summary: `Not filed by code. Left to the owner: ${client} (another agent) started this download.` };
			}
			const t = d?.title_id ? getTitle(ctx.app, d.title_id) : undefined;
			const r = await ctx.agent(
				`A finished download needs filing and code could not do it alone.\n\nDownload: ${outsideLine(d?.name ?? "")} (hash ${hash})\nTitle: ${t ? `${t.id} ${outsideLine(t.name)} (${t.year})` : "not recorded — identify it"}\nWanted episodes: ${d?.episodes_json}\nWhere the files are now: ${outsideLine(d?.content_path ?? "")}\nWhy code stopped: ${outsideLine(out.problems.join("; "), 2000)}\n\nLoad the organise skill. Inspect the folder with your shell and media_probe, write a plan, and apply it if you are confident (organise mode=apply with explicit items, hash=${hash}). If you are not confident, post the plan with notify (wait=true) and stop. Do not touch the download folder.`,
				`File ${d?.name ?? hash}`,
			);
			if (r.parkedOn) return { state: "parked", summary: r.text, parkedOn: r.parkedOn };
			return { state: r.state === "done" ? "succeeded" : "failed", summary: r.text };
		});
		jobs.register("stalled", async (ctx) => {
			const d = getDownload(ctx.app, ctx.payload.hash);
			if (this.filmNightDownload(ctx.payload.hash)) return { state: "succeeded", summary: "Film Night handles this download's fallback." };
			const r = await ctx.agent(
				`Download "${outsideLine(d?.name ?? "")}" (hash ${ctx.payload.hash}) for ${d?.title_id ?? "an unknown title"} has made no progress for ${ctx.payload.hours} hours. Wanted episodes: ${d?.episodes_json}.\nCheck its state (download_status, seeds). Look for a healthier release of the same thing (release_search). Unless the preferences note explicitly allows automatic swaps, propose the swap with notify (wait=true, options like ["Swap to <handle>", "Keep waiting", "Remove it"]) and stop; if it allows, add the new one and remove the stalled torrent (keeping no data).`,
				`Stalled: ${d?.name ?? ctx.payload.hash}`,
			);
			return r.parkedOn ? { state: "parked", summary: r.text, parkedOn: r.parkedOn } : { state: "succeeded", summary: r.text };
		});
	}

	private filmNightDownload(hash: string): boolean {
		return !!this.app.db.prepare("SELECT 1 FROM film_night_attempts WHERE hash = ?").get(hash);
	}

	start(): void {
		this.stopped = false;
		const loop = async () => {
			if (this.stopped) return;
			const run = this.tick();
			this.inflight = run;
			try {
				await run;
			} finally {
				if (this.inflight === run) this.inflight = undefined;
			}
			if (this.stopped) return;
			this.timer = setTimeout(loop, this.failingSince ? this.backoffMs : 15_000);
		};
		this.timer = setTimeout(loop, 3_000);
	}

	stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		return this.inflight ?? Promise.resolve();
	}

	async tick(): Promise<void> {
		// No downloader running (switched off, not set up): nothing to watch, and nothing to report here.
		const d = activeDownloader(this.app);
		if (!d) return;
		let events;
		try {
			events = await watchTick(this.app, this.state);
			if (this.failingSince) this.app.emit({ type: "notice", level: "info", text: tr(this.app, "watcher.downloaderBack", { name: d.label }) });
			this.failingSince = undefined;
			this.backoffMs = 10_000;
			this.notified = false;
		} catch (e) {
			// Back off and retry; one Inbox notice after an hour, not one per attempt.
			this.failingSince ??= Date.now();
			this.backoffMs = Math.min(this.backoffMs * 2, 5 * 60_000);
			if (!this.notified && Date.now() - this.failingSince > 3600_000) {
				this.notified = true;
				addInbox(this.app, { kind: "notice", title: tr(this.app, "watcher.downloaderUnreachableTitle", { name: d.label }), body: tr(this.app, "watcher.downloaderUnreachableBody", { error: errorMessage(e) }), dedupeKey: `downloader-unreachable:${d.id}` });
			}
			return;
		}
		for (const ev of events) {
			if (ev.kind === "completed") this.jobs.enqueue("file_download", { hash: ev.hash, title: tr(this.app, "jobTitles.fileDownload") }, { dedupe: `file:${ev.hash}` });
			else if (ev.kind === "removed_outside" && !ev.filed) {
				const row = getDownload(this.app, ev.hash);
				addInbox(this.app, { kind: "notice", title: tr(this.app, "watcher.removedTitle"), body: tr(this.app, "watcher.removedBody", { name: row?.name ?? ev.hash, downloader: d.label }), payload: { hash: ev.hash }, dedupeKey: `gone:${ev.hash}` });
			} else if (ev.kind === "stalled" && !this.filmNightDownload(ev.hash)) {
				// The stalled job may add a replacement and remove this one: not for a download another agent's ask started.
				const client = mcpDownloadClient(this.app, ev.hash);
				if (client) addInbox(this.app, { kind: "notice", title: tr(this.app, "watcher.mcpStalledTitle", { client }), body: tr(this.app, "watcher.mcpStalledBody", { name: getDownload(this.app, ev.hash)?.name ?? ev.hash, client, hours: ev.hours }), payload: { hash: ev.hash, urgent: true }, dedupeKey: `mcp-stalled:${ev.hash}` });
				else this.jobs.enqueue("stalled", { hash: ev.hash, hours: ev.hours, title: tr(this.app, "jobTitles.stalled") }, { dedupe: `stalled:${ev.hash}` });
			}
		}
		for (const hash of unfiledCompleteDownloads(this.app)) {
			this.jobs.enqueue("file_download", { hash, title: tr(this.app, "jobTitles.fileDownload") }, { dedupe: `file:${hash}` });
		}
	}
}
