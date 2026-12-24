import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { type Outcome, isOutcome, isOutcomeError, outsideLine } from "@reelix/plugin";
import type { Reelix } from "../app.ts";
import { parseReleaseName } from "../parser.ts";
import { probe } from "../probe.ts";
import type { Title } from "../titles.ts";
import { ReelixError, errorMessage } from "../util.ts";
import { type Cue, parseSubtitle } from "./cues.ts";
import { SUBTITLE_LANGUAGES, type SubLang, fileMatches, trackMatches, wantedLanguages } from "./languages.ts";
import { type SkippedSubSource, type SubCandidate, fetchCandidate, searchSubtitleCandidates } from "./pipeline.ts";
import { decodeSubtitle } from "./text.ts";
import { extractTrack, isSidecarOf, trackFormat } from "./translate.ts";

// ------------------------------------------------------------------ budgets & constants

export const DEFAULT_LOCAL_DEADLINE_MS = 15_000;
export const DEFAULT_MAX_LOCAL_FILES = 30;
export const DEFAULT_MAX_EMBEDDED_EXTRACTS = 6;
export const DEFAULT_MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
export const ARCHIVE_MAX_FILES = 20;
export const ARCHIVE_MAX_BYTES = 10 * 1024 * 1024;
export const COOCCURRENCE_WINDOW_S = 60;

const CUE_CACHE_MAX_ENTRIES = 200;
const CUE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CUE_CACHE_MAX_TRACK_BYTES = 8 * 1024 * 1024;
const MAX_MATCHES_RETURNED = 10;
const TEXT_SUB_EXT = /\.(srt|ass|ssa|vtt)$/i;
const NESTED_ARCHIVE_EXT = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i;
const TEXT_CODECS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);
const MACHINE_TAG_RE = /机翻|机器翻译|ai翻译|machine/i;
const MUSIC_MARKER_RE = /[♪♫♬♩🎵🎶]|\[(?:music|singing|song|op|ed|theme|instrumental|音乐|歌曲|片头曲|片尾曲|插曲)\]|[（(](?:音乐|歌曲|片头曲|片尾曲|插曲|唱)[）)]/i;
const MUSIC_STYLE_RE = /(?:^|[\s_-])(op|ed|song|lyric|lyrics|karaoke|insert|music)(?:$|[\s_-])/i;
const ONLINE_TIMING_NOTE = "Online subtitle matches are based on external subtitle timings and may differ from your local video by a few seconds.";

// ------------------------------------------------------------------ public types

export type EpisodeRef = { season: number; episode: number };

export type MatchedCueLine = {
	queryIndex: number;
	query: string;
	cueIndex: number;
	startS: number;
	endS: number;
	text: string;
	score: number;
};

export type SubtitleMatch = {
	source: "local" | "online";
	file: string;
	videoPath?: string;
	track?: string;
	candidateRef?: string;
	episodes: EpisodeRef[];
	season?: number;
	episode?: number;
	timestampS: number;
	endS: number;
	score: number;
	matchedCount: number;
	snippet: string;
	contextBefore: string[];
	contextAfter: string[];
	matchedLines: MatchedCueLine[];
};

export type SkippedLocalFile = { file: string; reason: string };

export type SubtitleMatchBudgets = {
	localDeadlineMs?: number;
	maxLocalFiles?: number;
	maxEmbeddedExtracts?: number;
	maxFileBytes?: number;
};

export type MatchLinesOptions = {
	lines: string[];
	season?: number;
	allow_online?: boolean;
	max_online_packs?: number;
	languages?: SubLang[];
	signal?: AbortSignal;
	budgets?: SubtitleMatchBudgets;
};

export type SubtitleMatchOutput = {
	title: string;
	season?: number;
	matches: SubtitleMatch[];
	ambiguous: boolean;
	scoreMargin?: number;
	partial: boolean;
	truncated: boolean;
	skippedFiles: SkippedLocalFile[];
	searchedLocalFiles: number;
	downloadedPacks: number;
	skippedSources: SkippedSubSource[];
	note?: string;
};

// ------------------------------------------------------------------ normalization & Trad→Simp map

