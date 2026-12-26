import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MCP_QUESTION_MS, MCP_RUN_LIMITS, type McpClient, ReelixError, type addDownload, approvalRequest, checkMcpRun, collectionDetailAnswer, collectionsListAnswer, countMcpTool, destructiveApproval, downloadsAnswer, errorMessage, libraryAnswer, mcpActor, prepareInput, redactDeep, runOperation, titleAnswer, tr, trendingAnswer } from "@reelix/core";
import { type ToolContext, ownerApproves, textResult } from "./tools.ts";

type AnyTool = ToolDefinition<any, any, any>;

/**
 * The tools of an outside agent's ask (docs/mcp-server.md §5.2): a list, not the assistant's tools minus some. The registry
 * checks the same list again for the `mcp:` actor, whatever tool asks.
 */
export function buildMcpTools(tc: ToolContext, o: { client: McpClient; skillDirs: string[] }): AnyTool[] {
	const app = tc.app;
	const actor = mcpActor(tc.actor)!;
	const run = async (name: string, input: unknown, toolCallId: string, signal?: AbortSignal) => runOperation(app, name, input, { actor: tc.actor, requestId: `${tc.threadId}:${toolCallId}`, signal });
	/** Answers built from named fields, then redacted through every string (§4.2). */
	const fields = (answer: unknown) => textResult(JSON.stringify(redactDeep(app, answer), null, 1));
	const guarded =
		<P>(fn: (id: string, p: P, signal?: AbortSignal) => Promise<ReturnType<typeof textResult>>) =>
		async (id: string, p: P, signal?: AbortSignal) => {
			try {
				return await fn(id, p, signal);
			} catch (e) {
				throw new Error(app.redact(errorMessage(e)));
			}
		};
	const op = (name: string) => app.operations.get(name)!;
	const tool = (name: string, description: string, parameters: unknown, execute: (id: string, p: any, signal?: AbortSignal) => Promise<ReturnType<typeof textResult>>): AnyTool => ({ name, label: name, description, parameters, execute: guarded(execute) }) as AnyTool;

	const tools: AnyTool[] = [
		tool("title_find", `${op("title.find").summary}. ${op("title.find").description}`, op("title.find").input, async (id, p, signal) => fields(titleAnswer(app, (await run("title.find", p, id, signal)).output as never))),
		tool("title_trending", op("title.trending").summary, op("title.trending").input, async (id, p, signal) => fields(trendingAnswer((await run("title.trending", p, id, signal)).output as never))),
		tool("library_list", "Titles in the library: id, kind, name, original name, year, how many files. `query` narrows by name.", Type.Object({ query: Type.Optional(Type.String()) }), async (id, p: { query?: string }, signal) => fields(libraryAnswer((await run("library.list", {}, id, signal)).output as never, p.query))),
		tool("collections_list", "The owner's collections: id, name, notes, locked state, and owned/missing counts.", Type.Object({ query: Type.Optional(Type.String()) }), async (id, p: { query?: string }, signal) => fields(collectionsListAnswer((await run("collections.list", p.query ? { query: p.query } : {}, id, signal)).output as never, p.query))),
		tool("collections_get", "Read one collection's notes, custom order, members, ownership status and item notes.", Type.Object({ id: Type.String(), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), async (id, p: { id: string; limit?: number; offset?: number }, signal) => fields(collectionDetailAnswer((await run("collections.get", p, id, signal)).output as never))),
		tool("download_status", "Reelix's downloads, or one by hash: hash, name, title, state, progress, size, estimate.", Type.Object({ hash: Type.Optional(Type.String()) }), async (id, p: { hash?: string }, signal) => fields(downloadsAnswer((await run("download.status", p.hash ? { hash: p.hash } : { all_titles: true }, id, signal)).output as never))),
		tool("release_search", `${op("release.search").summary}. ${op("release.search").description}`, op("release.search").input, async (id, p, signal) => textResult((await run("release.search", p, id, signal)).text)),
		tool("release_files", `${op("release.files").summary}.`, op("release.files").input, async (id, p, signal) => textResult((await run("release.files", p, id, signal)).text)),
		tool(
			"download_remove",
			"Remove one of Reelix's downloads from the downloader, optionally with its data. The owner is asked first and decides; end your turn when the tool says they were asked.",
			Type.Object({ hash: Type.String(), delete_data: Type.Optional(Type.Boolean()) }),
			async (id, p: { hash: string; delete_data?: boolean }, signal) => {
				const remove = op("download.remove");
				const input = prepareInput(remove, p);
				try {
					return textResult((await run(remove.name, input, id, signal)).text);
				} catch (error) {
					if (!(error instanceof ReelixError) || error.code !== "approval_required") throw error;
				}
				const approval = await destructiveApproval(remove, { app, actor: tc.actor, requestId: `${tc.threadId}:${id}`, signal }, input);
				if (!approval) throw new Error("The download could not be previewed for approval.");
				signal?.throwIfAborted();
				const client = checkMcpRun(app, actor);
				return (await ownerApproves(tc, signal, {
					title: tr(app, "mcp.approvalTitle", { client: client.name }),
					body: approval.text,
					request: approvalRequest(remove.name, input, tc.actor, new Date(Date.now() + MCP_QUESTION_MS + MCP_RUN_LIMITS.work_ms).toISOString(), approval.target),
					what: approval.text,
					again: "call download_remove with the same input again",
					againLater: "",
				}))!;
			},
		),
		tool("read", "Read one of the skills listed in your instructions (its SKILL.md). Nothing else can be read here.", Type.Object({ path: Type.String() }), async (_id, p: { path: string }, signal) => {
			signal?.throwIfAborted();
			checkMcpRun(app, actor);
			countMcpTool(app, actor.run!);
			return textResult(readSkill(o.skillDirs, p.path));
		}),
	];
	if (o.client.may_download) {
		tools.push(
			tool(
				"download_add",
				"Add a chosen release (a handle from release_search) to the downloader for a known title, recording why. Checks free space and the file list itself.",
				Type.Object({
					handle: Type.String({ description: "release handle from release_search" }),
					title_id: Type.String({ description: "movie:123 / tv:456 from title_find" }),
					episodes: Type.Optional(Type.Array(Type.Object({ season: Type.Integer({ minimum: 0 }), episode: Type.Integer({ minimum: 0 }) }), { description: "episodes wanted from this release; omit for a film or a whole pack" })),
					reason: Type.Optional(Type.String({ description: "one sentence: why this release" })),
					only_files: Type.Optional(Type.Array(Type.Integer())),
					skip_files: Type.Optional(Type.Array(Type.Integer())),
				}),
				async (id, p, signal) => {
					const { hash, name, adopted, started, files, size, skipped_files } = (await run("download.add", p, id, signal)).output as Awaited<ReturnType<typeof addDownload>>;
					return fields({ hash, name, adopted, started, files, size, skipped_files });
				},
			),
		);
	}
	return tools;
}

/** A skill's file, only inside the skill folders this session was given. */
function readSkill(dirs: string[], path: string): string {
	const file = resolve(path);
	const dir = dirs.find((d) => file === join(d, "SKILL.md"));
	if (!dir || realpathSync(file) !== join(realpathSync(dir), "SKILL.md")) throw new Error("Only the listed skills can be read here.");
	return readFileSync(file, "utf8");
}
