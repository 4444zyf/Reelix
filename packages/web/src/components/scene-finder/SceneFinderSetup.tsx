import { useQuery } from "@tanstack/react-query";
import { ImagePlus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, op } from "../../lib/api";
import type { OwnSetup, UploadedAttachment } from "../../screens/PluginScreen";
import { ErrorState, Spinner } from "../common/States";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";

const MAX_FILES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PLAYBOOK_BYTES = 4096;
const PLAYBOOK_RULES = 25;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const THUMBNAIL = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const THUMB_DATA_LIMIT = "data:image/webp;base64,".length + 4 * Math.ceil(20_000 / 3);

type Panel = { kind: "upload" } | { kind: "playbook"; proposalId?: string };

export const SceneFinderSetup: OwnSetup = ({ path, asked, changed, notifyUploaded, children }) => {
	const { t } = useTranslation("nav");
	const [panel, setPanel] = useState<Panel>();
	useEffect(() => {
		if (asked?.entry === "upload") setPanel((current) => current ?? { kind: "upload" });
		if (asked?.entry === "playbook") setPanel((current) => current ?? { kind: "playbook", proposalId: asked.part });
	}, [asked]);

	const close = () => setPanel(undefined);
	return (
		<>
			{children({
				before: !path && (
					<Button size="sm" onClick={() => setPanel({ kind: "upload" })}>
						<ImagePlus /> {t("sceneFinder.upload.title")}
					</Button>
				),
			})}
			{panel?.kind === "upload" && <UploadSheet close={close} notifyUploaded={notifyUploaded} />}
			{panel?.kind === "playbook" && <PlaybookSheet close={close} changed={changed} proposalId={panel.proposalId} />}
		</>
	);
};

function UploadSheet({ close, notifyUploaded }: { close: () => void; notifyUploaded: (attachment: UploadedAttachment) => void }) {
	const { t } = useTranslation("nav");
	const input = useRef<HTMLInputElement>(null);
	const request = useRef<AbortController | null>(null);
	const [files, setFiles] = useState<File[]>([]);
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	useEffect(() => () => request.current?.abort(), []);

	const choose = (selected: FileList) => {
		if (request.current || !selected.length) return;
		const incoming = Array.from(selected);
		if (files.length + incoming.length > MAX_FILES) {
			setError(t("sceneFinder.upload.tooMany"));
			return;
		}
		const invalid = incoming.find((file) => !IMAGE_TYPES.includes(file.type) || !file.size || file.size > MAX_IMAGE_BYTES);
		if (invalid) {
			setError(t("sceneFinder.upload.invalidFile", { name: invalid.name }));
			return;
		}
		setError(undefined);
		setFiles([...files, ...incoming]);
	};

	const upload = async () => {
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		setError(undefined);
		try {
			for (const file of files) {
				const form = new FormData();
				form.append("file", file);
				const response = await api<UploadedAttachment>("/api/plugin-screens/scene-finder/upload", { method: "POST", body: form, signal: controller.signal });
				const { attachmentId, sha256, mimeType, thumbDataUrl, width, height } = response;
				if (typeof attachmentId !== "string" || !attachmentId || !/^[A-Fa-f0-9]{64}$/.test(sha256) || !IMAGE_TYPES.includes(mimeType)
					|| typeof thumbDataUrl !== "string" || thumbDataUrl.length > THUMB_DATA_LIMIT || !THUMBNAIL.test(thumbDataUrl)
					|| !Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) throw new Error();
				if (controller.signal.aborted) return;
				notifyUploaded({ attachmentId, sha256, mimeType, thumbDataUrl, width, height });
				setFiles((remaining) => remaining.filter((item) => item !== file));
			}
			close();
		} catch (error) {
			if (!controller.signal.aborted) setError([t("sceneFinder.upload.failed"), error instanceof Error ? error.message : ""].filter(Boolean).join(" "));
		} finally {
			request.current = null;
			if (!controller.signal.aborted) setBusy(false);
		}
	};

	return (
		<Sheet
			open
			onOpenChange={(open) => !open && !busy && close()}
			title={t("sceneFinder.upload.title")}
			description={t("sceneFinder.upload.description")}
			className="max-w-lg"
			footer={<Button disabled={!files.length || busy} onClick={() => void upload()}>{busy && <Spinner />}{t("sceneFinder.upload.submit")}</Button>}
		>
			<div
				className="space-y-3"
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => { event.preventDefault(); choose(event.dataTransfer.files); }}
				onPaste={(event) => {
					if (!event.clipboardData.files.length) return;
					event.preventDefault();
					choose(event.clipboardData.files);
				}}
			>
				<div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border p-6 text-center">
					<p className="text-sm text-muted-foreground">{t("sceneFinder.upload.dropPaste")}</p>
					<input ref={input} type="file" accept="image/*" multiple hidden onChange={(event) => {
						if (event.currentTarget.files) choose(event.currentTarget.files);
						event.currentTarget.value = "";
					}} />
					<Button variant="outline" disabled={busy || files.length >= MAX_FILES} onClick={() => input.current?.click()}>{t("sceneFinder.upload.choose")}</Button>
				</div>
				{files.length > 0 && (
					<ul className="divide-y divide-line">
						{files.map((file, i) => (
							<li key={i} className="flex items-center justify-between gap-2 py-1">
								<span className="min-w-0 truncate text-sm">{file.name}</span>
								<Button variant="ghost" size="icon" disabled={busy} aria-label={t("sceneFinder.upload.remove", { name: file.name })}
									onClick={() => setFiles((all) => all.filter((_, index) => index !== i))}><X /></Button>
							</li>
						))}
					</ul>
				)}
				{error && <ErrorState error={error} />}
			</div>
		</Sheet>
	);
}

