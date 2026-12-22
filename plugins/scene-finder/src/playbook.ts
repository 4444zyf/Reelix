import { readdirSync } from "node:fs";
import { join } from "node:path";
import { OperationError, type OperationPreview, outsideLine } from "@reelix/plugin";
import {
	atomicWriteFile,
	commitPlaybookTxUnsafe,
	ensureDir,
	formatPlaybookFile,
	makeId,
	readJsonFile,
	readTextFile,
	safeUnlink,
	sha256Hex,
	utf8Bytes,
	withStoreLock,
} from "./store.ts";
import type { EvidenceRef, PlaybookApplyTx, PlaybookProposal, PlaybookSnapshot, ProposalsFile } from "./types.ts";

export const MAX_PLAYBOOK_BYTES = 4096;
export const MAX_PLAYBOOK_RULES = 25;
export const MAX_OPEN_PROPOSALS = 20;
export const MAX_TOTAL_PROPOSALS = 50;
export const MAX_SNAPSHOTS = 20;

const PLAYBOOK_FILE = "playbook.md";
const PROPOSALS_FILE = "proposals.json";
const SNAPSHOTS_DIR = "playbook-history";
const VERSION_HEADER = /^<!--\s*scene-finder-playbook\s+version=(\d+)\s+updated=([^\s]+)\s*-->\r?\n?/;
const RULE_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
const RULE_ID_LINE = /^\s*[-*+]\s+\[(R\d{3,})\]\s*/;

export type PlaybookState = {
	version: number;
	content: string;
	contentHash: string;
	createdAt: string;
	rulesCount: number;
	bytes: number;
	history: PlaybookSnapshot[];
};

export function countPlaybookRules(content: string): number {
	return content.split("\n").filter((line) => RULE_LINE.test(line)).length;
}

export function validatePlaybookContent(content: string): { bytes: number; rulesCount: number } {
	const bytes = utf8Bytes(content);
	const rulesCount = countPlaybookRules(content);
	if (bytes > MAX_PLAYBOOK_BYTES) {
		throw new OperationError("playbook_too_large", `Playbook exceeds ${MAX_PLAYBOOK_BYTES} bytes (got ${bytes}).`);
	}
	if (rulesCount > MAX_PLAYBOOK_RULES) {
		throw new OperationError("playbook_too_many_rules", `Playbook exceeds ${MAX_PLAYBOOK_RULES} rules (got ${rulesCount}).`);
	}
	return { bytes, rulesCount };
}

function parsePlaybookFile(raw: string | undefined): { version: number; updatedAt: string; content: string } {
	if (!raw) return { version: 0, updatedAt: "", content: "" };
	const match = VERSION_HEADER.exec(raw);
	if (!match) return { version: 1, updatedAt: "", content: raw };
	return {
		version: Number(match[1]) || 1,
		updatedAt: match[2] ?? "",
		content: raw.slice(match[0].length),
	};
}

function isSnapshot(v: unknown): v is PlaybookSnapshot | null {
	return Boolean(v && typeof v === "object" && !Array.isArray(v) && Number.isInteger((v as PlaybookSnapshot).version) && typeof (v as PlaybookSnapshot).content === "string");
}

function isProposalsFile(v: unknown): v is ProposalsFile {
	return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as ProposalsFile).schemaVersion === 1 && Array.isArray((v as ProposalsFile).proposals));
}

function snapshotPath(rootDir: string, version: number): string {
	return join(rootDir, SNAPSHOTS_DIR, `v${String(version).padStart(5, "0")}.json`);
}

function readSnapshots(rootDir: string): PlaybookSnapshot[] {
	const dir = join(rootDir, SNAPSHOTS_DIR);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const snapshots: PlaybookSnapshot[] = [];
	for (const name of names) {
		if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
		const snap = readJsonFile<PlaybookSnapshot | null>(join(dir, name), () => null, isSnapshot);
		if (snap) {
			snapshots.push(snap);
		}
	}
	return snapshots.sort((a, b) => b.version - a.version).slice(0, MAX_SNAPSHOTS);
}