// Compact deterministic Traditional→Simplified single-character folding pairs for common film/TV/anime subtitles.
const HANT_TO_HANS_PAIRS = [
	"這这", "們们", "來来", "為为", "爲为", "國国", "說说", "説说", "時时", "會会",
	"對对", "個个", "麼么", "裡里", "裏里", "經经", "學学", "現现", "當当", "沒没",
	"動动", "還还", "進进", "樣样", "開开", "從从", "實实", "軍军", "無无", "與与",
	"長长", "機机", "關关", "點点", "業业", "將将", "兩两", "間间", "問问", "並并",
	"應应", "戰战", "頭头", "體体", "見见", "產产", "話话", "內内", "給给", "門门",
	"兒儿", "東东", "聲声", "員员", "論论", "處处", "義义", "幾几", "認认", "條条",
	"氣气", "題题", "爾尔", "別别", "變变", "總总", "電电", "數数", "報报", "結结",
	"務务", "場场", "計计", "資资", "許许", "統统", "區区", "隊队", "決决", "馬马",
	"書书", "則则", "聽听", "達达", "強强", "難难", "權权", "設设", "記记", "類类",
	"據据", "邊边", "張张", "該该", "規规", "萬万", "覺觉", "術术", "領领", "確确",
	"傳传", "師师", "觀观", "讓让", "識识", "帶带", "導导", "爭争", "運运", "飛飞",
	"風风", "幹干", "乾干", "聯联", "組组", "濟济", "車车", "親亲", "極极", "辦办",
	"議议", "證证", "轉转", "準准", "遠远", "單单", "羅罗", "愛爱", "擊击", "備备",
	"連连", "調调", "質质", "團团", "價价", "黨党", "華华", "級级", "離离", "況况",
	"亞亚", "請请", "際际", "約约", "復复", "複复", "線线", "斷断", "滿满", "視视",
	"須须", "寫写", "稱称", "嗎吗", "輕轻", "農农", "裝装", "廣广", "顯显", "標标",
	"談谈", "圖图", "歷历", "曆历", "醫医", "專专", "費费", "號号", "盡尽", "較较",
	"語语", "僅仅", "隨随", "選选", "紅红", "響响", "雖虽", "勢势", "參参", "眾众",
	"衆众", "構构", "節节", "維维", "劃划", "敵敌", "陳陈", "態态", "護护", "興兴",
	"驗验", "責责", "營营", "夠够", "嚴严", "續续", "講讲", "終终", "緊紧", "黃黄",
	"絕绝", "圍围", "織织", "鬥斗", "雙双", "紀纪", "採采", "舉举", "殺杀", "蘇苏",
	"訴诉", "細细", "願愿", "錢钱", "網网", "熱热", "屬属", "臉脸", "職职", "樂乐",
	"剛刚", "狀状", "獨独", "彈弹", "創创", "錯错", "蘭兰", "試试", "腦脑", "預预",
	"誰谁", "陽阳", "繼继", "驚惊", "傷伤", "藥药", "適适", "衛卫", "險险", "陸陆",
	"習习", "勞劳", "財财", "環环", "納纳", "歡欢", "獲获", "負负", "雲云", "遊游",
	"龍龙", "樹树", "層层", "衝冲", "範范", "異异", "漢汉", "簡简", "擔担", "靜静",
	"積积", "餘余", "檢检", "靈灵", "協协", "揮挥", "勝胜", "階阶", "審审", "堅坚",
	"媽妈", "劉刘", "讀读", "壓压", "銀银", "買买", "養养", "懷怀", "執执", "亂乱",
	"幫帮", "歲岁", "優优", "鐵铁", "稅税", "藝艺", "陣阵", "腳脚", "惡恶", "塊块",
	"頓顿", "島岛", "戶户", "評评", "寶宝", "釋释", "顧顾", "貨货", "歐欧", "換换",
	"聞闻", "壞坏", "討讨", "麗丽", "監监", "臨临", "艦舰", "魚鱼", "雜杂", "誤误",
	"灣湾", "減减", "編编", "測测", "敗败", "夢梦", "溫温", "劍剑", "漸渐", "貴贵",
	"槍枪", "樓楼", "縣县", "畫画", "遺遗", "謝谢", "魯鲁", "慮虑", "銷销", "鐘钟",
	"鍾钟", "詩诗", "趕赶", "劇剧", "損损", "舊旧", "錄录", "葉叶", "鄉乡", "禮礼",
	"婦妇", "歸归", "飯饭", "額额", "順顺", "輸输", "搖摇", "脫脱", "補补", "謂谓",
	"療疗", "澤泽", "滅灭", "筆笔", "鮮鲜", "詞词", "聖圣", "擇择", "尋寻", "廠厂",
	"煙烟", "諾诺", "倫伦", "賣卖", "載载", "陰阴", "園园", "謀谋", "榮荣", "孫孙",
	"頂顶", "鎮镇", "練练", "爺爷", "館馆", "礎础", "寧宁", "紙纸", "諸诸", "訓训",
	"莊庄", "絲丝", "戲戏", "隱隐", "訪访", "軟软", "薩萨", "盤盘", "擴扩", "蓋盖",
	"穩稳", "億亿", "擁拥", "楊杨", "齊齐", "賽赛", "虛虚", "購购", "揚扬", "綠绿",
	"貿贸", "畢毕", "輪轮", "庫库", "跡迹", "競竞", "棄弃", "偉伟", "緩缓", "潛潜",
	"閃闪", "燈灯", "針针", "絡络", "純纯", "頁页", "築筑", "鄭郑", "貝贝", "吳吴",
	"圓圆", "殘残", "誠诚", "寬宽", "擺摆", "毀毁", "趙赵", "臺台", "檯台", "後后",
	"發发", "髮发", "隻只", "著着", "於于", "係系", "繫系", "夥伙", "麵面", "鬆松",
	"醜丑", "迴回", "喚唤", "歎叹", "嘆叹", "罵骂", "嚇吓", "嚕噜", "囉啰", "噹当",
	"囑嘱", "喪丧", "喬乔", "嘗尝", "噓嘘", "塗涂", "塵尘", "墮堕", "墳坟", "牆墙",
	"墾垦", "壇坛", "壘垒", "壟垄", "壯壮", "壺壶", "壽寿", "奪夺", "獎奖", "奮奋",
	"奧奥", "妝妆", "姍姗", "薑姜", "姦奸", "娛娱", "婁娄", "嬌娇", "嬰婴", "嬸婶",
	"孿孪", "寵宠", "尷尴", "屍尸", "屜屉", "屢屡", "崗岗", "峽峡", "嶽岳", "嶺岭",
	"嶼屿", "幣币", "帥帅", "帳帐", "幀帧", "慶庆", "廬庐", "廟庙", "龐庞", "廢废",
	"彌弥", "彎弯", "彙汇", "彥彦", "徹彻", "徑径", "禦御", "徵征", "憶忆", "憂忧",
	"懸悬", "懶懒", "懼惧", "戀恋", "慘惨", "慚惭", "慣惯", "慾欲", "憑凭", "憲宪",
	"憊惫", "憐怜", "憤愤", "撲扑", "擠挤", "擬拟", "擾扰", "攝摄", "攤摊", "攪搅",
	"攬揽", "攜携", "攔拦", "攙搀", "搶抢", "掙挣", "掛挂", "揀拣", "撿捡", "擋挡",
	"斂敛", "斃毙", "晉晋", "晝昼", "暈晕", "暉晖", "暢畅", "暫暂", "曉晓", "曖暧",
	"曠旷", "曬晒", "朧胧", "傑杰", "楓枫", "樞枢", "橋桥", "橫横", "檔档", "欄栏",
	"櫻樱", "殯殡", "殲歼", "殼壳", "毆殴", "匯汇", "沖冲", "溝沟", "湯汤", "漁渔",
	"滾滚", "滯滞", "滲渗", "潔洁", "潤润", "潰溃", "潑泼", "澀涩", "濃浓", "濁浊",
	"濕湿", "濤涛", "濫滥", "濱滨", "濺溅", "濾滤", "瀉泻", "瀏浏", "瀕濒", "灑洒",
	"灘滩", "災灾", "烏乌", "煩烦", "燒烧", "燦灿", "燭烛", "爐炉", "爛烂", "牘牍",
	"牽牵", "犧牺", "猶犹", "獄狱", "獵猎", "獸兽", "獻献", "瑣琐", "瑤瑶", "璽玺",
	"瓊琼", "疇畴", "疊叠", "痙痉", "瘋疯", "瘓痪", "癡痴", "癢痒", "癱瘫", "皚皑",
	"皺皱", "盜盗", "盞盏", "盧卢", "睜睁", "瞞瞒", "矚瞩", "矯矫", "礦矿", "碼码",
	"磚砖", "礙碍", "禱祷", "禍祸", "種种", "窮穷", "竊窃", "竅窍", "籌筹", "簽签",
	"篤笃", "篩筛", "籠笼", "籟籁", "糧粮", "紛纷", "紐纽", "絞绞", "綁绑", "綜综",
	"綱纲", "緒绪", "緯纬", "緣缘", "縛缚", "縫缝", "縮缩", "縱纵", "績绩", "繃绷",
	"纖纤", "繞绕", "繪绘", "繳缴", "繩绳", "纏缠", "纜缆", "罰罚", "罷罢", "羈羁",
	"翹翘", "聰聪", "聾聋", "肅肃", "脅胁", "脈脉", "脹胀", "腎肾", "腫肿", "腸肠",
	"膚肤", "膠胶", "膩腻", "膽胆", "臟脏", "臘腊", "艙舱", "艱艰", "豔艳", "蓮莲",
	"藍蓝", "蘋苹", "虧亏", "蟲虫", "螢萤", "蠟蜡", "蠻蛮", "製制", "褲裤", "襯衬",
	"襲袭", "覓觅", "覽览", "觸触", "訂订", "詛诅", "診诊", "譯译", "誕诞", "詭诡",
	"詢询", "詳详", "課课", "諒谅", "誼谊", "謊谎", "諧谐", "謎谜", "謠谣", "謗谤",
	"謹谨", "譜谱", "譴谴", "譽誉", "讚赞", "豈岂", "豐丰", "豬猪", "貓猫", "貞贞",
	"貢贡", "貧贫", "販贩", "貪贪", "貫贯", "貸贷", "貼贴", "賀贺", "賄贿", "賈贾",
	"賊贼", "賓宾", "賜赐", "賞赏", "賠赔", "賢贤", "賦赋", "賬账", "賭赌", "賴赖",
	"賺赚", "贅赘", "贈赠", "贊赞", "贏赢", "贖赎", "贓赃", "趨趋", "踐践", "踴踊",
	"蹌跄", "蹤踪", "躍跃", "軀躯", "軌轨", "軒轩", "軸轴", "輔辅", "輛辆", "輝辉",
	"輩辈", "輯辑", "轄辖", "轟轰", "辭辞", "辯辩", "週周", "違违", "遙遥", "遜逊",
	"遲迟", "遷迁", "遼辽", "邁迈", "邏逻", "鄧邓", "鄰邻", "郵邮", "醬酱", "釀酿",
	"釐厘", "鋼钢", "錦锦", "錫锡", "鍋锅", "鍵键", "鍛锻", "鎖锁", "鏡镜", "鑑鉴",
	"鑒鉴", "鑰钥", "鑽钻", "閉闭", "閒闲", "悶闷", "閘闸", "鬧闹", "閣阁", "閱阅",
	"閲阅", "闆板", "闊阔", "闡阐", "闢辟", "雞鸡", "霧雾", "頑顽", "頒颁", "頌颂",
	"頻频", "顆颗", "顏颜", "顛颠", "飄飘", "飲饮", "飾饰", "飽饱", "餅饼", "餓饿",
	"駁驳", "駐驻", "駕驾", "駛驶", "駝驼", "駭骇", "騎骑", "騙骗", "騷骚", "驅驱",
	"驕骄", "驛驿", "驟骤", "鬍胡", "鬱郁", "鯨鲸", "鳥鸟", "鳴鸣", "鳳凤", "鴨鸭",
	"鴻鸿", "鵝鹅", "鶴鹤", "鷹鹰", "鹽盐", "麥麦", "齋斋", "齒齿", "齡龄", "龜龟",
	"卻却", "啟启", "啓启", "眞真", "訝讶", "厭厌",
];