type Version = { version: number; content: string; createdAt?: string };
type Playbook = Version & { history: Version[] };
type Proposal = {
	id: string;
	title: string;
	rationale: string;
	proposedContent: string;
	proposedContentHash: string;
	baseVersion: number;
	diff: string;
	evidenceIds?: { id: string; deleted?: boolean }[];
};

async function readPlaybook() {
	const [playbook, { proposals }] = await Promise.all([
		op<Playbook>("scene-finder.playbook_get"),
		op<{ proposals: Proposal[] }>("scene-finder.proposals_list"),
	]);
	return { playbook, proposals };
}

function PlaybookSheet({ close, changed, proposalId }: { close: () => void; changed: () => void; proposalId?: string }) {
	const { t, i18n } = useTranslation("nav");
	const data = useQuery({ queryKey: ["scene-finder", "playbook"], queryFn: readPlaybook, retry: false });
	const [tab, setTab] = useState("proposals");
	const [selected, setSelected] = useState(proposalId);
	const [edited, setEdited] = useState<{ content: string; version: number }>();
	const [proposalEdit, setProposalEdit] = useState<{ id: string; content: string; version: number }>();
	const [failure, setFailure] = useState<Error>();
	const [busy, setBusy] = useState(false);
	const writing = useRef(false);

	const playbook = data.data?.playbook;
	const proposals = data.data?.proposals ?? [];
	const proposal = proposals.find((item) => item.id === selected) ?? proposals[0];
	const editedProposal = proposalEdit?.id === proposal?.id ? proposalEdit : undefined;
	const staleProposal = proposal && playbook && proposal.baseVersion !== playbook.version;
	const currentText = edited?.content ?? playbook?.content ?? "";

	const mutate = async (operation: string, input: object, saved?: () => void) => {
		if (writing.current) return;
		writing.current = true;
		setBusy(true);
		setFailure(undefined);
		try {
			await op(`scene-finder.${operation}`, input);
			saved?.();
			changed();
			await data.refetch();
		} catch (error) {
			setFailure(error instanceof Error ? error : new Error(String(error)));
		} finally {
			writing.current = false;
			setBusy(false);
		}
	};

	return (
		<Sheet open onOpenChange={(open) => !open && !busy && close()} title={t("sceneFinder.playbook.title")}>
			<div className="space-y-4">
				<Tabs value={tab} onValueChange={setTab}>
					<TabsList aria-label={t("sceneFinder.playbook.title")} className="h-auto flex-wrap justify-start">
						<TabsTrigger value="proposals">{t("sceneFinder.playbook.proposals")}</TabsTrigger>
						<TabsTrigger value="current">{t("sceneFinder.playbook.current")}</TabsTrigger>
						<TabsTrigger value="history">{t("sceneFinder.playbook.history")}</TabsTrigger>
					</TabsList>
				</Tabs>
				{data.isPending && <Spinner />}
				{data.isError && <ErrorState error={data.error} onRetry={() => data.refetch()} />}
				{failure && <ErrorState error={failure} />}
				{playbook && tab === "proposals" && (proposal ? (
					<div className="space-y-3">
						<label className="grid gap-1 text-sm">
							{t("sceneFinder.playbook.proposal")}
							<select className="rounded-md border border-input bg-background p-2" value={proposal.id} disabled={busy} onChange={(event) => setSelected(event.currentTarget.value)}>
								{proposals.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
							</select>
						</label>
						{proposal.rationale && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{proposal.rationale}</p>}
						<div className="space-y-1 text-sm">
							<p className="font-medium">{t("sceneFinder.playbook.evidence")}</p>
							{proposal.evidenceIds?.length ? (
								<ul className="space-y-1">
									{proposal.evidenceIds.map((ref) => (
										<li key={ref.id} className="flex flex-wrap items-center gap-x-2">
											<code className="break-all font-mono text-xs">{ref.id}</code>
											{ref.deleted === true && (
												<span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{t("sceneFinder.playbook.evidenceDeleted")}</span>
											)}
										</li>
									))}
								</ul>
							) : <p className="text-muted-foreground">{t("sceneFinder.playbook.noEvidence")}</p>}
						</div>
						{staleProposal && <p className="text-sm text-warning">{t("sceneFinder.playbook.staleProposal")}</p>}
						<pre aria-label={t("sceneFinder.playbook.proposalDiff")} className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
							{proposal.diff.split("\n").map((line, i) => (
								<span key={i} className={line.startsWith("+ ") ? "text-success" : line.startsWith("- ") ? "text-destructive-foreground" : undefined}>{line}{"\n"}</span>
							))}
						</pre>
						{editedProposal && (
							<>
								<PlaybookEditor content={editedProposal.content} disabled={busy} onChange={(content) => setProposalEdit({ ...editedProposal, content })} />
								<PlaybookDiff before={playbook.content} after={editedProposal.content} />
							</>
						)}
						<div className="flex flex-wrap gap-2">
							<Button disabled={busy || (!editedProposal && !!staleProposal) || (editedProposal && editedProposal.content === playbook.content)
								|| !measure(editedProposal?.content ?? proposal.proposedContent).valid}
								onClick={() => void mutate("playbook_approve", {
									proposalId: proposal.id,
									baseVersion: editedProposal?.version ?? proposal.baseVersion,
									proposedContentHash: proposal.proposedContentHash,
									...(editedProposal && { content: editedProposal.content }),
								}, () => setProposalEdit(undefined))}>
								{t(editedProposal ? "sceneFinder.playbook.editApprove" : "sceneFinder.playbook.approve")}
							</Button>
							{!editedProposal && <Button variant="outline" disabled={busy} onClick={() => setProposalEdit({
								id: proposal.id, content: staleProposal ? playbook.content : proposal.proposedContent, version: playbook.version,
							})}>{t("sceneFinder.playbook.editApprove")}</Button>}
							{editedProposal && <Button variant="ghost" disabled={busy} onClick={() => setProposalEdit(undefined)}>{t("sceneFinder.playbook.cancelEdit")}</Button>}
							<Button variant="outline" disabled={busy} onClick={() => void mutate("playbook_reject", { proposalId: proposal.id }, () => setProposalEdit(undefined))}>{t("sceneFinder.playbook.reject")}</Button>
						</div>
					</div>
				) : <p className="text-sm text-muted-foreground">{t("sceneFinder.playbook.noProposals")}</p>)}
				{playbook && tab === "current" && (
					<div className="space-y-3">
						<PlaybookEditor content={currentText} disabled={busy} onChange={(content) => setEdited({ content, version: edited?.version ?? playbook.version })} />
						<div className="flex flex-wrap gap-2">
							<Button disabled={busy || !edited || currentText === playbook.content || !measure(currentText).valid}
								onClick={() => edited && void mutate("playbook_edit", { content: edited.content, baseVersion: edited.version }, () => setEdited(undefined))}>{t("sceneFinder.playbook.save")}</Button>
							{edited && <Button variant="ghost" disabled={busy} onClick={() => setEdited(undefined)}>{t("sceneFinder.playbook.cancelEdit")}</Button>}
						</div>
					</div>
				)}
				{playbook && tab === "history" && (playbook.history.length ? (
					<ul className="divide-y divide-line">
						{playbook.history.slice(0, 20).map((snapshot) => (
							<li key={snapshot.version} className="py-3">
								<details>
									<summary className="cursor-pointer text-sm font-medium">
										{t("sceneFinder.playbook.version", { version: snapshot.version })}
										{snapshot.createdAt && <> · {new Date(snapshot.createdAt).toLocaleString(i18n.language)}</>}
									</summary>
									<div className="mt-3 space-y-3">
										<PlaybookDiff before={playbook.content} after={snapshot.content} />
										<Button size="sm" variant="outline" disabled={busy}
											onClick={() => void mutate("playbook_rollback", { version: snapshot.version, baseVersion: playbook.version })}>{t("sceneFinder.playbook.rollback")}</Button>
									</div>
								</details>
							</li>
						))}
					</ul>
				) : <p className="text-sm text-muted-foreground">{t("sceneFinder.playbook.noHistory")}</p>)}
				{busy && <Spinner />}
			</div>
		</Sheet>
	);
}

function measure(content: string) {
	const chars = Array.from(content).length;
	const bytes = new TextEncoder().encode(content).length;
	const rules = content.split("\n").filter((line) => /^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(line)).length;
	return { chars, bytes, rules, valid: bytes <= PLAYBOOK_BYTES && rules <= PLAYBOOK_RULES };
}

function PlaybookEditor({ content, disabled, onChange }: { content: string; disabled: boolean; onChange: (content: string) => void }) {
	const { t } = useTranslation("nav");
	const { chars, bytes, rules, valid } = measure(content);
	return (
		<label className="grid gap-1 text-sm">
			{t("sceneFinder.playbook.content")}
			<textarea rows={10} className="w-full rounded-md border border-input bg-background p-3 font-mono text-sm" value={content}
				disabled={disabled} aria-invalid={!valid} onChange={(event) => onChange(event.currentTarget.value)} />
			<span aria-live="polite" className={valid ? "text-muted-foreground" : "text-destructive-foreground"}>
				{t("sceneFinder.playbook.counter", { chars, bytes, byteLimit: PLAYBOOK_BYTES, rules, ruleLimit: PLAYBOOK_RULES })}
			</span>
		</label>
	);
}

function PlaybookDiff({ before, after }: { before: string; after: string }) {
	const { t } = useTranslation("nav");
	return (
		<div className="grid gap-2 sm:grid-cols-2">
			{([{ key: "before", content: before, tone: "bg-destructive/10" }, { key: "after", content: after, tone: "bg-success/10" }] as const).map(({ key, content, tone }) => (
				<div key={key} className={`min-w-0 rounded-md p-3 ${tone}`}>
					<p className="mb-2 text-xs font-semibold">{t(`sceneFinder.playbook.${key}`)}</p>
					<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{content}</pre>
				</div>
			))}
		</div>
	);
}
