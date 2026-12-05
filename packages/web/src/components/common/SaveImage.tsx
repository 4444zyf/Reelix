import { Download } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "../../hooks/use-toast";
import { Button } from "../ui/button";

/** The file name for a picture: the workspace file's own name when the URL names one. */
function fileName(url: string, type: string): string {
	const u = new URL(url, location.href);
	const name = (u.searchParams.get("path") ?? u.pathname).split("/").pop();
	return name && /\.\w+$/.test(name) ? name : `reelix.${type.split("/")[1] || "png"}`;
}

/**
 * Saves a picture the agent showed (docs/web-app.md). Where the browser can share files it opens the share
 * sheet, whose "Save Image" puts it in Photos, so a QR code shown on the phone can be scanned from the album.
 */
export function SaveImage({ url }: { url: string }) {
	const { t } = useTranslation();
	const [busy, setBusy] = useState(false);
	async function save() {
		setBusy(true);
		try {
			const res = await fetch(url);
			if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
			const blob = await res.blob();
			const file = new File([blob], fileName(url, blob.type), { type: blob.type });
			if (navigator.canShare?.({ files: [file] })) {
				await navigator.share({ files: [file] });
				return;
			}
			const href = URL.createObjectURL(file);
			const a = document.createElement("a");
			a.href = href;
			a.download = file.name;
			a.click();
			setTimeout(() => URL.revokeObjectURL(href), 10_000);
		} catch (e) {
			// Closing the share sheet is not a failure.
			if (e instanceof DOMException && e.name === "AbortError") return;
			toast({ title: t("image.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	}
	return (
		<Button type="button" variant="outline" size="sm" className="h-8" disabled={busy} onClick={save}>
			<Download /> {t("image.save")}
		</Button>
	);
}