const HANT_TO_HANS: ReadonlyMap<string, string> = (() => {
	const m = new Map<string, string>();
	for (const pair of HANT_TO_HANS_PAIRS) {
		const [trad, simp] = [...pair];
		if (trad && simp && trad !== simp) m.set(trad, simp);
	}
	return m;
})();

export function foldTraditionalToSimplified(s: string): string {
	let out = "";
	for (const ch of s) out += HANT_TO_HANS.get(ch) ?? ch;
	return out;
}

export function normalizeSubtitleText(raw: string): string {
	const cleaned = raw
		.normalize("NFKC")
		.replace(/\{[^}]*\}/g, " ")
		.replace(/\\[Nnh]/g, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/[\p{P}\p{S}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
	return foldTraditionalToSimplified(cleaned);
}

export function isLyricsOrMusic(raw: string, assStyle?: string, cueKind?: Cue["kind"], assRaw?: string): boolean {
	if (MUSIC_MARKER_RE.test(raw)) return true;
	if (assStyle && MUSIC_STYLE_RE.test(assStyle)) return true;
	if (cueKind === "keep" && /\\k[fo]?\d/i.test(assRaw ?? "")) return true;
	return false;
}

// ------------------------------------------------------------------ cue features & indexing

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD_TOKEN_RE = /[a-z0-9\u0400-\u04ff]+/g;

const GENERIC_UTTERANCES = new Set([
	"你好", "谢谢", "对不起", "是的", "不是", "怎么了", "为什么", "走吧", "等等", "好的", "没关系", "我知道了", "没事", "行吧", "什么", "哪里", "谁啊",
	"hello", "hi", "hey", "thank you", "thanks", "sorry", "yes", "no", "okay", "ok", "wait", "what", "really", "come on", "let s go", "i know", "i see", "excuse me", "goodbye", "bye",
]);

type TextFeatures = {
	norm: string;
	cjkCompact: string;
	cjkCount: number;
	words: string[];
	tokens: Set<string>;
	bigrams: Set<string>;
	wordSet: Set<string>;
	specificity: number;
};

function extractFeatures(raw: string): TextFeatures {
	const norm = normalizeSubtitleText(raw);
	const cjkChars = norm.match(CJK_CHAR_RE) ?? [];
	const cjkCompact = cjkChars.join("");
	const cjkCount = cjkChars.length;
	const words = norm.match(WORD_TOKEN_RE) ?? [];
	const wordSet = new Set(words);
	const bigrams = new Set<string>();
	const tokens = new Set<string>();
	if (cjkCount >= 2) {
		for (let i = 0; i + 1 < cjkCount; i++) {
			const bg = cjkCompact.slice(i, i + 2);
			bigrams.add(bg);
			tokens.add(`b:${bg}`);
		}
		for (let i = 0; i + 2 < cjkCount; i++) tokens.add(`t:${cjkCompact.slice(i, i + 3)}`);
	} else if (cjkCount === 1) {
		tokens.add(`u:${cjkCompact}`);
	}
	for (const w of wordSet) tokens.add(`w:${w}`);

	let specificity = 1.0;
	if (cjkCount > 0 && words.length < 2) {
		specificity = cjkCount < 5 ? ([0, 0.25, 0.35, 0.5, 0.65][cjkCount] ?? 0.65) : 1.0;
	} else if (cjkCount === 0) {
		specificity = words.length < 3 ? ([0, 0.3, 0.55][words.length] ?? 0.55) : 1.0;
	} else if (cjkCount < 5 && words.length < 3) {
		specificity = Math.min(0.75, 0.25 + cjkCount * 0.1 + words.length * 0.15);
	}
	if (GENERIC_UTTERANCES.has(norm) || (cjkCompact && words.length === 0 && GENERIC_UTTERANCES.has(cjkCompact))) {
		specificity *= 0.6;
	}
	return { norm, cjkCompact, cjkCount, words, tokens, bigrams, wordSet, specificity };
}

type IndexedCue = {
	index: number;
	start: number;
	end: number;
	text: string;
	isMusic: boolean;
	cueWeight: number;
};

type IndexedTrack = {
	cues: IndexedCue[];
	index: Map<string, number[]>;
	bytes: number;
};

const cueCache = new Map<string, IndexedTrack>();
let cueCacheBytes = 0;

export function clearSubtitleMatchCache(): void {
	cueCache.clear();
	cueCacheBytes = 0;
}

function estimateStringBytes(s: string): number {
	return 32 + s.length * 2;
}

function buildIndexedTrack(text: string, format: string): IndexedTrack {
	const parsed = parseSubtitle(text, format);
	const cues: IndexedCue[] = [];
	const index = new Map<string, number[]>();
	let bytes = 0;

	for (const c of parsed.cues) {
		// Skip pure ASS vector drawings
		if (c.kind === "keep" && /\\p[1-9]/.test(c.ass?.raw ?? "")) continue;
		const full = extractFeatures(c.text);
		if (!full.norm) continue;
		const rawLines = c.text.split("\n");
		const segments = rawLines.length > 1 ? rawLines.map(extractFeatures).filter((f) => f.norm.length > 0) : [];
		const isMusic = isLyricsOrMusic(c.text, c.ass?.style, c.kind, c.ass?.raw);
		const cueWeight = isMusic ? 0.6 : 1.0;
		const idx = cues.length;
		cues.push({ index: idx, start: c.start, end: c.end, text: c.text, isMusic, cueWeight });
		bytes += 80 + estimateStringBytes(c.text);

		const cueTokens = new Set<string>(full.tokens);
		for (const seg of segments) for (const tok of seg.tokens) cueTokens.add(tok);
		for (const tok of cueTokens) {
			let list = index.get(tok);
			if (!list) {
				list = [];
				index.set(tok, list);
				bytes += 48 + estimateStringBytes(tok);
			}
			list.push(idx);
			bytes += 8;
		}
	}
	return { cues, index, bytes };
}

function loadCachedTrack(path: string, mtimeMs: number, size: number): IndexedTrack {
	const key = `${path}\0${mtimeMs}\0${size}`;
	const hit = cueCache.get(key);
	if (hit) {
		// Refresh LRU order
		cueCache.delete(key);
		cueCache.set(key, hit);
		return hit;
	}
	const { text } = decodeSubtitle(readFileSync(path));
	const track = buildIndexedTrack(text, extname(path).slice(1).toLowerCase());
	if (track.bytes <= CUE_CACHE_MAX_TRACK_BYTES) {
		cueCache.set(key, track);
		cueCacheBytes += track.bytes;
		while (cueCache.size > CUE_CACHE_MAX_ENTRIES || cueCacheBytes > CUE_CACHE_MAX_BYTES) {
			const oldest = cueCache.keys().next().value;
			if (oldest === undefined) break;
			const evicted = cueCache.get(oldest);
			cueCache.delete(oldest);
			if (evicted) cueCacheBytes = Math.max(0, cueCacheBytes - evicted.bytes);
		}
	}
	return track;
}

// ------------------------------------------------------------------ bounded similarity & clustering

function boundedLevenshtein(a: string, b: string, maxDist: number): number {
	const m = a.length;
	const n = b.length;
	if (Math.abs(m - n) > maxDist) return maxDist + 1;
	if (m === 0) return n <= maxDist ? n : maxDist + 1;
	if (n === 0) return m <= maxDist ? m : maxDist + 1;
	const inf = maxDist + 1;
	let prev = new Int32Array(n + 1);
	let curr = new Int32Array(n + 1);
	for (let j = 0; j <= n; j++) prev[j] = j <= maxDist ? j : inf;
	for (let i = 1; i <= m; i++) {
		const lo = Math.max(1, i - maxDist);
		const hi = Math.min(n, i + maxDist);
		curr.fill(inf);
		if (i <= maxDist) curr[0] = i;
		let rowMin = curr[0]!;
		const ca = a.charCodeAt(i - 1);
		for (let j = lo; j <= hi; j++) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
			const del = prev[j]! + 1;
			const ins = curr[j - 1]! + 1;
			const sub = prev[j - 1]! + cost;
			const v = Math.min(del, ins, sub);
			curr[j] = v;
			if (v < rowMin) rowMin = v;
		}
		if (rowMin > maxDist) return inf;
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	const ans = prev[n]!;
	return ans <= maxDist ? ans : inf;
}

function setF1(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	let hit = 0;
	for (const x of small) if (large.has(x)) hit++;
	return hit === 0 ? 0 : (2 * hit) / (a.size + b.size);
}

function segmentSimilarity(q: TextFeatures, seg: TextFeatures): number {
	if (q.norm === seg.norm) return 1.0;
	if (q.cjkCount >= 2 && q.words.length < 2 && q.cjkCompact === seg.cjkCompact) return 1.0;

	let containedSim = 0;
	if (q.cjkCompact.length >= 4 && seg.cjkCompact.includes(q.cjkCompact)) {
		containedSim = Math.max(containedSim, 0.85 + 0.15 * (q.cjkCompact.length / seg.cjkCompact.length));
	}
	if (q.norm.length >= 6 && seg.norm.includes(q.norm)) {
		containedSim = Math.max(containedSim, 0.85 + 0.15 * (q.norm.length / seg.norm.length));
	}
	if (seg.norm.length >= 6 && q.norm.includes(seg.norm)) {
		containedSim = Math.max(containedSim, 0.8 * (seg.norm.length / q.norm.length));
	}

	const useCjk = q.cjkCount > 0 && q.words.length < 2;
	const tokenOverlap = useCjk && q.bigrams.size > 0 && seg.bigrams.size > 0
		? setF1(q.bigrams, seg.bigrams)
		: !useCjk && q.wordSet.size > 0 && seg.wordSet.size > 0
			? setF1(q.wordSet, seg.wordSet)
			: setF1(q.tokens, seg.tokens);

	const s1 = useCjk ? q.cjkCompact : q.norm;
	const s2 = useCjk ? seg.cjkCompact : seg.norm;
	const maxLen = Math.max(s1.length, s2.length);
	let levSim = 0;
	if (maxLen > 0) {
		const maxDist = Math.ceil(maxLen * 0.45);
		const d = boundedLevenshtein(s1, s2, maxDist);
		if (d <= maxDist) levSim = 1 - d / maxLen;
	}

	return Math.max(containedSim, 0.65 * levSim + 0.35 * tokenOverlap, tokenOverlap * 0.92);
}

type CueHit = {
	queryIndex: number;
	query: string;
	cueIndex: number;
	startS: number;
	endS: number;
	text: string;
	rawSim: number;
	weightedScore: number;
};

type TrackMeta = {
	source: "local" | "online";
	file: string;
	videoPath?: string;
	track?: string;
	candidateRef?: string;
	episodes: EpisodeRef[];
};

type QueryEntry = { index: number; raw: string; feat: TextFeatures };

function matchTrack(track: IndexedTrack, queries: QueryEntry[], meta: TrackMeta): SubtitleMatch[] {
	if (!track.cues.length || !queries.length) return [];

	const allHits: CueHit[] = [];
	const featureCache = new Map<number, { full: TextFeatures; segments: TextFeatures[] }>();
	const featuresOf = (cue: IndexedCue) => {
		let cached = featureCache.get(cue.index);
		if (!cached) {
			const full = extractFeatures(cue.text);
			const rawLines = cue.text.split("\n");
			const segments = rawLines.length > 1 ? rawLines.map(extractFeatures).filter((f) => f.norm.length > 0) : [];
			cached = { full, segments };
			featureCache.set(cue.index, cached);
		}
		return cached;
	};
	for (const q of queries) {
		const candidateCounts = new Map<number, number>();
		for (const tok of q.feat.tokens) {
			const postings = track.index.get(tok);
			if (!postings) continue;
			for (const cueIdx of postings) candidateCounts.set(cueIdx, (candidateCounts.get(cueIdx) ?? 0) + 1);
		}
		if (!candidateCounts.size) continue;

		// Keep the top prefiltered candidates when a very common token hits hundreds of cues.
		let candidates = [...candidateCounts.entries()];
		if (candidates.length > 250) {
			candidates.sort((a, b) => b[1] - a[1]);
			candidates = candidates.slice(0, 250);
		}

		const qHits: CueHit[] = [];
		for (const [cueIdx] of candidates) {
			const cue = track.cues[cueIdx]!;
			const feat = featuresOf(cue);
			let rawSim = segmentSimilarity(q.feat, feat.full);
			for (const seg of feat.segments) {
				const s = segmentSimilarity(q.feat, seg);
				if (s > rawSim) rawSim = s;
			}
			if (rawSim < 0.55) continue;
			const spec = Math.min(q.feat.specificity, cue.cueWeight);
			const weightedScore = rawSim * spec;
			qHits.push({
				queryIndex: q.index,
				query: q.raw,
				cueIndex: cue.index,
				startS: cue.start,
				endS: cue.end,
				text: cue.text,
				rawSim,
				weightedScore,
			});
		}
		qHits.sort((a, b) => b.weightedScore - a.weightedScore || b.rawSim - a.rawSim);
		allHits.push(...qHits.slice(0, 20));
	}
	if (!allHits.length) return [];

	allHits.sort((a, b) => a.startS - b.startS || a.cueIndex - b.cueIndex);

	const qCount = queries.length;
	type Cluster = { picked: CueHit[]; score: number; startS: number; endS: number };
	const clusters: Cluster[] = [];

	for (let i = 0; i < allHits.length; i++) {
		const anchor = allHits[i]!;
		const windowEnd = anchor.startS + COOCCURRENCE_WINDOW_S;
		const bestByQuery = new Map<number, CueHit>();
		for (let j = i; j < allHits.length && allHits[j]!.startS <= windowEnd; j++) {
			const h = allHits[j]!;
			const prev = bestByQuery.get(h.queryIndex);
			if (!prev) {
				bestByQuery.set(h.queryIndex, h);
				continue;
			}
			// Prefer stronger score; on near-tie prefer in-order progression relative to anchor.
			const diff = h.weightedScore - prev.weightedScore;
			if (diff > 0.02) {
				bestByQuery.set(h.queryIndex, h);
			} else if (Math.abs(diff) <= 0.02) {
				const prevInOrder = h.queryIndex > anchor.queryIndex ? prev.startS >= anchor.startS : prev.startS <= anchor.startS;
				const hInOrder = h.queryIndex > anchor.queryIndex ? h.startS >= anchor.startS : h.startS <= anchor.startS;
				if (hInOrder && !prevInOrder) bestByQuery.set(h.queryIndex, h);
			}
		}
		const picked = [...bestByQuery.values()];
		const k = picked.length;
		const avgWeighted = picked.reduce((s, h) => s + h.weightedScore, 0) / k;

		let score: number;
		if (qCount === 1) {
			score = picked[0]!.weightedScore;
		} else if (k === 1) {
			score = picked[0]!.weightedScore * 0.72;
		} else {
			const byQuery = [...picked].sort((a, b) => a.queryIndex - b.queryIndex);
			let orderedPairs = 0;
			let totalPairs = 0;
			for (let a = 0; a < byQuery.length; a++) {
				for (let b = a + 1; b < byQuery.length; b++) {
					totalPairs++;
					const pa = byQuery[a]!;
					const pb = byQuery[b]!;
					if (pa.startS < pb.startS || (pa.startS === pb.startS && pa.cueIndex <= pb.cueIndex)) orderedPairs++;
				}
			}
			const orderRatio = totalPairs > 0 ? orderedPairs / totalPairs : 1;
			const coverage = k / qCount;
			score = Math.min(1, avgWeighted * (0.7 + 0.22 * coverage + (0.04 * Math.min(k - 1, 3)) / 3 + 0.04 * orderRatio));
		}

		const byTime = [...picked].sort((a, b) => a.startS - b.startS || a.cueIndex - b.cueIndex);
		clusters.push({
			picked: byTime,
			score: Number(score.toFixed(4)),
			startS: byTime[0]!.startS,
			endS: Math.max(...byTime.map((h) => h.endS)),
		});
	}

	// Deduplicate overlapping windows in the same track, keeping highest score.
	clusters.sort((a, b) => b.score - a.score || b.picked.length - a.picked.length || a.startS - b.startS);
	const kept: Cluster[] = [];
	for (const c of clusters) {
		if (kept.some((k) => Math.abs(k.startS - c.startS) <= COOCCURRENCE_WINDOW_S)) continue;
		kept.push(c);
		if (kept.length >= 5) break;
	}

	const firstEp = meta.episodes[0];
	return kept.map((c) => {
		const uniqueCues = [...new Set(c.picked.map((h) => h.cueIndex))].sort((a, b) => a - b);
		const firstCueIdx = uniqueCues[0]!;
		const lastCueIdx = uniqueCues[uniqueCues.length - 1]!;
		const contextBefore = track.cues.slice(Math.max(0, firstCueIdx - 2), firstCueIdx).map((x) => x.text);
		const contextAfter = track.cues.slice(lastCueIdx + 1, lastCueIdx + 3).map((x) => x.text);
		const snippet = uniqueCues.map((idx) => track.cues[idx]!.text).join(" / ");
		return {
			source: meta.source,
			file: meta.file,
			videoPath: meta.videoPath,
			track: meta.track,
			candidateRef: meta.candidateRef,
			episodes: meta.episodes,
			season: firstEp?.season,
			episode: firstEp?.episode,
			timestampS: c.startS,
			endS: c.endS,
			score: c.score,
			matchedCount: c.picked.length,
			snippet,
			contextBefore,
			contextAfter,
			matchedLines: c.picked.map((h) => ({
				queryIndex: h.queryIndex,
				query: h.query,
				cueIndex: h.cueIndex,
				startS: h.startS,
				endS: h.endS,
				text: h.text,
				score: Number(h.weightedScore.toFixed(4)),
			})),
		};
	});
}

// ------------------------------------------------------------------ safe online archive unpacking

function safeArchiveRel(name: string): string | undefined {
	const n = name.replace(/\\/g, "/");
	if (!n || n.startsWith("/") || /^[a-z]:/i.test(n) || n.includes("\0")) return undefined;
	const parts = n.split("/");
	if (parts.some((p) => p === "..")) return undefined;
	if (parts.length > 5) return undefined;
	return n;
}

function isNestedArchiveBytes(buf: Buffer): boolean {
	if (buf.length < 4) return false;
	if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return true; // zip
	if (buf.toString("latin1", 0, 4) === "Rar!") return true; // rar
	if (buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) return true; // 7z
	if (buf[0] === 0x1f && buf[1] === 0x8b) return true; // gzip
	if (buf.length > 262 && buf.toString("latin1", 257, 262) === "ustar") return true; // tar
	return false;
}

function decodeZipEntryName(raw: Uint8Array, utf8Flag: boolean): string {
	if (utf8Flag) return new TextDecoder("utf-8").decode(raw);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} catch {
		return decodeSubtitle(raw).text;
	}
}