function writeSnapshotUnsafe(rootDir: string, version: number, content: string, createdAt: string): void {
	const dir = join(rootDir, SNAPSHOTS_DIR);
	ensureDir(dir);
	const snapshot: PlaybookSnapshot = {
		version,
		content,
		contentHash: sha256Hex(content),
		bytes: utf8Bytes(content),
		createdAt: createdAt || new Date().toISOString(),
	};
	atomicWriteFile(snapshotPath(rootDir, version), JSON.stringify(snapshot));
	const all = readSnapshotsUnsafeAll(rootDir);
	for (const old of all.slice(MAX_SNAPSHOTS)) {
		safeUnlink(snapshotPath(rootDir, old.version));
	}
}

function readSnapshotsUnsafeAll(rootDir: string): PlaybookSnapshot[] {
	const dir = join(rootDir, SNAPSHOTS_DIR);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.filter((name) => name.endsWith(".json") && !name.includes(".tmp."))
		.map((name) => readJsonFile<PlaybookSnapshot | null>(join(dir, name), () => null, isSnapshot))
		.filter((s): s is PlaybookSnapshot => Boolean(s))
		.sort((a, b) => b.version - a.version);
}

function readPlaybookCurrent(rootDir: string): { version: number; updatedAt: string; content: string; contentHash: string } {
	const parsed = parsePlaybookFile(readTextFile(join(rootDir, PLAYBOOK_FILE)));
	return {
		...parsed,
		contentHash: sha256Hex(parsed.content),
	};
}

function loadProposalsUnsafe(rootDir: string): ProposalsFile {
	return readJsonFile<ProposalsFile>(join(rootDir, PROPOSALS_FILE), () => ({ schemaVersion: 1, proposals: [] }), isProposalsFile);
}

function saveProposalsUnsafe(rootDir: string, file: ProposalsFile): void {
	atomicWriteFile(join(rootDir, PROPOSALS_FILE), JSON.stringify({ schemaVersion: 1, proposals: file.proposals }));
}

function nextRuleId(content: string): string {
	let maxId = 0;
	for (const line of content.split("\n")) {
		const m = RULE_ID_LINE.exec(line);
		if (m) maxId = Math.max(maxId, Number(m[1]!.slice(1)) || 0);
	}
	return `R${String(maxId + 1).padStart(3, "0")}`;
}

export function applyRuleOperation(
	content: string,
	op: "add" | "update" | "remove",
	ruleText: string,
	targetRuleId?: string,
): string {
	const lines = content ? content.split("\n") : [];
	if (op === "add") {
		const id = nextRuleId(content);
		const trimmed = content.trimEnd();
		return `${trimmed ? `${trimmed}\n` : ""}- [${id}] ${ruleText}`;
	}
	if (!targetRuleId) {
		throw new OperationError("invalid_input", `Operation "${op}" requires targetRuleId.`);
	}
	const needle = `[${targetRuleId}]`;
	const index = lines.findIndex((line) => line.includes(needle));
	if (index === -1) {
		throw new OperationError("not_found", `Playbook rule ${targetRuleId} was not found.`);
	}
	if (op === "update") {
		lines[index] = `- [${targetRuleId}] ${ruleText}`;
		return lines.join("\n");
	}
	lines.splice(index, 1);
	return lines.join("\n").trimEnd();
}

export function buildUnifiedDiff(before: string, after: string): string {
	const a = before ? before.split("\n") : [];
	const b = after ? after.split("\n") : [];
	const out: string[] = [];
	const max = Math.max(a.length, b.length);
	for (let i = 0; i < max; i++) {
		const left = a[i];
		const right = b[i];
		if (left === right) {
			if (left !== undefined) out.push(`  ${left}`);
		} else {
			if (left !== undefined) out.push(`- ${left}`);
			if (right !== undefined) out.push(`+ ${right}`);
		}
	}
	return out.join("\n");
}

