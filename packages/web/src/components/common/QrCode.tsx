import { useMemo } from "react";
import { encodeQr, qrSvgPath } from "../../lib/qrcode";
import { cn } from "../../lib/utils";

const QUIET = 4;

/** Offline pure-SVG QR code with fixed dark-on-white contrast so it scans reliably in dark and light themes. */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
	const qr = useMemo(() => {
		try {
			const encoded = encodeQr(value);
			return { size: encoded.size + QUIET * 2, path: qrSvgPath(encoded.modules, QUIET) };
		} catch {
			return undefined;
		}
	}, [value]);

	if (!qr) return null;
	return (
		<div className={cn("inline-flex rounded-lg bg-white p-2 shadow-sm ring-1 ring-black/10", className)}>
			<svg role="img" aria-label={label} viewBox={`0 0 ${qr.size} ${qr.size}`} className="block size-44 max-w-full" shapeRendering="crispEdges">
				<rect width={qr.size} height={qr.size} fill="#ffffff" />
				<path d={qr.path} fill="#000000" />
			</svg>
		</div>
	);
}