function safeUnpackZip(buf: Buffer, outDir: string): string[] {
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new ReelixError("bad_archive", "not a valid zip file");
	const count = buf.readUInt16LE(eocd + 10);
	let off = buf.readUInt32LE(eocd + 16);
	if (count > ARCHIVE_MAX_FILES) {
		throw new ReelixError("archive_limits", `archive has ${count} entries (limit ${ARCHIVE_MAX_FILES})`);
	}

	const rootResolved = resolve(outDir);
	const out: string[] = [];
	let fileCount = 0;
	let totalBytes = 0;

	for (let n = 0; n < count; n++) {
		if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
			throw new ReelixError("bad_archive", "corrupt zip directory");
		}
		const flags = buf.readUInt16LE(off + 8);
		const method = buf.readUInt16LE(off + 10);
		const csize = buf.readUInt32LE(off + 20);
		const usize = buf.readUInt32LE(off + 24);
		const nlen = buf.readUInt16LE(off + 28);
		const elen = buf.readUInt16LE(off + 30);
		const clen = buf.readUInt16LE(off + 32);
		const local = buf.readUInt32LE(off + 42);
		const name = decodeZipEntryName(buf.subarray(off + 46, off + 46 + nlen), (flags & 0x800) !== 0);
		off += 46 + nlen + elen + clen;

		if (name.endsWith("/")) continue;
		if (flags & 1) throw new ReelixError("encrypted_archive", "archive is password-protected");
		const rel = safeArchiveRel(name);
		if (!rel) throw new ReelixError("archive_unsafe", `archive contains unsafe path "${name}"`);
		if (NESTED_ARCHIVE_EXT.test(rel)) {
			throw new ReelixError("archive_unsafe", `nested archive "${rel}" is not allowed`);
		}

		fileCount++;
		if (fileCount > ARCHIVE_MAX_FILES) {
			throw new ReelixError("archive_limits", `archive exceeds ${ARCHIVE_MAX_FILES} files limit`);
		}
		if (totalBytes + usize > ARCHIVE_MAX_BYTES) {
			throw new ReelixError("archive_limits", `archive unpacks to more than ${ARCHIVE_MAX_BYTES / (1024 * 1024)} MB`);
		}
		if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
			throw new ReelixError("bad_archive", "corrupt zip local header");
		}
		const lnlen = buf.readUInt16LE(local + 26);
		const lelen = buf.readUInt16LE(local + 28);
		const dataStart = local + 30 + lnlen + lelen;
		if (dataStart + csize > buf.length) throw new ReelixError("bad_archive", "truncated zip entry");
		const data = buf.subarray(dataStart, dataStart + csize);

		const remaining = ARCHIVE_MAX_BYTES - totalBytes;
		let content: Buffer;
		if (method === 0) {
			if (data.length > remaining) {
				throw new ReelixError("archive_limits", `archive unpacks to more than ${ARCHIVE_MAX_BYTES / (1024 * 1024)} MB`);
			}
			content = Buffer.from(data);
		} else if (method === 8) {
			try {
				content = inflateRawSync(data, { maxOutputLength: remaining });
			} catch (e) {
				const err = e as { code?: string };
				if (err.code === "ERR_BUFFER_TOO_LARGE" || /output length|maxOutputLength/i.test(errorMessage(e))) {
					throw new ReelixError("archive_limits", `archive unpacks to more than ${ARCHIVE_MAX_BYTES / (1024 * 1024)} MB`);
				}
				throw new ReelixError("bad_archive", `failed to inflate "${rel}": ${errorMessage(e)}`);
			}
		} else {
			throw new ReelixError("unsupported_archive", `zip compression method ${method} is not supported`);
		}

		totalBytes += content.length;
		if (totalBytes > ARCHIVE_MAX_BYTES) {
			throw new ReelixError("archive_limits", `archive unpacks to more than ${ARCHIVE_MAX_BYTES / (1024 * 1024)} MB`);
		}
		if (isNestedArchiveBytes(content)) {
			throw new ReelixError("archive_unsafe", `nested archive content detected in "${rel}"`);
		}

		const dest = resolve(rootResolved, rel);
		if (!dest.startsWith(rootResolved + sep)) {
			throw new ReelixError("archive_unsafe", `archive entry "${rel}" escapes temp directory`);
		}
		if (!TEXT_SUB_EXT.test(rel)) continue;
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, content);
		out.push(dest);
	}
	return out;
}