function pruneProposals(proposals: PlaybookProposal[]): PlaybookProposal[] {
	if (proposals.length <= MAX_TOTAL_PROPOSALS) return proposals;
	const closed = proposals
		.filter((p) => p.status !== "open")
		.sort((a, b) => Date.parse(a.decidedAt ?? a.createdAt) - Date.parse(b.decidedAt ?? b.createdAt));
	const removeCount = proposals.length - MAX_TOTAL_PROPOSALS;
	const toDrop = new Set(closed.slice(0, removeCount).map((p) => p.id));
	return proposals.filter((p) => !toDrop.has(p.id));
}

export function getPlaybook(rootDir: string): PlaybookState {
	const current = readPlaybookCurrent(rootDir);
	const bytes = utf8Bytes(current.content);
	const rulesCount = countPlaybookRules(current.content);
	return {
		version: current.version,
		content: current.content,
		contentHash: current.contentHash,
		createdAt: current.updatedAt,
		rulesCount,
		bytes,
		history: readSnapshots(rootDir),
	};
}

export function listProposals(
	rootDir: string,
	status: "open" | "approved" | "rejected" | "all" = "open",
): { proposals: PlaybookProposal[]; openCount: number; totalCount: number } {
	const file = loadProposalsUnsafe(rootDir);
	const openCount = file.proposals.filter((p) => p.status === "open").length;
	const totalCount = file.proposals.length;
	const filtered = status === "all" ? file.proposals : file.proposals.filter((p) => p.status === status);
	return {
		proposals: [...filtered].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
		openCount,
		totalCount,
	};
}

export type ProposeRuleInput = {
	title: string;
	op: "add" | "update" | "remove";
	targetRuleId?: string;
	ruleText: string;
	rationale: string;
	evidenceIds: string[];
};

export async function proposeRule(
	rootDir: string,
	input: ProposeRuleInput,
	signal?: AbortSignal,
): Promise<{ proposal: PlaybookProposal; repeated: boolean }> {
	signal?.throwIfAborted();
	const title = outsideLine(input.title, 100);
	const ruleText = input.op === "remove" ? "" : outsideLine(input.ruleText, 240);
	const rationale = outsideLine(input.rationale, 300);
	const targetRuleId = input.targetRuleId ? outsideLine(input.targetRuleId, 20) : undefined;
	if (!title) throw new OperationError("invalid_input", "Proposal title is required.");
	if (input.op !== "remove" && !ruleText) throw new OperationError("invalid_input", "Rule text is required.");
	if (!rationale) throw new OperationError("invalid_input", "Rationale is required.");

	const ruleFingerprint = sha256Hex(JSON.stringify({ op: input.op, targetRuleId: targetRuleId ?? "", ruleText }));
	const evidenceIds: EvidenceRef[] = [...new Set(input.evidenceIds.filter((x) => typeof x === "string" && x.trim()).slice(0, 20))].map((id) => ({ id }));

	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const file = loadProposalsUnsafe(rootDir);
			const existing = file.proposals.find((p) => p.status === "open" && p.ruleFingerprint === ruleFingerprint);
			if (existing) {
				const seen = new Set(existing.evidenceIds.map((e) => e.id));
				for (const ref of evidenceIds) {
					if (!seen.has(ref.id)) {
						existing.evidenceIds.push(ref);
						seen.add(ref.id);
					}
				}
				saveProposalsUnsafe(rootDir, file);
				return { proposal: existing, repeated: true };
			}

			const openCount = file.proposals.filter((p) => p.status === "open").length;
			if (openCount >= MAX_OPEN_PROPOSALS) {
				throw new OperationError("proposal_limit", `Maximum of ${MAX_OPEN_PROPOSALS} open playbook proposals reached.`);
			}

			const current = readPlaybookCurrent(rootDir);
			const proposedContent = applyRuleOperation(current.content, input.op, ruleText, targetRuleId);
			validatePlaybookContent(proposedContent);

			const proposal: PlaybookProposal = {
				id: makeId("prop"),
				title,
				op: input.op,
				...(targetRuleId ? { targetRuleId } : {}),
				ruleText,
				rationale,
				evidenceIds,
				status: "open",
				baseVersion: current.version,
				proposedContent,
				proposedContentHash: sha256Hex(proposedContent),
				diff: buildUnifiedDiff(current.content, proposedContent),
				ruleFingerprint,
				createdAt: new Date().toISOString(),
			};

			file.proposals = pruneProposals([proposal, ...file.proposals]);
			saveProposalsUnsafe(rootDir, file);
			return { proposal, repeated: false };
		},
		signal,
	);
}

