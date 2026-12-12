/** An account's figures, as far as the site shows them. Sizes in bytes. */
export type Stats = {
	uploaded?: number;
	downloaded?: number;
	/** Absent when the site shows none, or an infinite ratio (nothing downloaded). */
	ratio?: number;
	bonus?: number;
	seeding?: number;
	/** The site's own count of the account's torrents downloading now (NexusPHP's activity figure, its second number). */
	downloading?: number;
	hnr?: number;
	userClass?: string;
	messages?: number;
	warned?: boolean;
};

const UNITS: Record<string, number> = { B: 0, K: 1, M: 2, G: 3, T: 4, P: 5, E: 6 };

/** "1.234 TB", "512.5 GiB", "1,024 MB" in bytes; sites mean 1024 by KB as by KiB. */
export function parseSize(text: string): number | undefined {
	const m = /([\d.,]+)\s*([KMGTPE]?)i?B/i.exec(text);
	if (!m) return undefined;
	const digits = m[1]!.replace(/,/g, "");
	const n = Number(digits);
	if (!Number.isFinite(n)) return undefined;
	const unit = 1024 ** UNITS[m[2]!.toUpperCase() || "B"]!;
	return Math.round(n * unit);
}

const num = (s: string | undefined) => {
	if (s === undefined) return undefined;
	const n = Number(s.replace(/,/g, ""));
	return Number.isFinite(n) ? n : undefined;
};

const SIZE = "([\\d.,]+\\s*[KMGTPE]?i?B)";
const first = (text: string, patterns: RegExp[]) => {
	for (const p of patterns) {
		const m = p.exec(text);
		if (m) return m[1];
	}
	return undefined;
};

/**
 * The figures in a page's text: the user bar of NexusPHP sites (in simplified or traditional Chinese, or English) and
 * M-Team's header. A figure the page does not show stays absent.
 */
export function parseStats(raw: string): Stats {
	const text = raw.replace(/：/g, ":").replace(/ /g, " ");
	const up = first(text, [new RegExp(`(?:上传量|上傳量|Uploaded|Upload)\\s*:?\\s*${SIZE}`, "i")]);
	const down = first(text, [new RegExp(`(?:下载量|下載量|Downloaded|Download)\\s*:?\\s*${SIZE}`, "i")]);
	const ratio = first(text, [/(?:分享率|Share ratio|Ratio)\s*:?\s*(∞|Inf\.?|[\d.,]+)/i]);
	const bonus = first(text, [/(?:魔力值|魔力|Bonus(?:\s*Points)?|Karma)\s*(?:\[[^\]\n]*\])?\s*:?\s*([\d,]+(?:\.\d+)?)/i]);
	// NexusPHP's "当前活动: 15 1" is seeding, then downloading (the arrows are pictures).
	const seeding = first(text, [/(?:当前活动|當前活動|Active torrents|Activity)\s*:?\s*(\d+)\s+\d+/i, /(?:当前做种|做种数|做種數|Seeding)\s*:?\s*(\d+)/i]);
	const downloading = first(text, [/(?:当前活动|當前活動|Active torrents|Activity)\s*:?\s*\d+\s+(\d+)/i]);
	const hnr = first(text, [/(?:H&R|HnR|Hit\s*(?:&|and)\s*Run)\s*(?:\[[^\]\n]*\])?\s*:?\s*(\d+)/i]);
	const userClass = first(text, [/(?:等级|等級|用户等级|User class|Class)\s*:\s*([^\s\]|]+)/i]);
	const messages = first(text, [/(\d+)\s*(?:条新短讯|條新短訊|封新短讯|条新消息|new messages?|unread messages?)/i, /(?:新短讯|新短訊|收件箱|Inbox)\s*\(\s*(\d+)\s*\)/i]);
	const s: Stats = {
		uploaded: up === undefined ? undefined : parseSize(up),
		downloaded: down === undefined ? undefined : parseSize(down),
		ratio: ratio === undefined || /∞|inf/i.test(ratio) ? undefined : num(ratio),
		bonus: num(bonus),
		seeding: num(seeding),
		downloading: num(downloading),
		hnr: num(hnr),
		userClass,
		messages: num(messages),
		warned: /您已被警告|你已被警告|您被警告|You (?:have been|are) warned|账号被警告|帳號被警告/i.test(text) || undefined,
	};
	for (const k of Object.keys(s) as (keyof Stats)[]) if (s[k] === undefined) delete s[k];
	return s;
}