function safeUnpackForMatch(bytes: Uint8Array, filename: string, outDir: string): string[] {
	mkdirSync(outDir, { recursive: true });
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const head = buf.subarray(0, 8);
	if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) {
		return safeUnpackZip(buf, outDir);
	}
	if (head.toString("latin1", 0, 4) === "Rar!" || (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc) || (head[0] === 0x1f && head[1] === 0x8b)) {
		throw new ReelixError("unsupported_archive", `archive format of "${basename(filename)}" is not supported for read-only online matching`);
	}
	const safeName = basename(filename).replace(/[^\w.\-\u4e00-\u9fff]/g, "_") || "subtitle.srt";
	if (!TEXT_SUB_EXT.test(safeName)) {
		const sample = buf.subarray(0, 4000).toString("latin1");
		if (!/-->|\[Script Info\]/i.test(sample)) return [];
	}
	if (buf.length > ARCHIVE_MAX_BYTES) {
		throw new ReelixError("archive_limits", `subtitle "${safeName}" exceeds ${ARCHIVE_MAX_BYTES / (1024 * 1024)} MB limit`);
	}
	const dest = join(outDir, TEXT_SUB_EXT.test(safeName) ? safeName : `${safeName}.srt`);
	writeFileSync(dest, buf);
	return [dest];
}