export async function previewProposalApply(rootDir: string, proposalId: string): Promise<OperationPreview> {
	const file = loadProposalsUnsafe(rootDir);
	const proposal = file.proposals.find((p) => p.id === proposalId);
	if (!proposal) throw new OperationError("not_found", `Proposal ${proposalId} was not found.`);
	if (proposal.status !== "open") throw new OperationError("proposal_closed", `Proposal ${proposalId} is already ${proposal.status}.`);

	const current = readPlaybookCurrent(rootDir);
	const proposedContent = applyRuleOperation(current.content, proposal.op, proposal.ruleText, proposal.targetRuleId);
	validatePlaybookContent(proposedContent);
	const proposedContentHash = sha256Hex(proposedContent);
	const diff = buildUnifiedDiff(current.content, proposedContent);

	return {
		text: `Apply playbook proposal "${proposal.title}" (v${current.version} -> v${current.version + 1}, hash ${proposedContentHash.slice(0, 12)}):\n${diff}`,
		target: {
			proposalId: proposal.id,
			baseVersion: current.version,
			proposedContentHash,
		},
	};
}

export type ApplyProposalInput = {
	proposalId: string;
	baseVersion?: number;
	proposedContentHash?: string;
	content?: string;
};

export async function applyProposal(
	rootDir: string,
	input: ApplyProposalInput,
	signal?: AbortSignal,
): Promise<{ version: number; contentHash: string; proposal: PlaybookProposal; repeated: boolean }> {
	signal?.throwIfAborted();
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const file = loadProposalsUnsafe(rootDir);
			const proposal = file.proposals.find((p) => p.id === input.proposalId);
			if (!proposal) throw new OperationError("not_found", `Proposal ${input.proposalId} was not found.`);

			const current = readPlaybookCurrent(rootDir);
			if (proposal.status === "approved") {
				if (input.baseVersion === undefined || input.baseVersion === proposal.baseVersion) {
					return {
						version: proposal.appliedVersion ?? current.version,
						contentHash: current.contentHash,
						proposal,
						repeated: true,
					};
				}
				throw new OperationError("proposal_closed", `Proposal ${input.proposalId} was already approved.`);
			}
			if (proposal.status !== "open") {
				throw new OperationError("proposal_closed", `Proposal ${input.proposalId} is already ${proposal.status}.`);
			}

			if (input.baseVersion !== undefined && input.baseVersion !== current.version) {
				throw new OperationError("version_conflict", `Playbook changed (expected v${input.baseVersion}, found v${current.version}).`);
			}

			const recomputed = applyRuleOperation(current.content, proposal.op, proposal.ruleText, proposal.targetRuleId);
			const recomputedHash = sha256Hex(recomputed);
			if (input.proposedContentHash !== undefined) {
				const expected = input.proposedContentHash;
				if (expected !== recomputedHash && expected !== proposal.proposedContentHash) {
					throw new OperationError("hash_mismatch", "Proposal content hash does not match the current playbook state.");
				}
				if (input.content === undefined && expected !== recomputedHash) {
					throw new OperationError("hash_mismatch", "Playbook changed since this proposal was created; please re-preview.");
				}
			}

			const nextContent = input.content ?? recomputed;
			validatePlaybookContent(nextContent);
			const now = new Date().toISOString();
			const nextVersion = current.version + 1;
			const nextHash = sha256Hex(nextContent);

			const snapshot: PlaybookSnapshot = {
				version: current.version,
				content: current.content,
				contentHash: sha256Hex(current.content),
				bytes: utf8Bytes(current.content),
				createdAt: current.updatedAt || now,
			};

			proposal.status = "approved";
			proposal.decidedAt = now;
			proposal.appliedVersion = nextVersion;
			proposal.proposedContent = nextContent;
			proposal.proposedContentHash = nextHash;
			proposal.diff = buildUnifiedDiff(current.content, nextContent);

			const tx: PlaybookApplyTx = {
				schemaVersion: 1,
				kind: "playbook_apply",
				createdAt: now,
				snapshot,
				nextVersion,
				nextUpdatedAt: now,
				nextPlaybookContent: nextContent,
				proposalsFile: { schemaVersion: 1, proposals: file.proposals },
			};
			commitPlaybookTxUnsafe(rootDir, tx);

			return { version: nextVersion, contentHash: nextHash, proposal, repeated: false };
		},
		signal,
	);
}