// ------------------------------------------------------------------ local & online ranking helpers

type LocalVideoRecord = { path: string; episodes: EpisodeRef[] };

function localVideosWithEpisodes(app: Reelix, titleId: string, season?: number): LocalVideoRecord[] {
	const rows = app.db.prepare("SELECT f.id, f.dest FROM files f WHERE f.title_id = ? AND f.kind = 'video' ORDER BY f.dest").all(titleId) as { id: number; dest: string }[];
	const epStmt = app.db.prepare("SELECT season, episode FROM file_episodes WHERE file_id = ? ORDER BY season, episode");
	const out: LocalVideoRecord[] = [];
	for (const r of rows) {
		const episodes = (epStmt.all(r.id) as EpisodeRef[]).map((e) => ({ season: e.season, episode: e.episode }));
		if (season !== undefined && !episodes.some((e) => e.season === season)) continue;
		out.push({ path: r.dest, episodes });
	}
	return out;
}

function episodeGroupKey(m: SubtitleMatch): string {
	if (m.episodes.length > 0) return m.episodes.map((e) => `S${e.season}E${e.episode}`).join(",");
	return m.videoPath ?? m.file;
}

function isDistinctScene(a: SubtitleMatch, b: SubtitleMatch): boolean {
	if (episodeGroupKey(a) !== episodeGroupKey(b)) return true;
	return Math.abs(a.timestampS - b.timestampS) > COOCCURRENCE_WINDOW_S;
}

function isMachineCandidate(c: SubCandidate): boolean {
	if (c.machine) return true;
	return c.tags.some((t) => MACHINE_TAG_RE.test(t)) || MACHINE_TAG_RE.test(c.release);
}

const CAND_LANG_RE: Record<SubLang, RegExp> = {
	zh: /zh|chi|zho|chs|cht|cmn|yue|简|繁|中|双语|bilingual/i,
	en: /^en$|^eng$|english|英/i,
	fr: /^fr$|^fre$|^fra$|french|fran[cç]ais|法/i,
	ru: /^ru$|^rus$|russian|рус|俄/i,
	ja: /^ja$|^jpn$|japanese|日/i,
};

function candidateLangRank(c: SubCandidate, wanted: readonly SubLang[]): number {
	const iso = c.language?.toLowerCase();
	const tags = c.languages;
	for (let i = 0; i < wanted.length; i++) {
		const lang = wanted[i]!;
		const re = CAND_LANG_RE[lang];
		if ((iso && re.test(iso)) || tags.some((t) => re.test(t))) return (wanted.length - i) * 20;
	}
	if (!iso && !tags.length) return 5;
	return -1;
}

function rankOnlineCandidate(c: SubCandidate, title: Title, wanted: readonly SubLang[], season?: number): number {
	const langScore = candidateLangRank(c, wanted);
	if (langScore < 0) return -1;
	let score = langScore;
	if (title.kind === "tv") {
		if (c.episode === undefined) score += 25; // prefer season pack
		if (season !== undefined && c.season === season) score += 15;
	}
	if (c.formats.some((f) => /^(ass|ssa)$/i.test(f))) score += 6;
	else if (c.formats.some((f) => /^(srt|vtt)$/i.test(f))) score += 4;
	if (c.tags.some((t) => /官方|trusted|official|season pack/i.test(t))) score += 8;
	if (c.hearingImpaired) score -= 5;
	if (c.downloads && c.downloads > 0) score += Math.min(10, Math.log10(c.downloads + 1) * 3);
	return score;
}

function inferOnlineEpisodes(filePath: string, cand: SubCandidate, season?: number): { episodes: EpisodeRef[]; seasonMismatch: boolean } {
	const parsed = parseReleaseName(basename(filePath));
	const inferredSeason = parsed.season ?? cand.season ?? season;
	if (season !== undefined && parsed.season !== undefined && parsed.season !== season) {
		return { episodes: [], seasonMismatch: true };
	}
	if (parsed.episodes?.length && inferredSeason !== undefined) {
		return { episodes: parsed.episodes.map((ep) => ({ season: inferredSeason, episode: ep })), seasonMismatch: false };
	}
	if (cand.episode !== undefined && inferredSeason !== undefined) {
		return { episodes: [{ season: inferredSeason, episode: cand.episode }], seasonMismatch: false };
	}
	return { episodes: [], seasonMismatch: false };
}

function extractOutcome(e: unknown): Outcome | undefined {
	if (isOutcomeError(e)) return e.outcome;
	if (e instanceof ReelixError) {
		const detail = e.detail as { outcome?: unknown; url?: unknown } | undefined;
		if (isOutcome(detail?.outcome)) return detail.outcome;
		switch (e.code) {
			case "daily_limit":
			case "rate_limited":
				return { outcome: "rate_limited" };
			case "verification_required":
			case "needs_verification":
				return { outcome: "needs_verification", url: typeof detail?.url === "string" ? detail.url : "" };
			case "not_configured":
			case "needs_auth":
				return { outcome: "needs_auth" };
			case "source_unavailable":
			case "unavailable":
				return { outcome: "unavailable", message: e.message };
		}
	}
	return undefined;
}

function isProviderLevelBlock(e: unknown, outcome?: Outcome): boolean {
	if (outcome) return true;
	if (!(e instanceof ReelixError)) return false;
	return ["daily_limit", "rate_limited", "verification_required", "needs_verification", "not_configured", "needs_auth", "source_unavailable", "unavailable"].includes(e.code);
}

// ------------------------------------------------------------------ main entry point

export async function matchSubtitleLines(app: Reelix, title: Title, opts: MatchLinesOptions): Promise<SubtitleMatchOutput> {
	const targetLanguages = (opts.languages?.length ? opts.languages : wantedLanguages(app)) as SubLang[];
	const explicitLangs = !!opts.languages?.length;
	const localDeadlineMs = opts.budgets?.localDeadlineMs ?? DEFAULT_LOCAL_DEADLINE_MS;
	const maxLocalFiles = opts.budgets?.maxLocalFiles ?? DEFAULT_MAX_LOCAL_FILES;
	const maxEmbeddedExtracts = opts.budgets?.maxEmbeddedExtracts ?? DEFAULT_MAX_EMBEDDED_EXTRACTS;
	const maxFileBytes = opts.budgets?.maxFileBytes ?? DEFAULT_MAX_SUBTITLE_BYTES;
	const localDeadline = Date.now() + localDeadlineMs;

	const queries: QueryEntry[] = [];
	for (let i = 0; i < opts.lines.length; i++) {
		const raw = opts.lines[i]!.trim();
		if (!raw) continue;
		const feat = extractFeatures(raw);
		if (!feat.norm) continue;
		queries.push({ index: i, raw, feat });
	}

	const skippedFiles: SkippedLocalFile[] = [];
	const skippedSources: SkippedSubSource[] = [];
	const notes: string[] = [];
	let partial = false;
	let truncated = false;
	let searchedLocalFiles = 0;
	let downloadedPacks = 0;
	const allMatches: SubtitleMatch[] = [];

	if (!queries.length) {
		return {
			title: `${title.name} (${title.year ?? "?"})`,
			season: opts.season,
			matches: [],
			ambiguous: false,
			partial: false,
			truncated: false,
			skippedFiles,
			searchedLocalFiles: 0,
			downloadedPacks: 0,
			skippedSources,
			note: "No searchable dialogue text remained after normalization.",
		};
	}

	const videos = localVideosWithEpisodes(app, title.id, opts.season);
	const dirCache = new Map<string, string[]>();
	const readDirCached = (dir: string): string[] => {
		let list = dirCache.get(dir);
		if (!list) {
			list = readdirSync(dir);
			dirCache.set(dir, list);
		}
		return list;
	};
	const stopLocal = (budgetReached = false): boolean => {
		if (!budgetReached && !opts.signal?.aborted && Date.now() < localDeadline) return false;
		partial = true;
		truncated = true;
		return true;
	};
	const skipLocal = (file: string, reason: string) => {
		partial = true;
		skippedFiles.push({ file, reason });
	};
	const sizeLimit = `exceeds ${Math.round(maxFileBytes / (1024 * 1024) * 10) / 10} MB limit`;

	const videosWithSidecar = new Set<string>();
	const unavailableVideos = new Set<string>();

	// Phase A: External sidecar text subtitles FIRST (strictly via isSidecarOf)
	outerA: for (const v of videos) {
		if (stopLocal()) break;
		if (!existsSync(v.path)) {
			if (stopLocal(searchedLocalFiles >= maxLocalFiles)) break;
			searchedLocalFiles++;
			unavailableVideos.add(v.path);
			skipLocal(basename(v.path), "video file is missing or inaccessible");
			continue;
		}
		const dir = dirname(v.path);
		let folder: string[];
		try {
			folder = readDirCached(dir);
		} catch (e) {
			if (stopLocal(searchedLocalFiles >= maxLocalFiles)) break;
			searchedLocalFiles++;
			skipLocal(basename(v.path), errorMessage(e));
			dirCache.set(dir, []);
			continue;
		}
		const sidecars = folder
			.filter((n) => TEXT_SUB_EXT.test(n) && isSidecarOf(v.path, n, folder))
			.filter((n) => !explicitLangs || !fileMatches(n, SUBTITLE_LANGUAGES) || fileMatches(n, targetLanguages));
		if (sidecars.length > 0) videosWithSidecar.add(v.path);
		sidecars.sort((a, b) => Number(fileMatches(b, targetLanguages)) - Number(fileMatches(a, targetLanguages)) || a.localeCompare(b));

		for (const name of sidecars) {
			if (stopLocal(searchedLocalFiles >= maxLocalFiles)) break outerA;
			const subPath = join(dir, name);
			searchedLocalFiles++;
			try {
				const st = statSync(subPath);
				if (!st.isFile()) {
					skipLocal(name, "not a regular subtitle file");
					continue;
				}
				if (st.size > maxFileBytes) {
					skipLocal(name, sizeLimit);
					continue;
				}
				const indexed = loadCachedTrack(subPath, st.mtimeMs, st.size);
				const hits = matchTrack(indexed, queries, {
					source: "local",
					file: name,
					videoPath: v.path,
					episodes: v.episodes,
				});
				allMatches.push(...hits);
			} catch (e) {
				skipLocal(name, errorMessage(e));
			}
		}
	}

	// Phase B: Lazy-extract embedded text tracks ONLY when sidecars miss
	if (allMatches.length === 0 && !truncated && videos.length > 0) {
		const orderedVideos = [
			...videos.filter((v) => !unavailableVideos.has(v.path) && !videosWithSidecar.has(v.path)),
			...videos.filter((v) => !unavailableVideos.has(v.path) && videosWithSidecar.has(v.path)),
		];
		let embeddedExtracts = 0;
		let probedVideos = 0;
		let embTmpDir: string | undefined;
		try {
			outerB: for (const v of orderedVideos) {
				const probeTime = localDeadline - Date.now();
				if (stopLocal(probeTime <= 0 || searchedLocalFiles + probedVideos >= maxLocalFiles || embeddedExtracts >= maxEmbeddedExtracts)) break;
				let p: Awaited<ReturnType<typeof probe>>;
				try {
					probedVideos++;
					p = await probe(v.path, { timeoutMs: probeTime, signal: opts.signal });
				} catch (e) {
					skipLocal(basename(v.path), `ffprobe failed: ${errorMessage(e)}`);
					if (stopLocal()) break;
					continue;
				}
				const tracks = p.subtitles.filter((s) => TEXT_CODECS.has(s.codec.toLowerCase()) && trackMatches(s, targetLanguages));
				for (const s of tracks) {
					if (stopLocal(searchedLocalFiles + probedVideos >= maxLocalFiles || embeddedExtracts >= maxEmbeddedExtracts)) break outerB;
					if (!embTmpDir) embTmpDir = mkdtempSync(join(tmpdir(), "reelix-submatch-"));
					const src = { kind: "embedded" as const, index: s.index, codec: s.codec, language: s.language, title: s.title };
					const ext = trackFormat(src);
					const outPath = join(embTmpDir, `track-${embeddedExtracts}-${s.index}.${ext}`);
					const extractTime = localDeadline - Date.now();
					if (stopLocal(extractTime <= 0)) break outerB;
					try {
						embeddedExtracts++;
						searchedLocalFiles++;
						await extractTrack(v.path, src, outPath, { timeoutMs: extractTime, signal: opts.signal });
						if (stopLocal()) break outerB;
						const st = statSync(outPath);
						if (st.size > maxFileBytes) {
							skipLocal(`${basename(v.path)}#${s.index}`, sizeLimit);
							continue;
						}
						const { text } = decodeSubtitle(readFileSync(outPath));
						const indexed = buildIndexedTrack(text, ext);
						const label = `#${s.index} ${s.codec}${s.language ? ` ${s.language}` : ""}${s.title ? ` "${s.title}"` : ""}`;
						const hits = matchTrack(indexed, queries, {
							source: "local",
							file: basename(v.path),
							videoPath: v.path,
							track: label,
							episodes: v.episodes,
						});
						allMatches.push(...hits);
					} catch (e) {
						skipLocal(`${basename(v.path)}#${s.index}`, errorMessage(e));
						if (stopLocal()) break outerB;
					}
				}
			}
		} finally {
			if (embTmpDir) rmSync(embTmpDir, { recursive: true, force: true });
		}
	}

	const rankAndDedupe = (list: SubtitleMatch[]): SubtitleMatch[] => {
		const sorted = [...list].sort(
			(a, b) =>
				b.score - a.score ||
				b.matchedCount - a.matchedCount ||
				(a.source === b.source ? 0 : a.source === "local" ? -1 : 1) ||
				a.timestampS - b.timestampS,
		);
		const deduped: SubtitleMatch[] = [];
		for (const m of sorted) {
			if (deduped.some((d) => episodeGroupKey(d) === episodeGroupKey(m) && Math.abs(d.timestampS - m.timestampS) <= COOCCURRENCE_WINDOW_S)) {
				continue;
			}
			deduped.push(m);
		}
		return deduped;
	};

	const computeAmbiguity = (ranked: SubtitleMatch[]): { ambiguous: boolean; scoreMargin?: number } => {
		const top1 = ranked[0];
		if (!top1) return { ambiguous: false, scoreMargin: undefined };
		const top2 = ranked.slice(1).find((m) => isDistinctScene(top1, m));
		const scoreMargin = top2 ? Number((top1.score - top2.score).toFixed(4)) : undefined;
		const ambiguous = (top2 !== undefined && top1.score - top2.score < 0.08) || top1.score < 0.45;
		return { ambiguous, scoreMargin };
	};

	let ranked = rankAndDedupe(allMatches);
	let amb = computeAmbiguity(ranked);

	// Phase C: Read-only online branch (opt-in via allow_online: true)
	const localStrong = ranked.length > 0 && !amb.ambiguous && ranked[0]!.score >= 0.8;
	if (opts.allow_online && !opts.signal?.aborted && !localStrong) {
		const maxPacks = Math.max(1, Math.min(3, Math.trunc(opts.max_online_packs ?? 2)));
		let searchRes: Awaited<ReturnType<typeof searchSubtitleCandidates>> | undefined;
		try {
			searchRes = await searchSubtitleCandidates(app, title, {
				season: opts.season,
				languages: targetLanguages,
				signal: opts.signal,
			});
		} catch (e) {
			skippedSources.push({ source: "online", label: "Online subtitle sources", reason: errorMessage(e), outcome: extractOutcome(e) });
			partial = true;
		}

		if (searchRes) {
			skippedSources.push(...searchRes.skipped);
			if (searchRes.skipped.some((s) => s.outcome !== undefined)) {
				partial = true;
			}
			for (const err of searchRes.errors) {
				skippedSources.push({ source: "online", label: "Online subtitle sources", reason: err });
				partial = true;
			}
			if (searchRes.note) notes.push(searchRes.note);

			const candidates = searchRes.candidates
				.filter((c) => !isMachineCandidate(c))
				.map((c) => ({ c, rank: rankOnlineCandidate(c, title, targetLanguages, opts.season) }))
				.filter((x) => x.rank >= 0)
				.sort((a, b) => b.rank - a.rank)
				.map((x) => x.c);

			if (candidates.length > 0) {
				const onlineTmpDir = mkdtempSync(join(tmpdir(), "reelix-submatch-"));
				const blockedProviders = new Set<string>();
				const seenSkipped = new Set<string>(skippedSources.map((s) => `${s.source}\0${s.reason}`));
				const pushSkipped = (entry: SkippedSubSource) => {
					const k = `${entry.source}\0${entry.reason}`;
					if (seenSkipped.has(k)) return;
					seenSkipped.add(k);
					skippedSources.push(entry);
				};

				try {
					for (let ci = 0; ci < candidates.length && downloadedPacks < maxPacks; ci++) {
						if (opts.signal?.aborted) {
							partial = true;
							truncated = true;
							break;
						}
						const cand = candidates[ci]!;
						if (blockedProviders.has(cand.source)) continue;

						let got: { bytes: Uint8Array; filename: string };
						try {
							got = await fetchCandidate(app, cand.ref, undefined, opts.signal);
						} catch (e) {
							partial = true;
							if (opts.signal?.aborted) {
								truncated = true;
								break;
							}
							const outcome = extractOutcome(e);
							pushSkipped({ source: cand.source, label: cand.source, reason: errorMessage(e), outcome });
							if (isProviderLevelBlock(e, outcome)) blockedProviders.add(cand.source);
							continue;
						}

						// Cumulative pack count across the call, even if unpacking fails or yields 0 hits.
						downloadedPacks++;
						const packDir = join(onlineTmpDir, `pack-${downloadedPacks}`);
						let extracted: string[];
						try {
							extracted = safeUnpackForMatch(got.bytes, got.filename, packDir);
						} catch (e) {
							skippedFiles.push({ file: got.filename, reason: errorMessage(e) });
							partial = true;
							continue;
						}

						for (const filePath of extracted) {
							if (opts.signal?.aborted) {
								partial = true;
								truncated = true;
								break;
							}
							let st: ReturnType<typeof statSync>;
							try {
								st = statSync(filePath);
							} catch (e) {
								skippedFiles.push({ file: relative(packDir, filePath), reason: errorMessage(e) });
								partial = true;
								continue;
							}
							if (st.size > maxFileBytes) {
								skippedFiles.push({ file: relative(packDir, filePath), reason: `exceeds ${Math.round(maxFileBytes / (1024 * 1024) * 10) / 10} MB limit` });
								partial = true;
								continue;
							}
							const { episodes, seasonMismatch } = inferOnlineEpisodes(filePath, cand, opts.season);
							if (seasonMismatch) continue;
							try {
								const { text } = decodeSubtitle(readFileSync(filePath));
								const indexed = buildIndexedTrack(text, extname(filePath).slice(1).toLowerCase());
								const hits = matchTrack(indexed, queries, {
									source: "online",
									file: relative(packDir, filePath),
									candidateRef: cand.ref,
									episodes,
								});
								allMatches.push(...hits);
							} catch (e) {
								skippedFiles.push({ file: relative(packDir, filePath), reason: errorMessage(e) });
								partial = true;
							}
						}
					}
				} finally {
					rmSync(onlineTmpDir, { recursive: true, force: true });
				}
			}
		}

		ranked = rankAndDedupe(allMatches);
		amb = computeAmbiguity(ranked);
	}

	if (downloadedPacks > 0 || ranked.some((m) => m.source === "online")) {
		notes.push(ONLINE_TIMING_NOTE);
	}

	return {
		title: `${title.name} (${title.year ?? "?"})`,
		season: opts.season,
		matches: ranked.slice(0, MAX_MATCHES_RETURNED),
		ambiguous: amb.ambiguous,
		scoreMargin: amb.scoreMargin,
		partial,
		truncated,
		skippedFiles,
		searchedLocalFiles,
		downloadedPacks,
		skippedSources,
		note: notes.join(" ") || undefined,
	};
}