export async function rejectProposal(
	rootDir: string,
	proposalId: string,
	reason?: string,
	signal?: AbortSignal,
): Promise<{ proposal: PlaybookProposal }> {
	signal?.throwIfAborted();
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const file = loadProposalsUnsafe(rootDir);
			const proposal = file.proposals.find((p) => p.id === proposalId);
			if (!proposal) throw new OperationError("not_found", `Proposal ${proposalId} was not found.`);
			if (proposal.status !== "open") {
				return { proposal };
			}
			proposal.status = "rejected";
			proposal.decidedAt = new Date().toISOString();
			if (reason) proposal.rejectReason = outsideLine(reason, 200);
			saveProposalsUnsafe(rootDir, file);
			return { proposal };
		},
		signal,
	);
}

export async function editPlaybook(
	rootDir: string,
	content: string,
	baseVersion?: number,
	signal?: AbortSignal,
): Promise<PlaybookState> {
	signal?.throwIfAborted();
	validatePlaybookContent(content);
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const current = readPlaybookCurrent(rootDir);
			if (baseVersion !== undefined && baseVersion !== current.version) {
				throw new OperationError("version_conflict", `Playbook changed (expected v${baseVersion}, found v${current.version}).`);
			}
			const now = new Date().toISOString();
			const nextVersion = current.version + 1;
			writeSnapshotUnsafe(rootDir, current.version, current.content, current.updatedAt || now);
			atomicWriteFile(join(rootDir, PLAYBOOK_FILE), formatPlaybookFile(nextVersion, now, content));
			return getPlaybook(rootDir);
		},
		signal,
	);
}

export async function rollbackPlaybook(
	rootDir: string,
	targetVersion: number,
	baseVersion?: number,
	signal?: AbortSignal,
): Promise<PlaybookState> {
	signal?.throwIfAborted();
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const current = readPlaybookCurrent(rootDir);
			if (baseVersion !== undefined && baseVersion !== current.version) {
				throw new OperationError("version_conflict", `Playbook changed (expected v${baseVersion}, found v${current.version}).`);
			}
			const snap = readJsonFile<PlaybookSnapshot | null>(snapshotPath(rootDir, targetVersion), () => null, isSnapshot);
			if (!snap) throw new OperationError("not_found", `Playbook snapshot v${targetVersion} was not found.`);
			validatePlaybookContent(snap.content);
			const now = new Date().toISOString();
			const nextVersion = current.version + 1;
			writeSnapshotUnsafe(rootDir, current.version, current.content, current.updatedAt || now);
			atomicWriteFile(join(rootDir, PLAYBOOK_FILE), formatPlaybookFile(nextVersion, now, snap.content));
			return getPlaybook(rootDir);
		},
		signal,
	);
}

/** Called while the caller already holds `withStoreLock(rootDir, ...)`. */
export function markEvidenceDeletedUnsafe(rootDir: string, historyId: string): number {
	const file = loadProposalsUnsafe(rootDir);
	let updated = 0;
	for (const proposal of file.proposals) {
		for (const ref of proposal.evidenceIds) {
			if (ref.id === historyId && !ref.deleted) {
				ref.deleted = true;
				updated++;
			}
		}
	}
	if (updated > 0) saveProposalsUnsafe(rootDir, file);
	return updated;
}