// ------------------------------------------------------------------ formatting

function formatTimestamp(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatEpisodes(episodes: EpisodeRef[]): string {
	if (!episodes.length) return "movie";
	const sorted = [...episodes].sort((a, b) => a.season - b.season || a.episode - b.episode);
	const bySeason = new Map<number, number[]>();
	for (const e of sorted) {
		const list = bySeason.get(e.season) ?? [];
		list.push(e.episode);
		bySeason.set(e.season, list);
	}
	return [...bySeason.entries()]
		.map(([s, eps]) => {
			const sTag = `S${String(s).padStart(2, "0")}`;
			const unique = [...new Set(eps)];
			if (unique.length === 1) return `${sTag}E${String(unique[0]!).padStart(2, "0")}`;
			const contiguous = unique.every((ep, idx) => idx === 0 || ep === unique[idx - 1]! + 1);
			if (contiguous) {
				return `${sTag}E${String(unique[0]!).padStart(2, "0")}-E${String(unique[unique.length - 1]!).padStart(2, "0")}`;
			}
			return unique.map((ep) => `${sTag}E${String(ep).padStart(2, "0")}`).join(",");
		})
		.join(" ");
}

export function matchLinesToText(o: SubtitleMatchOutput): string {
	const flags = [o.ambiguous ? "AMBIGUOUS" : "", o.partial ? "PARTIAL" : "", o.truncated ? "TRUNCATED" : ""].filter(Boolean);
	const header = `${o.title}${o.season !== undefined ? ` season ${o.season}` : ""} — ${o.matches.length} match(es) (scanned ${o.searchedLocalFiles} local file(s), downloaded ${o.downloadedPacks} pack(s))${flags.length ? ` [${flags.join(", ")}]` : ""}`;
	const lines: string[] = [header];

	if (!o.matches.length) {
		lines.push(o.partial ? "No matching lines found in the tracks searched. The subtitle search was incomplete." : "No matching subtitle lines found.");
	} else {
		for (const [i, m] of o.matches.entries()) {
			const ep = formatEpisodes(m.episodes);
			const ts = `${formatTimestamp(m.timestampS)}–${formatTimestamp(m.endS)}`;
			const src = m.source === "online" ? `online${m.candidateRef ? ` ${m.candidateRef}` : ""}` : `local${m.track ? ` ${m.track}` : ""}`;
			lines.push(`${i + 1}. ${ep} @ ${ts} [${src}] score=${m.score.toFixed(2)} (${m.matchedCount} line(s)) — ${outsideLine(m.file, 120)}`);
			lines.push(`   ${outsideLine(m.snippet, 240)}`);
			if (m.contextBefore.length || m.contextAfter.length) {
				const before = m.contextBefore.length ? `before: ${outsideLine(m.contextBefore.join(" | "), 120)}` : "";
				const after = m.contextAfter.length ? `after: ${outsideLine(m.contextAfter.join(" | "), 120)}` : "";
				lines.push(`   (${[before, after].filter(Boolean).join(" ; ")})`);
			}
		}
	}

	if (o.scoreMargin !== undefined && o.ambiguous) {
		lines.push(`Ambiguity: top score margin is ${o.scoreMargin.toFixed(2)}.`);
	}
	if (o.skippedFiles.length) {
		lines.push(`Skipped files (${o.skippedFiles.length}): ${o.skippedFiles.map((f) => `${outsideLine(f.file, 80)} (${outsideLine(f.reason, 120)})`).join("; ")}`);
	}
	if (o.skippedSources.length) {
		lines.push(`Skipped sources (${o.skippedSources.length}): ${o.skippedSources.map((s) => `${s.label}: ${outsideLine(s.reason, 120)}`).join("; ")}`);
	}
	if (o.note) lines.push(`Note: ${o.note}`);
	return lines.join("\n");
}
