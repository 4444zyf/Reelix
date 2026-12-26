# Reelix UI Redesign — Visual & Interaction Specification (Opus)

Date: 2026-12-26
Status: Ready to build (Phase 2–3 of [ui-rearchitecture.md](ui-rearchitecture.md) §8.2)
Contract: [ui-rearchitecture.md](ui-rearchitecture.md). Every behaviour below implements a rule there; where this document says *how it looks*, that document says *what it must do*. If the two ever disagree, the contract wins and this document gets fixed.
Mock-ups: [mocks/ui-rearchitecture/index.html](mocks/ui-rearchitecture/index.html) (open the file in a browser; the bar at the top switches **Marquee / Paper**, **Populated / Quiet · Empty**, **1360 / Short / 390**, plus scenarios for each page).

| Mock | Covers |
| --- | --- |
| [library.html](mocks/ui-rearchitecture/library.html) | Shelf \| Collections, type pills, sort, search, badge slot, hint strip, `CleanupSheet`, phone filter sheet, loading/error |
| [discover.html](mocks/ui-rearchitecture/discover.html) | Search, Plan film night, Spotlight + grid, Complete your shelf (open / dismissed-only / none), Curator migration hint, Trending, `?q=` precedence |
| [following.html](mocks/ui-rearchitecture/following.html) | Active / Paused / Finished / All, Upcoming (capped), Missing seasons (grouped, gated), empty follows + gaps |
| [detail.html](mocks/ui-rearchitecture/detail.html) | `TitleContextBanners` (trash, unlinked, season gap, unplayed space, empty slot), Collection Detail (progress jump, one Fill missing, mute chip) |
| [inbox-settings.html](mocks/ui-rearchitecture/inbox-settings.html) | Inbox `trashExpiring` + low-space card + historical programme, Downloads free space, Settings Overview storage + Library Maintenance dialog |
| [shared.css](mocks/ui-rearchitecture/shared.css), [shared.js](mocks/ui-rearchitecture/shared.js) | Shell (grouped Sidebar, BottomNav + More sheet), primitives, poster art, preview bar |

---

## 0. The decisions in one screen

1. **Quiet by default.** Every intelligence surface has a *populated* look and a *zero-height* look. Nothing renders a box to say "nothing here" except the page's own primary list.
2. **One badge slot per poster.** Follow glyph and the 7-day `New` share a single top-left capsule; the kind tag keeps the top-right and disappears when the active pill already says it.
3. **Two levels, two weights.** Level 1 is the filled segmented control the app already uses (`Tabs`); Level 2 is outline pills (the Inbox filter recipe). A 1px rule separates them.
4. **Tone = meaning, everywhere.** `warning` = a deadline (expiring trash, low space), `info` = reversible with no deadline (unlinked, active transfers), `primary` = acquire/new (gaps, `New`, attention), `muted-fg` = optional housekeeping (unplayed space). The same four tones colour banners, dots, chips and Inbox cards.
5. **Spotlight is a `.feature`.** Marquee lights it like a projector (wide card, backdrop wash, glow); Paper sets it as a ruled newspaper lead with a serif pull quote. Same DOM.
6. **Complete your shelf is deliberately smaller than For you.** 17px heading, muted count, owned posters fanned and the missing one dashed/desaturated.
7. **Upcoming caps at 5 rows; Missing seasons starts folded.** The follows list stays above the fold at 1360 × 900.
8. **Restore is always per item *and* bulk, and outcomes are counted.** `restored · already restored · unavailable · conflict · failed` are rendered, never summarised as success.
9. **One recovery home.** Settings → Library → **Maintenance** (dialog) holds suggestions, kept/dismissed with Undo, removed files with Restore and the 7-day manual look. No new sidebar entry.
10. **Chat gets IDs, never prose.** Every Ask / Review in chat button sends a fixed localized intent plus stable IDs (§9).

---

## 1. Design thesis

### 1.1 Three rules

- **Surface where the intent already is** — the user opens Following to think about episodes, so missing seasons live there; nobody opens a "Curator" to think.
- **Earn every pixel** — an intelligence surface must be (a) actionable now, (b) unseen or unresolved, and (c) dismissible. If any fails, it renders nothing.
- **Make undo cheaper than the action** — dismissals, Keep, mute and removal all produce an Undo in the toast *and* a durable recovery row in Maintenance.

### 1.2 Noise budget (hard limits)

| Screen | Intelligence surfaces | Max footprint when populated | When empty |
| --- | --- | --- | --- |
| Library → Shelf | Cleanup hint strip | 1 line, 44px | 0px, no wrapper |
| Library → Collections | Released-gap line per card | 1 meta line (12px) | omitted |
| Discover | Complete your shelf; migration hint | ≤ 2 rows of finding cards; hint ≤ 4 lines | 0px, or one 32px quiet line if dismissed items exist |
| Following | Upcoming; Missing seasons | Upcoming ≤ 5 rows before expand; Missing seasons = 1 summary row (folded) | 0px / one quiet line |
| Title Detail | `TitleContextBanners` | ≤ 3 banners, each ≤ 1 header + file list | 0px (no gap, no margin) |
| Collection Detail | Progress-line gap count; mute chip | inline in the subtitle | plain progress text |
| Inbox | `trashExpiring`, low-space cleanup card | one reconciled notice each | not created |
| Downloads | Free space | 1 subtitle fragment | `free_scope: "unknown"` → omitted |

---

## 2. Visual system

All values are existing tokens from [marquee/theme.css](../themes/marquee/theme.css) and [paper/theme.css](../themes/paper/theme.css), exposed through the Tailwind names in [global.css](../packages/web/src/styles/global.css). **No new tokens, fonts or dependencies.** Two derived colours use `color-mix()` on existing tokens (tinted fills, §2.2).

### 2.1 Roles → tokens

| Role | Token (Tailwind) | Marquee | Paper | Used for |
| --- | --- | --- | --- | --- |
| Page | `--bg` (`bg-background`) + `--ambient` | `#0c0a08` + projector spill | `#f5f1ea`, no ambient | app background |
| Text | `--fg` | `#efe7dc` | `#1d1b18` | body, titles |
| Secondary text | `--muted-fg` | `#a89c8c` | `#6b645a` | meta, counts, quiet lines |
| Accent / acquire / new | `--primary` | amber `#f2b84b` | vermilion `#a83420` | primary buttons, `New`, gap dots, attention dot |
| Deadline | `--warning` | `#f5a524` | `#7a4806` | expiring trash, low space, stalled |
| Reversible, no deadline | `--info` | `#7cc4e0` | `#245a78` | unlinked restore, active-only dot, grabbed |
| Success | `--success` | `#8fd18b` | `#1f5c33` | restored, complete collection |
| Failure | `--destructive` / `--destructive-fg` | `#4a1d16` / `#ff8a73` | `#f6dcd5` / `#a3271a` | unavailable / conflict / failed outcomes, delete |
| Hairline | `--line` (`border-line`) | 7% cream | `#e6e0d5` | row separators, quiet borders |
| Quiet fill | `--surface`, `--surface-hover` | 3.5% / 7% cream | 3.5% / 7% ink | hint strip, hover |
| Inset | `--well` (`bg-well`) | 35% black | `#efeadf` | stat tiles, result boxes |
| Card | `.surface-card` (`--card-bg/-border/-shadow`) | gradient glass | flat paper | sections, finding cards |
| Floating | `.raised` | `--raised-*` | `--raised-*` | popovers, toasts |
| Lead | `.feature` (`--feature-*`) | 1.5rem card | 2px top rule + 1px bottom rule | Spotlight #1 only |
| Chrome | `.panel` | blurred dark glass | paper | sidebar, BottomNav |

### 2.2 Tone recipe (one formula for every tinted surface)

```css
/* tone ∈ { --warning, --info, --primary, --muted-fg } */
background: color-mix(in srgb, var(--tone) 7%, var(--card));
border: 1px solid color-mix(in srgb, var(--tone) 28%, var(--card-border));
box-shadow: inset 3px 0 0 var(--tone);           /* the left rule carries the meaning */
/* badges: */ background: color-mix(in srgb, var(--tone) 14%, transparent); color: var(--tone);
```

Paper drops the box radius on banners and cards and keeps only rules (see §2.5). The left 3px rule is the colour-independent cue (it is also distinguished by icon and copy, §7).

### 2.3 Typography

| Role | Face | Size / line | Weight / tracking | Tailwind |
| --- | --- | --- | --- | --- |
| Screen title (`Screen` h1) | `--display-font` | 36px desktop, 30px phone, 20px compact | `--display-weight`, `--display-tracking` | `display text-3xl md:text-4xl` (unchanged) |
| Section heading | display | 20 / 1.2 | display | `display text-xl` |
| *Quiet* section heading (Complete your shelf, fold summaries) | display | 17–18 / 1.2 | display | `display text-[17px]` / `text-lg` |
| Spotlight title | display | 40 Marquee · 46 Paper · 30–32 phone | display | `display text-[40px] leading-[1.05]` |
| Card title (poster, finding, collection) | display | 16–18 / 1.15 | display | `display text-base` / `text-lg` |
| Group header / eyebrow | `--ui-font` | 11 / 1 | 600, `tracking-wider`, uppercase | `text-[11px] font-semibold uppercase tracking-wider` |
| Body / rows | ui | 14 / 1.5 | 400–600 | `text-sm` |
| Meta | ui | 12 / 1.4 | 400 | `text-xs text-muted-foreground` |
| Rationale (AI "why") | `--prose-font` | Marquee 13.5 / 1.55 · Paper 15 italic | 400 | `font-[var(--prose-font)]` + Paper italic |
| Episode codes, IDs | `--mono-font` | 12 | 400 | `font-mono text-xs` |

Numbers that change (counts, sizes, dates in lists) always use `tabular-nums`.

### 2.4 Spacing, radii, elevation

- Grid: 4px base. Screen gutters `px-4 md:px-6` (unchanged). Section rhythm: `mt-8` between sections, `mb-3` under a section head, `gap-3` in card grids, `gap-4` in poster walls (`MEDIA_GRID`, unchanged).
- Radii: everything derives from `--radius` / `--radius-control` (Marquee 12px / pill, Paper 4px / 2px). Posters `rounded-xl` (Paper 2px), banners `rounded-lg` (Paper 0), dialogs `rounded-xl` (phone sheet 20px top corners, Paper 6px).
- Elevation ladder: page → `.surface-card` → `.feature` (Spotlight only) → `.raised` (popover, toast) → dialog (`--panel-shadow`). Never nest two cards.

### 2.5 Same DOM, two personalities

Theme-divergent rules use `:is([data-theme="paper"], [data-base="paper"])` so installed themes built on Paper inherit them (the pattern [global.css](../packages/web/src/styles/global.css) already uses for the status bar strip). Put them in `@layer components`.

| Component | Marquee | Paper |
| --- | --- | --- |
| Sidebar active row | amber fill (`--nav-active`), count badge inverts to `bg-background` | transparent fill + `inset 2px 0 0 var(--primary)` rule; count badge keeps `bg-primary` (do **not** invert: it would vanish) |
| Hint strip | `bg-surface` rounded box | transparent, 1px top/bottom rules, radius 0 |
| Context banner | tinted rounded box + left rule | tint 5%, bottom rule only, left rule, radius 0 |
| Finding / suggestion cards | `.surface-card` | rule-separated rows (`border-top: 1px var(--border)`, no fill, no shadow) |
| Spotlight | wide card, backdrop art washed by a `--card` gradient, poster overlaps | ruled lead (`.feature`), art framed in the right third, rationale as italic pull quote with `--user-quote-open/close` in `--primary` |
| Rationale | prose 13.5px | prose 15px italic |
| Poster follow glyph | `text-primary` on `bg-black/60` | `color-mix(in srgb, var(--primary) 40%, white)` on `bg-black/60` (vermilion on near-black fails contrast) |
| Section heads | plain | optional `ruled` variant: 2px `--fg` top rule (used for For you) |

### 2.6 Contrast (measured, WCAG 2.x)

| Pair | Marquee | Paper |
| --- | --- | --- |
| `--fg` on `--bg` | 16.13 | 15.26 |
| `--muted-fg` on `--bg` / on `--card` | 7.34 / 6.93 | 5.19 / 5.75 |
| `--primary` text on `--bg` | 11.04 | 5.87 |
| `--primary-fg` on `--primary` (buttons, `New`) | 10.35 | 6.51 |
| `--warning` on `--bg` | 9.68 | 6.77 |
| `--info` on `--bg` | 10.19 | 6.64 |
| `--success` on `--bg` | 10.97 | 7.07 |
| `--destructive-fg` on `--destructive` | 6.18 | 5.63 |
| `--input` border on `--bg` (non-text, ≥ 3:1) | 3.76 | 3.19 |
| White on `bg-black/60` over posters | ≥ 11 | ≥ 11 |

All text pairs pass AA; the tone tints at 7–14% never carry text colour on their own (text sits in `--fg`, `--muted-fg` or the full tone).

### 2.7 Icons (lucide, already bundled)

`MessageSquare` Chat · `Inbox` · `Library` · `Rss` Following/follow · `Compass` **Discover** (replaces `TrendingUp`) · `Download` · `Activity` · `MonitorPlay` Browser · `Settings` · `Hourglass` expiring/unplayed · `Link2` unlinked · `Layers` seasons/collections · `HardDrive` space · `RotateCcw` Restore · `BookmarkCheck` Keep · `MessageCircleQuestion` Ask · `BellOff` mute · `Undo2` Undo · `Sparkles` For you · `Popcorn` film night · `SlidersHorizontal` phone filters · `Wrench` Maintenance.

---

## 3. Shell

### 3.1 Grouped Sidebar ([Sidebar.tsx](../packages/web/src/app/Sidebar.tsx), [nav.ts](../packages/web/src/app/nav.ts))

```text
┌ 64px  Reelix.                              [‹] ┐
│ WORKSPACE                                      │  group label: 11px/600 uppercase, muted-fg/80, px-3 pb-1.5
│   ▢ Chat                                       │  rows: h-9 (36px), px-3, gap-3, rounded-lg, text-sm/500
│   ▢ Inbox                                 (2)  │
│ MEDIA                                          │  mt-3 between groups
│   ▢ Library        ← /library/*                │
│   ▢ Following                                  │
│   ▢ Discover       ← /discover, /trends, /search
│ SYSTEM                                         │
│   ▢ Downloads                                  │
│   ▢ Sites (main plugin)                   (1)  │  main plugin screens directly after Downloads
│   ▢ Activity · Browser · Settings              │
│ PLUGINS                                        │  only when non-main plugin screens exist
│   ▢ Douban                                     │
├────────────────────────────────────────────────┤
│ CONVERSATIONS (ThreadList)                     │  flex-[1_1_7.5rem], min-h-0
├────────────────────────────────────────────────┤
│ (spend cap note) · Owner menu                  │
└────────────────────────────────────────────────┘
```

**Data model.** Replace the flat `NAV` with groups; keep `NAV` as a derived flat list so `currentHref()` and `Layout` titles keep working:

```ts
export type NavGroupKey = "workspace" | "media" | "system";
export type NavKey = "chat" | "inbox" | "library" | "following" | "discover" | "downloads" | "activity" | "browser" | "settings";
export const NAV_GROUPS: { key: NavGroupKey; items: NavItem[] }[] = [
	{ key: "workspace", items: [chat, inbox] },
	{ key: "media", items: [library, following, discover] },  // discover: { href: "/discover", icon: Compass }
	{ key: "system", items: [downloads, activity, browser, settings] }, // main plugin screens spliced after downloads
];
export const NAV = NAV_GROUPS.flatMap((g) => g.items);
```

`currentHref()`: `/discover`, `/trends`, `/search` → `/discover`; `/programme*` → `/library`; `/plugins/*` without a nav entry → `/settings` (unchanged).

**Group markup.** Each group is `<div role="group" aria-labelledby="nav-g-media">` with `<p id="nav-g-media" class="…">Media</p>`. The label is not focusable and not a link. When collapsed it becomes `sr-only` (the group keeps its accessible name) and a divider `mx-3 my-2 h-px bg-line` appears above every group but the first.

**Collapsed (`w-16`).** Rows `justify-center px-2`, `title={label}` tooltip (unchanged), count becomes the existing 8px dot (`absolute right-1.5 top-1.5`). Conversations hidden (unchanged).

**Short heights.** Today the `<nav>` is `shrink-0`, so five plugins push Conversations off-screen. New:

```tsx
<nav className="min-h-24 shrink overflow-y-auto overscroll-contain px-2 py-2 [scrollbar-width:thin]" aria-label={t("mainNav")}>…groups…</nav>
<div className="mt-1 flex min-h-0 flex-[1_1_7.5rem] flex-col overflow-hidden border-t border-border pt-3">…ThreadList…</div>
```

Both regions shrink proportionally; the active row is kept visible with `scrollIntoView({ block: "nearest" })` on route change. Try **Short** in any mock.

### 3.2 BottomNav and the More sheet ([BottomNav.tsx](../packages/web/src/app/BottomNav.tsx))

Bar (`h-16`, unchanged look): **Chat · Inbox (count) · Library · Discover · More**. `Downloads` moves into More.

More opens the existing `DropdownMenu` (`side="top" align="end" w-60`) — or, on `pointer: coarse`, the existing `Sheet` from the bottom (mock shows the sheet). Order (contract §3.2):

| # | Row | Right-hand readout |
| --- | --- | --- |
| 1 | Following | — |
| 2 | Downloads | `1 needs you` in `text-primary font-semibold` · `2 active` in muted, separated by ` · ` (either part omitted at 0) |
| 3 | Main plugin screens (e.g. Sites) | `CountBadge` |
| 4 | Activity, Browser, Settings | — |
| 5 | Separator + `Plugins` label + other plugin screens | `CountBadge` |
| 6 | Separator + Sign out | — |

**More dot priority** (from `/api/status` `downloads: { active, attention }` + plugin `screen.badge`; no new polling):

| Condition | Dot | Classes |
| --- | --- | --- |
| any plugin `badge > 0` **or** `downloads.attention > 0` | solid attention dot | `absolute right-[30%] top-1.5 size-2 rounded-full bg-primary ring-2 ring-background` |
| else `downloads.active > 0` | hollow active ring, slow breathe | `size-2 rounded-full border-[1.5px] border-info ring-2 ring-background motion-safe:animate-[reelix-breathe_2.4s_ease-in-out_infinite]` |
| else | none | — |

`aria-label` on the More trigger is composed, never just "More" when something is pending: `More. Sites: 1 needs attention. Downloads: 1 needs attention, 2 active.` (keys `nav:moreLabel.*`). The visual dot is `aria-hidden`.

Active state: More takes `text-primary` + `aria-current="page"` when the current page lives in it (Following, Downloads, plugins, Activity, Browser, Settings).

---

## 4. Shared primitives

New files live in `packages/web/src/components/` as noted. Each is small, theme-agnostic and reads tokens only.

### 4.1 ViewSwitch — Level 1 (reuse `ui/tabs.tsx`)

`<Tabs value={view}>` + `TabsList` + two `TabsTrigger`s. Height 40, `bg-muted p-1`, selected `bg-background shadow`. URL-synced (`?view=shelf|collections`). Used for Library `Shelf | Collections`, Following `Active · Paused · Finished · All`, Collection `All · In library · Released missing · Not out yet`, Maintenance tabs.

### 4.2 FilterPills — Level 2 (`components/common/FilterPills.tsx`)

```tsx
<div role="radiogroup" aria-label={t("wall.typeLabel")} className="flex gap-1.5 overflow-x-auto [scrollbar-width:none]">
	<button role="radio" aria-checked={on} tabIndex={on ? 0 : -1}
		className={cn("inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border px-3 text-[13px] transition-colors",
			on ? "border-primary/60 bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground")}>
		{label}<span className="text-xs tabular-nums text-muted-foreground">{count}</span>
	</button>
</div>
```

Roving tabindex; ←/→ move and select. Same recipe as the Inbox kind filter, so the app keeps one pill language.

### 4.3 Poster badge slot (`MediaCard.tsx`)

Replace the free-floating `Rss` icon with one capsule:

```tsx
{(followed || isNew) && (
	<span className="poster-slot absolute left-2 top-2 inline-flex h-[22px] items-center overflow-hidden rounded-md bg-black/60 text-[10px] font-bold uppercase tracking-[0.06em] text-white backdrop-blur-sm">
		{followed && <span className="grid size-[22px] place-items-center text-primary"><Rss className="size-[13px]" /><span className="sr-only">{tr("wall.followed")}</span></span>}
		{isNew && <span className="flex h-full items-center bg-primary px-[7px] text-primary-foreground [:is(span)+&]:border-l [:is(span)+&]:border-black/25">{tr("wall.newBadge")}<span className="sr-only">{tr("wall.newBadgeSr")}</span></span>}
	</span>
)}
```

- `isNew = last_filed_at && now - last_filed_at < 7 days` (never `updated_at`, `register`, `restore`).
- Kind tag (`right-2 top-2`) unchanged, but hidden when the Shelf pill is `show` or `anime` (`hideKind` prop).
- Shows with `recent_episodes` replace the file count in the footer with `+3 episodes` in `font-semibold text-white` (`wall.newEpisodes`, plural).
- Accessible name of the card link: `"{name}, {year}, followed, new"`.

### 4.4 FoldSection (`components/common/FoldSection.tsx`)

A native `<details>` (inherits the app's chevron from `summary::before`). Summary: icon · `display text-lg` title · muted meta · optional right slot. Open state persisted per id in `localStorage` (`reelix.fold.<id>`; try/catch). Boxed variant: `.surface-card rounded-lg` (Paper: rules only). Body padding `pl-9 pr-3 pb-3.5` (phone `pl-3`). On phones the summary wraps and the right slot moves to its own line (`flex-wrap`, right slot `basis-full pl-6`).

### 4.5 QuietLine + DismissedPopover (`components/media/QuietLine.tsx`)

`<p className="inline-flex h-8 items-center gap-1.5 text-[13px] text-muted-foreground">✓ {lead} · {n} dismissed · <button className="font-medium text-primary underline-offset-4 hover:underline">Undo</button></p>`

`Undo` opens a `.raised` popover (`role="dialog"`, label "Dismissed suggestions") listing `dismissedByKind[k]` (and covering scope rows: "Whole director", "Whole collection", "Whole show") each with an outline `xs` **Undo** calling `collection.restore`. When used as the dismissed-only state of a section it **carries that section's anchor id** (`#complete`) and `tabIndex={-1}` so `useScreenAnchor` can focus it.

### 4.6 CleanupHint — the Library's only intelligence surface (`components/media/CleanupHint.tsx`)

```text
[⌛] 6 films unplayed for 2+ years could free about 142 GB.     [Review] [💬 Review in chat] [×]
```

- Render iff `byKind.culls.some(f => !seenIds.has(f.key))`.
- Recipe: `mb-4 flex min-h-11 items-center gap-3 rounded-lg border border-line bg-surface py-1.5 pl-3.5 pr-1.5 text-[13px] text-muted-foreground`; icon `text-warning`; numbers `font-semibold text-foreground`.
- Copy chooses the honest number: `cull_data_bytes` → "could free about {size}"; all unknown → "{n} films unplayed for 2+ years"; never sums entry-only bytes into "free now".
- **Review** (outline `sm`) → lazy `CleanupSheet`. **Review in chat** (ghost, hidden < 640px) → ID-only prompt (§9). **×** (`aria-label="Hide for now"`) → adds all current cull keys to `reelix.cleanup.seenIds`, collapses (§6) and toasts "Hidden until a new suggestion turns up. All suggestions stay in Settings → Library → Maintenance."

### 4.7 ContextBanner + TitleContextBanners (`components/media/TitleContextBanners.tsx`)

```tsx
<div role="region" aria-label={t("title.banners.label")} className="mb-5 grid gap-2 empty:hidden">{banners}</div>
```

Returns `null` (not an empty wrapper) when nothing applies, so the slot is literally zero height.

Banner anatomy: `grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg p-3.5` + tone recipe (§2.2). Row 1: icon · **title** (`text-sm font-semibold`) · description (`text-[13px] text-muted-foreground`) · optional header action pushed right. Row 2 (col 2): actions (`xs` buttons) or a file list (`border-t border-line`, rows `min-h-10`).

| Banner | Tone · icon | Title / description | Actions |
| --- | --- | --- | --- |
| Expiring trash (`trash_path != null`) | warning · `Hourglass` | "{n} removed file(s) leave the trash in {d} days" / "Deleted for good on {date} unless you restore them." | header **Restore all** (outline xs, only when n > 1); per file **Restore** (ghost xs) |
| Unlinked hard link (`source` still in downloads) | info · `Link2` | "{n} removed file(s) can be restored" / "Taken out of the library, but the download still holds it — no expiry." | per file **Restore**; **Restore all** when n > 1 |
| Missing seasons (`season_gap`, shows) | primary · `Layers` | "Seasons 3 and 4 aren't in your library" or "Season 1 is missing episodes 4 and 7" / whole vs partial + follow state | **Find S3**, **Find S4** (outline, `/discover?title=…&season=…`), **Follow** only if `facts.followable` and not followed, **Not interested** (ghost) |
| Unplayed space (`cull`, films) | muted-fg · `HardDrive` | "Unplayed for 2+ years" / "Last played {date}. Removing the data frees about {data} now; removing only the library entry frees it after the {n}-day trash." — or "Size unknown" | **Keep** (ghost, `BookmarkCheck`), **Remove…** (outline: runs `collection.cull_check` live → `RemoveDialog`), **Ask AI** (ghost, ID-only) |

Order is fixed: trash/unlinked → season → space (deadline first). File rows show version label + size + removed date — **never a disk path**.

### 4.8 FindingCard + FindingActions (`components/media/FindingCard.tsx`)

```text
┌ [owned][owned]╭ missing ╮  Before Midnight  2013
│   (fanned)    ╰ dashed  ╯  Completes the Before Collection · you own 2 of 3
│                            The last chapter of a trilogy you already keep…   (prose, clamp 3)
│                            [🔍 Find releases] [💬 Ask] [Not interested ▾]
└
```

- Mini stack `w-[118px] h-[100px]`: owned posters 44px wide rotated −4° / +2°, missing poster 62px, `outline-[1.5px] outline-dashed outline-input outline-offset-2`, art `opacity-40 grayscale-[.7]` with a centred `+`.
- Fact line from `facts` (never model text); rationale from the model, clamped to 3 lines, `title` attribute holds the full text.
- **Not interested ▾** is a `DropdownMenu`: "Not this film" (`scope:false`) · "Not this collection" / "Not this director" (`scope:true`). Toast with **Undo**.
- Reused by Following (season variant: no stack, thumb 40px, one line per season) and Collection Detail (inline under poster).

### 4.9 RestoreList + outcomes (`components/media/RestoreList.tsx`)

Rows: `grid grid-cols-[1fr_auto_auto] items-center gap-3 min-h-12 border-b border-line`. Columns: name + version + size · expiry (`tabular-nums text-xs`, `text-warning font-semibold` when ≤ 1 day) · action slot. Bulk **Restore all {n}** calls `library.restore({ ids })` in chunks of ≤ 50 and writes each `RestoreOutcome` into its row:

| `status` | Row slot | Tone |
| --- | --- | --- |
| `restored` | ✓ Restored | success |
| `already_restored` | ⓘ Already restored | warning |
| `unavailable` | ⚠ Unavailable — trash file is gone | destructive-fg |
| `conflict` | ⚠ Conflict — already back in the library | destructive-fg |
| `failed` | ⚠ Couldn't restore: {error} | destructive-fg |

After a bulk run a `role="status"` `.well` summary appears: "**12 restored** · 1 already restored · 2 unavailable" + one line naming the failures. The bulk button disables. A notice is never marked resolved client-side; the server reconciles it (contract §5.3).

### 4.10 CleanupSheet (`components/media/CleanupSheet.tsx`, `React.lazy`)

`Dialog` (`max-w-[760px]`); below 768px the same content renders in `Sheet side="bottom"` with a grab handle and `max-h-[90dvh]`.

- Header: `display text-[22px]` "Unplayed films" + one-line provenance ("Not played on Jellyfin in 2+ years. Reelix last looked {date}. Nothing is removed without your confirmation.").
- Estimate strip: three cells separated by 1px `--line` gaps — **≈ data now** ("shared downloads counted once") · **entry-only** ("freed after the {n}-day trash retention") · **unknown count**. Stacks on phones.
- Rows (`grid-cols-[44px_1fr_auto]`): thumb · name + year · "Never played · filed Mar 2022" · size + note · **Keep** (ghost) / **Remove…** (outline). Keep collapses the row (§6) and toasts with Undo. On phones actions wrap under the text, right-aligned.
- Footer: **Ask in chat** (ghost, ID-only) · hint "Keep removes a film from suggestions for good · undo in Settings → Library → Maintenance." · **Done**.
- Loading: 3 skeleton rows; error: `ErrorState` inside the body; empty (all kept/removed while open): "Nothing left to review." + Done.

### 4.11 MaintenanceDialog (`components/settings/MaintenanceDialog.tsx`)

`Dialog max-w-[780px]` (phone: bottom `Sheet`). Header: "Library maintenance" + "Last look {date} · next possible {date}".

1. **Check shelf & space now** (outline `sm`, reuses `endpoints.lookAtCollection()`): enabled only when `meta.due`; otherwise `aria-disabled="true"` + `aria-describedby` text "Looks run at most once every 7 days — available {date}." Busy: spinner + "Looking…" and the tabs stay usable.
2. Notices (tone rows, `text-[13px]`): media server missing (info: "Unplayed checks are paused until a media server is connected."), spending cap (warning: "…the AI part of the next look waits until {date}. Gaps and space are still checked."), uncounted failures (info: "{n} titles couldn't be checked last time ({reason}). They aren't counted anywhere.").
3. Tabs: **Cleanup suggestions {n}** (CleanupSheet rows) · **Kept / Dismissed {n}** (grouped: Kept · Not interested in Discover · Missing seasons · Collections muted — each row Undo / Unmute) · **Removed files {n}** (RestoreList with a kind badge per row: `Trash · 3 days` warning / `Unlinked · no expiry` info / `Trash · 24 days` outline, plus "Restore the {n} that expire this week").
4. Footer: "Nothing here runs by itself. Chat can do all of it too." · Close.

### 4.12 FreeSpace / StorageReadout

- `FreeSpace` (inline): "{size} free on downloads" (`free_scope` names the place: downloads / downloader); when `free_bytes < 50 × 1024³` → `text-warning font-medium` with a 6px warning dot. Omitted when `free_scope === "unknown"`.
- `StorageReadout` (Settings Overview card, §5.8).

### 4.13 Toasts

Use the existing `toast()`; actions via `ToastAction` with `Undo2` icon. Every destructive or dismissive action toasts with **Undo** (Keep, Not interested, mute, Hide for now has no Undo but names the recovery place). Final-file removal toasts "Removed {title}" + **Restore** (`library.restore`) because the poster may leave the wall immediately (contract §4.3.3).

---

## 5. Screens

### 5.1 Library `/library` ([LibraryScreen.tsx](../packages/web/src/screens/LibraryScreen.tsx)) — mock: [library.html](mocks/ui-rearchitecture/library.html)

```text
Library                                                     [Adopt] [Find]
248 titles · 3 untracked folders
[ Shelf | Collections ] │ (All 248)(Films 171)(Shows 52)(Anime 25)      [Recently added ▾] [🔍 Filter by name or alias]
─────────────────────────────────────────────────────────────────────────────────────────────
[⌛ 6 films unplayed …                                    Review · Review in chat · ×]   ← only if unseen culls
▢ ▢ ▢ ▢ ▢ ▢  poster wall (MEDIA_GRID)
[📁 3 folders in your media folders aren't in the library          Show   Register]
```

- `ProgrammeLine` is deleted; `Find` links to `/discover`.
- Toolbar: one `flex flex-wrap items-center gap-x-2.5 gap-y-2` row: ViewSwitch · `h-6 w-px bg-line` · FilterPills (Shelf only) · `ml-auto` sort `<Select>` (`Recently added` default, `Name`, `Year`) · search (`w-60`, `w-50` < 1100px). Collections view: ViewSwitch · `ml-auto` "Filter collections".
- URL state: `view`, `type`, `sort`, `q` via `useSearchParams` (replace, not push, while typing). Legacy `?tab=` normalized per contract §3.3.
- **< 640px:** sort and secondary actions move into a `SlidersHorizontal` icon button opening a bottom `Sheet` ("Sort & more": radio list + Adopt + Register); search collapses to an icon that reveals a full-width field under the toolbar; pills take their own scrollable row (`order-last w-full -mx-4 px-4`). Header actions become icon-only (existing `sr-only lg:not-sr-only` pattern).
- Counts on pills come from the unfiltered list; hidden while loading.
- States: loading = 12 skeleton posters (unchanged); error = `ErrorState`; empty library = `Empty` "Your shelf is empty" + "What Reelix downloads and files lands here, newest first. Already have a media folder? Register it and it shows up without a "New" badge." + **Discover something** / **Register folders**; no match = "No titles match" + hint about original titles and aliases.
- Collections view → §5.5.

### 5.2 Discover `/discover` ([SearchScreen.tsx](../packages/web/src/screens/SearchScreen.tsx)) — mock: [discover.html](mocks/ui-rearchitecture/discover.html)

```text
Discover                                                       [🍿 Plan film night]
Search anything, picks for you, and what's popular
[All ▾] [🔍 A title, a person, or a release name                 ] [Search]
(migration hint — transient)
✦ For you   made 2 days ago · from Jellyfin history (…)                         [↻ Refresh]
┌──────────── Spotlight #1 (.feature, 8/12 cols × 3 rows) ─────────┐ ┌ #2 ┐
│ [poster]  SPOTLIGHT                                               │ ├ #3 ┤
│           The Brutalist                                           │ ├ #4 ┤
│           2024 · Film · 3 h 35 min · ★ 7.4                        │ └────┘
│           rationale (prose)                                       │
│           [Find releases] [Ask] Not for me                        │
└───────────────────────────────────────────────────────────────────┘
[#5] [#6] [#7] [#8]
Complete your shelf  3 missing from collections and directors you keep        2 dismissed · Undo
[FindingCard] [FindingCard]
Trending                                              [All|Films|Shows] [Today|This week]
▢ ▢ ▢ ▢ ▢ ▢
```

- Title `Discover` (nav key `discover`; `trends.*` copy keys may stay internally). Screen component may keep the file name; route `/discover`; `/trends`, `/search` redirect with query + hash.
- **Search toolbar:** `max-w-[760px] flex gap-2`: kind `Select` (`w-32`) · search input (grow) · **Search** (`secondary`; hidden < 640px, Enter submits). **Plan film night** is the header's primary action. A search (`?q=` or `?title=`) replaces the whole body with results / the title's releases and a "Back to Discover" ghost button; it always wins over `#complete`.
- **For you layout:** `grid grid-cols-12 gap-3`. Spotlight `col-span-8 row-span-3 min-h-[340px]`; rail cards `col-span-4` (thumb 56px, reason clamp 2); row cards `col-span-3` (thumb 72px, clamp 3). ≤ 1099px: Spotlight full width, the rest `col-span-6`. < 768px: single column; Spotlight stacks (backdrop band 170px, poster 96px overlapping −90px; Paper hides the overlapping poster and shows the framed art).
- **Spotlight content:** eyebrow "Spotlight" (`text-[11px] font-bold uppercase tracking-[0.12em] text-primary`, `Star` icon) · title · meta line · rationale (`--prose-font`, `--prose-size`; Paper italic 19px with quote marks) · **Find releases** (primary) · **Ask** (outline) · **Not for me** (ghost muted, toast + Undo). The spotlit item is the first **live-eligible** suggestion: filtered client-side against the current `["library"]` ids and watch history before render, so a refreshing stale list never spotlights an owned title. If none is eligible, there is no Spotlight and the grid starts at #1.
- **Marquee Spotlight art:** wide art `absolute inset-y-0 right-0 left-[36%] opacity-75` under `linear-gradient(90deg, var(--card) 0%, color-mix(in srgb,var(--card) 88%,transparent) 30%, color-mix(in srgb,var(--card) 35%,transparent) 70%, transparent)` + a bottom fade. Source: the TMDB backdrop (`w1280`) when present, poster otherwise.
- **Complete your shelf** (`id="complete"`, `scroll-mt-[var(--screen-header)]`): heading `text-[17px]`, muted count, QuietLine on the right when dismissed items exist. Grid `repeat(auto-fill, minmax(min(100%,26rem),1fr))`. States: **open** → cards; **dismissed only** → the section is a single QuietLine "✓ Complete your shelf: nothing missing · 2 dismissed · Undo" that owns `id="complete"`; **none** → nothing.
- **Migration hint** (from `?tab=curator|collection` redirect → `#complete&from=curator`): shown once, only if Discover has zero open gaps while Following / Collections / Cleanup do. Primary-tone banner (`Info` icon) titled "The Curator tab is gone — its suggestions now live where you'd use them", one link per destination with live counts ("2 shows with missing seasons → Following", "3 released gaps in your collections → each collection", "6 cleanup suggestions → Settings → Library → Maintenance"), × to dismiss. Drop `from` from the URL with `replace` after showing so Back/refresh never shows it again.
- **Anchor behaviour:** `useScreenAnchor("complete", { ready: !findings.isLoading })` scrolls the `Screen` scroller (offset by `--screen-header`), focuses the heading (`tabIndex={-1}`), skips on history restoration.
- **Trending:** unchanged wall + filters.
- Quiet/empty For you: `Empty` in a `surface-card`: "No picks yet" + "Picks appear once Reelix has read some watch history from your media server. They never include what you own or have watched." + **Make picks now**; no model → existing `noModel` message linking to Settings → Models.

### 5.3 Following `/following` ([FollowingScreen.tsx](../packages/web/src/screens/FollowingScreen.tsx)) — mock: [following.html](mocks/ui-rearchitecture/following.html)

```text
Following                                               [↻ Check now] [+ Follow a show]
7 shows · 5 active
[Active 5 | Paused 1 | Finished 1 | All 7]  [🔍 Find a followed show]
╭ ▾ 📅 Upcoming   next 7 days · 9 episodes                        Sat 26 Dec – Fri 1 Jan ╮
│ Today     ▫ Frieren   S2 · E11  The Land Where Souls Rest                  [Grabbed]  │
│ Sat 26 Dec▫ Severance S3 · E02  Hello, Ms. Cobel                           [Wanted]   │
│ Sun 27 Dec▫ The Bear  S5 · E01  Doors                                      [Wanted]   │
│ …5 rows…  [▾ Show 4 more]  Dates in the server's time zone (Europe/Berlin)            │
╰───────────────────────────────────────────────────────────────────────────────────────╯
╭ ▸ ≋ Missing seasons   3 shows · 3 whole seasons, 2 episodes            1 dismissed · Undo ╮
╰───────────────────────────────────────────────────────────────────────────────────────╯
follow rows (unchanged FollowItem)
```

- **Tabs:** `active` / `paused` / `finished` / `all` with counts. `followState()` gains `paused` (`active === 0`) distinct from `finished`; paused rows show a warning `Paused` badge and **Resume**.
- **Upcoming** (`FoldSection id="upcoming"`, open by default, omitted when empty): rows from `follow_list` calendar semantics (contract §5.4). Day groups `grid-cols-[92px_1fr]`: day label (`Today` in `text-primary`) over the date. Row `min-h-10`: thumb 22px · show (`font-semibold`) · `font-mono text-xs` code · episode title (muted, truncates; hidden < 768px) · state badge (`Grabbed` info / `Wanted` outline). Cap: the first 5 rows across days; a day fully beyond the cap is hidden; **Show {n} more** toggles `aria-expanded`. Footnote names the server time zone.
- **Missing seasons** (`FoldSection id="missing"`, closed by default; independent of the follows query, so it renders above the empty state too): one row per show (`grid-cols-[40px_1fr_auto]`): thumb · name + year (+ `Following` badge) · one line per season — "Season 3 · whole season · 13 episodes · **Find S3 →**" or "Season 1 · episodes 4 and 7 missing · **Find S1 →**" · actions: **Follow** (outline, only if `facts.followable` && not followed; otherwise a muted reason "Ended · nothing new to follow"), Ask (icon), Not interested (icon ×, show-level scope, toast + Undo). Dismissed-only → QuietLine "✓ Missing seasons: none open · 1 dismissed · Undo".
- Phone: day groups stack (label inline above rows), summary wraps (§4.4), row actions drop under the text.
- Empty follows: `Empty` "Not following any shows" + "Follow a show and Reelix grabs each new episode as it airs, the way you asked." + **Follow a show**.

### 5.4 Title Detail `/library/:titleId` ([TitleScreen.tsx](../packages/web/src/screens/TitleScreen.tsx)) — mock: [detail.html](mocks/ui-rearchitecture/detail.html)

`<TitleContextBanners title={t} />` is the first child of the `Screen` body, above the existing hero. Data: `["removed", { title_id }]` (trash vs unlinked by `kind`), `useCuratorFindings().byKind.seasonGaps` / `.culls` filtered by `title_id`. No other layout change. Scenarios in the mock: *Film* (trash + space), *Show* (unlinked + season gap), *Nothing to say* (slot absent).

Per-file restore updates the row in place (outcome text) and toasts; when every row is restored the banner animates out (§6). `Remove…` from the space banner runs `collection.cull_check({ key })` first: refusal → toast with the reason (e.g. "Played since the last look — no longer suggested."); success → existing `RemoveDialog` with `cull` set.

### 5.5 Collection Detail & CollectionsTab ([CollectionDetailScreen.tsx](../packages/web/src/screens/CollectionDetailScreen.tsx), [CollectionsTab.tsx](../packages/web/src/components/media/CollectionsTab.tsx)) — mocks: [detail.html?screen=collection](mocks/ui-rearchitecture/detail.html), [library.html?view=collections](mocks/ui-rearchitecture/library.html)

**Subtitle = progress line** (replaces `collections.progressDetail`):

```text
7 of 10 in library · ● 2 released missing · 1 not out yet          (normal)
7 of 10 in library · 2 missing · 1 not out yet · [🔕 Gap reminders muted · Undo]   (muted)
```

- `● 2 released missing` is a `<button>` (`font-semibold text-foreground underline decoration-primary/50 underline-offset-4`, 7px primary dot) that selects the **Released missing** filter tab and scrolls the grid into view (`aria-controls` the grid). It counts **open `user_collection_gap` rows for this collection**, not `missing_count`.
- **One `Fill missing`** (primary): label + count chip (`bg-primary-foreground text-primary`) = the explicit target set (released missing, not unreleased). `title`/tooltip "Asks chat to find the {n} released missing titles". Disabled with tooltip when n = 0. The duplicate curator-driven button never exists.
- Overflow `⋯` menu: Ask about this collection · Change cover · Lock · separator · **Mute gap reminders here** (`collection.dismiss({ key, scope: true, collection_id })`) / **Unmute gap reminders** · separator · Delete collection… (destructive).
- **Muted chip:** dashed `chip` (`h-[26px] rounded-control border border-dashed border-border text-xs text-muted-foreground`, `BellOff`) with inline **Undo** (`collection.restore` on the scope key). While muted, missing posters lose the per-title dismiss and rationale.
- Filter tabs: `All · In library · Released missing · Not out yet`. Missing posters are `dimmed` + dashed outline; under each, a one-line rationale (`text-[11px] text-muted-foreground`, clamp 2) + Find (icon) + Not interested (icon ×, `scope:false`).
- A tri-segment progress bar (`h-1.5 max-w-[420px]`): owned `bg-success` · released missing `bg-primary/85` · unreleased hatched `muted-fg/50`; `role="img"` with an `aria-label` stating all three numbers.
- **CollectionsTab card** meta line (under name + `owned/total` badge): `● {n} released missing` (`text-foreground`, 6px primary dot) only when open `user_collection_gap` rows exist; `{n} not out yet` muted; `🔕 Gap reminders muted` muted; otherwise "Complete" / "{owned} of {total} in library". The card badge turns `success` when complete.

### 5.6 Inbox ([InboxScreen.tsx](../packages/web/src/screens/InboxScreen.tsx)) — mock: [inbox-settings.html?screen=inbox](mocks/ui-rearchitecture/inbox-settings.html)

**`trashExpiring` item** (group *Needs you*, icon `Hourglass`):

- Eyebrow: "Nightly · {time} · updates itself as files are restored".
- Title (`display text-3xl`, `text-balance`): "{n} removed files leave the trash within 7 days".
- Lead (prose): "Restore any you still want; the others are deleted for good when their time is up. {total} in total."
- `RestoreList` of the first **15** by expiry (metadata fetched live by id when the item opens; never baked strings), then "Showing the 15 that expire first · **+{n} more in chat**" (link-button, ID-only prompt).
- Actions: **Restore all {shown}** (primary) · **Review in chat** (ghost) · **Done** (ghost muted). Result box per §4.9.

**Nightly summary with `payload.cleanup`** (only when present): the model's prose stays as Markdown; below it a structured card (`surface-card p-4`, `HardDrive` in `text-warning`): "Space is low: {free} free on downloads" + numbers row (`{count} films unplayed for 2+ years · ≈ {data_bytes} if the data is removed · {entry_bytes} later (entry-only, after the trash) · {unknown_count} size unknown`) + **Review cleanup** (primary sm → `CleanupSheet`) · **Review in chat** · muted "Nothing is removed without you." Never needs `job_run_id`.

**Historical `payload.programme` rows** render summary + Markdown body only; the "Open programme" button is removed.

### 5.7 Downloads ([DownloadsScreen.tsx](../packages/web/src/screens/DownloadsScreen.tsx))

Subtitle: `{t("downloads.subtitle")} · <FreeSpace />` → "Active transfers · 1.8 TB free on downloads"; below 50 GiB the fragment turns warning with a dot. Query `["storage", "free"]`, `staleTime: 60_000`, no trash walk. On phones the fragment wraps to its own line (drop the separator with `max-sm:hidden` on the dot).

### 5.8 Settings — Overview & Library ([settings.md](settings.md))

- **Overview → Storage card** (query enabled only while `activeGroup === "overview"`): `HardDrive` "Storage", "Measured when you open Overview · as of {time}", free-space line + `meter` (`h-1.5 rounded-full bg-muted`, used `bg-foreground/65`, trash slice `bg-warning`), then — only when non-zero — three `bg-well` tiles: **Restorable trash** "{count} · {bytes}" / "{n} leave within 7 days"; **Unlinked, restorable** "{n}" / "no expiry"; **Cleanup suggestions** "{n}" / "≈ {data} with data"; and **Library maintenance →** (outline sm) jumping to the Library group with the dialog open.
- **Library group**: existing rows + a **Maintenance** row: "Cleanup suggestions, kept & dismissed items, removed files · last look {date}" + **Open** (primary sm, `Wrench`) → `MaintenanceDialog` (§4.11). `schedule.programme_day/at` rows are gone.

---

## 6. Motion

All motion is 150–250ms, `ease-out` in / `ease-in` out, and disabled by the existing `prefers-reduced-motion` block in [global.css](../packages/web/src/styles/global.css).

| Event | Motion |
| --- | --- |
| Hint strip / banner / finding dismissed | `opacity 1→0`, `translateY(0→-4px)` 200ms, then height collapse 250ms (`grid-template-rows: 1fr→0fr`), then unmount |
| Kept / restored row | same collapse; restored rows first swap the action for the outcome text, then collapse only if the list empties |
| Dialog | fade + `scale(.98→1)` 200ms; phone sheet slides from `translateY(100%)` |
| Fold | chevron rotates 150ms (existing); body appears without height animation (native `<details>`) |
| Poster hover | `-translate-y-1` + ring (unchanged MediaCard) |
| Active-only More dot | 2.4s opacity breathe (`reelix-breathe`, add next to `reelix-blink`) |
| Toast | 8px rise + fade 250ms |
| Spotlight | none on load (it is content, not a notification) |

---

## 7. Accessibility

- **Landmarks & names:** Sidebar groups are `role="group"` + `aria-labelledby` on the label `<p>`; `TitleContextBanners` is a labelled `region`; each banner `section` is `aria-labelledby` its title; the migration hint is `role="status"`.
- **Focus:** every interactive element shows the theme ring (`:focus-visible` outline in `--ring`); dialogs trap focus, return it to the opener, close on Escape; popovers close on Escape and outside click; dismissing an element moves focus to the next actionable element in that section, else the section heading.
- **Keyboard:** FilterPills and all tab lists use roving tabindex with ←/→; `Show {n} more` toggles `aria-expanded` and `aria-controls`.
- **Colour independence:** tone is always paired with an icon and words ("leave the trash in 3 days", "no expiry", "Unavailable — …"); the poster `New` capsule has sr text "filed in the last 7 days"; dots are `aria-hidden` and their meaning is in the trigger's `aria-label`.
- **Live regions:** the toaster is polite; the bulk-restore result box is `role="status"`; restore outcomes are text, not icons.
- **Targets:** ≥ 40px on phones (`xs`/`sm` buttons grow to 40px under 768px); hit area of quiet links padded to 32px height.
- **Disabled vs unavailable:** the 7-day look uses `aria-disabled` + `aria-describedby` so screen readers hear *why*.
- **Contrast:** §2.6; never put `--primary` text on Paper's poster scrim.

---

## 8. Empty, loading and error states

| Surface | Loading | Error | Empty / quiet |
| --- | --- | --- | --- |
| Library shelf | 12 skeleton posters | `ErrorState` + Retry | "Your shelf is empty" + Discover / Register; filtered: "No titles match" |
| Cleanup hint | not rendered until `["collection"]` settles | not rendered | not rendered |
| Collections | `Loading` | `ErrorState` | "No collections yet" + Organize / New |
| For you | 8 skeleton cards (Spotlight shape + 7) | inline error with Retry | "No picks yet" + Make picks now / no-model link |
| Complete your shelf | not rendered (avoid layout jump) | not rendered | QuietLine if dismissed, else nothing |
| Trending | 12 skeleton posters | `ErrorState` | "Nothing trending" (unchanged) |
| Upcoming | not rendered | not rendered | omitted |
| Missing seasons | not rendered | not rendered | QuietLine if dismissed, else nothing |
| Follows list | `Loading` | `ErrorState` | "Not following any shows"; per tab "No paused shows" / "Nothing finished yet" |
| TitleContextBanners | not rendered | not rendered (never blocks the page) | `null` |
| Collection progress line | plain `owned of total` | plain | plain |
| CleanupSheet / Maintenance | 3 skeleton rows per tab | `ErrorState` in body | "Nothing left to review." / "Nothing kept or dismissed." / "No removed files." |
| Inbox trash item | skeleton rows while live metadata loads | row-level "Couldn't load details" + Restore still works by id | notice closes server-side |
| Downloads free space | omitted | omitted | omitted when `free_scope: "unknown"` |
| Settings storage | skeleton tiles | inline error + Retry | free space only (tiles hidden at zero) |

Rule: *intelligence surfaces never show spinners or errors* — they appear when ready or not at all. Primary content always shows all three states.

---

## 9. Chat handoff (ID-only)

Buttons call `askAbout(t(key, { ids }))` with a fixed localized intent and stable identifiers only. Names, release names, reasons and paths are read by the agent through typed tools (redacted, `markOutside`).

| Surface · button | Prompt (en) | Tool the agent will use |
| --- | --- | --- |
| Cleanup hint / CleanupSheet / Inbox card · Review in chat / Ask in chat | "Review cleanup suggestions (cull findings) with me." | `collection_findings`, `library_storage` |
| Space banner · Ask AI | "Review cleanup finding {key} with me." | `collection_findings`, `collection_cull_check` |
| Spotlight / suggestion · Ask | "Tell me about suggestion {tmdb_id}." | search/title tools |
| Finding · Ask | "Tell me about curator finding {key}." | `collection_findings` |
| Missing seasons · Ask | "Tell me about missing seasons finding {key}." | `collection_findings` |
| Missing seasons · Follow | "Follow show {title_id} from season {n}." | `reelix follow.add` |
| Collection · Fill missing | "Find the released missing titles in collection {collection_id}." | `collection_findings({ collection_id })` |
| Collection · Ask | "Tell me about collection {collection_id}." | collections ops |
| Inbox trash · +N more / Review in chat | "List removed files expiring within 7 days." / "Review removed files expiring within 7 days with me." | `library_removed({ only_expiring: true })`, `library_restore` |
| Following · Follow a show | "I'd like to follow a show." (unchanged) | — |

The composer opens with the text pre-filled and focused, not sent (unchanged `askAbout` behaviour): the owner can edit before sending.

---

## 10. Copy deck (en) and i18n keys

Add to `en`, then `zh` / `fr` / `ru` (contract §7.3). Plurals via i18next `_one` / `_other`.

| Key | en |
| --- | --- |
| `nav:groups.workspace` / `.media` / `.system` | Workspace / Media / System |
| `nav:items.discover` | Discover |
| `nav:moreLabel.base` / `.plugin` / `.attention` / `.active` | More / {{name}}: {{count}} needs attention / Downloads: {{count}} needs attention / {{count}} downloads active |
| `nav:moreDownloads.attention` / `.active` | {{count}} needs you / {{count}} active |
| `library:wall.views.shelf` / `.collections` | Shelf / Collections |
| `library:wall.typeLabel` | Media type |
| `library:wall.sorts.recent` / `.name` / `.year` | Recently added / Name / Year |
| `library:wall.newBadge` / `wall.newBadgeSr` | New / filed in the last 7 days |
| `library:wall.newEpisodes` | +{{count}} episode(s) |
| `library:wall.sortAndMore` | Sort & more |
| `library:cleanup.hint` | {{count}} films unplayed for 2+ years could free about {{size}}. |
| `library:cleanup.hintUnknown` | {{count}} films unplayed for 2+ years. |
| `library:cleanup.review` / `.reviewInChat` / `.hideForNow` / `.hidden` | Review / Review in chat / Hide for now / Hidden until a new suggestion turns up. All suggestions stay in Settings → Library → Maintenance. |
| `library:cleanup.title` / `.provenance` | Unplayed films / Not played on {{server}} in 2+ years. Reelix last looked {{date}}. Nothing is removed without your confirmation. |
| `library:cleanup.estData` / `.estEntry` / `.estUnknown` | freed now if you remove the data (shared downloads counted once) / entry-only: freed after the {{days}}-day trash retention / size unknown |
| `library:cleanup.keep` / `.kept` / `.remove` | Keep / Kept for good. Undo in Settings → Library → Maintenance. / Remove… |
| `library:title.banners.*` | (titles/descriptions in §4.7) |
| `library:collections.progressLine` | {{owned}} of {{total}} in library |
| `library:collections.releasedMissing` / `.notOutYet` | {{count}} released missing / {{count}} not out yet |
| `library:collections.muted` / `.mute` / `.unmute` | Gap reminders muted / Mute gap reminders here / Unmute gap reminders |
| `media:discover.spotlight` / `.notForMe` | Spotlight / Not for me |
| `media:discover.completeShelf.title` / `.count` / `.nothing` | Complete your shelf / {{count}} missing from collections and directors you keep / Complete your shelf: nothing missing |
| `media:discover.completeShelf.notThisFilm` / `.notThisCollection` / `.notThisDirector` | Not this film / Not this collection / Not this director |
| `media:discover.migration.title` / `.seasons` / `.collections` / `.cleanup` | The Curator tab is gone — its suggestions now live where you'd use them / {{count}} shows with missing seasons → Following / {{count}} released gaps in your collections → each collection / {{count}} cleanup suggestions → Settings → Library → Maintenance |
| `media:following.tabs.paused` / `.finished` | Paused / Finished |
| `media:following.upcoming.title` / `.meta` / `.more` / `.less` / `.tz` | Upcoming / next 7 days · {{count}} episodes / Show {{count}} more / Show fewer / Dates in the server's time zone ({{tz}}) |
| `media:following.missingSeasons.title` / `.whole` / `.partial` / `.find` / `.ended` | Missing seasons / whole season · {{count}} episodes / episodes {{list}} missing / Find S{{n}} → / Ended · nothing new to follow |
| `common:dismissed.line` / `.undo` | {{count}} dismissed / Undo |
| `inbox:trash.title` / `.lead` / `.showing` / `.restoreAll` | {{count}} removed files leave the trash within 7 days / Restore any you still want; the others are deleted for good when their time is up. {{size}} in total. / Showing the {{shown}} that expire first · +{{more}} more in chat / Restore all {{count}} |
| `inbox:restore.restored` / `.already` / `.unavailable` / `.conflict` / `.failed` / `.summary` | Restored / Already restored / Unavailable — trash file is gone / Conflict — already back in the library / Couldn't restore: {{error}} / {{restored}} restored · {{already}} already restored · {{failed}} unavailable |
| `inbox:cleanup.lowSpace` / `.reviewCleanup` / `.never` | Space is low: {{free}} free on downloads / Review cleanup / Nothing is removed without you. |
| `media:downloads.free` | {{size}} free on downloads |
| `settings:storage.*`, `settings:maintenance.*` | (strings in §4.11 and §5.8) |

Tone of voice: plain, specific, second person, no exclamation marks, numbers before nouns, dates as `Sat 26 Dec` (locale-formatted), sizes in binary units with one decimal under 100.

---

## 11. Implementation map

| File | Change |
| --- | --- |
| [nav.ts](../packages/web/src/app/nav.ts) | `NAV_GROUPS`, `discover` item (`Compass`), derived `NAV`, `currentHref` rules |
| [Sidebar.tsx](../packages/web/src/app/Sidebar.tsx) | grouped render, scrollable nav, collapsed dividers, Paper count fix |
| [BottomNav.tsx](../packages/web/src/app/BottomNav.tsx) | new slots, More order + readouts, dot priority, composed `aria-label` |
| [Layout.tsx](../packages/web/src/app/Layout.tsx) | no structural change (document title via `NAV`) |
| [Screen.tsx](../packages/web/src/components/common/Screen.tsx) | export the scroller ref for `useScreenAnchor` |
| [MediaCard.tsx](../packages/web/src/components/media/MediaCard.tsx) | badge slot, `isNew`, `hideKind`, `+N episodes` footer |
| [LibraryScreen.tsx](../packages/web/src/screens/LibraryScreen.tsx) | 2-level toolbar, URL state, sort, `CleanupHint`, phone filter sheet, drop `ProgrammeLine` / `CollectionTab` |
| [CollectionsTab.tsx](../packages/web/src/components/media/CollectionsTab.tsx) | released-gap / muted meta line |
| [SearchScreen.tsx](../packages/web/src/screens/SearchScreen.tsx) | Discover title, search toolbar, Spotlight grid, `CompleteShelf`, migration hint, anchor, URL sync |
| [FollowingScreen.tsx](../packages/web/src/screens/FollowingScreen.tsx) | four tabs, `Upcoming`, `MissingSeasons` |
| [TitleScreen.tsx](../packages/web/src/screens/TitleScreen.tsx) | mount `TitleContextBanners`; removal toast with Restore |
| [CollectionDetailScreen.tsx](../packages/web/src/screens/CollectionDetailScreen.tsx) | progress line, single Fill missing, mute menu + chip, filter tabs, tri-bar |
| [InboxScreen.tsx](../packages/web/src/screens/InboxScreen.tsx) | `trashExpiring` view, cleanup card, drop Open programme |
| [DownloadsScreen.tsx](../packages/web/src/screens/DownloadsScreen.tsx) | `FreeSpace` in subtitle |
| `SettingsScreen.tsx` | Overview `StorageReadout` (gated), Library Maintenance row |
| [global.css](../packages/web/src/styles/global.css) | `@layer components`: `.poster-slot`, `.hint-strip`, `.context-banner` + Paper variants (§2.5); `reelix-breathe` keyframes |
| new | `FilterPills`, `FoldSection`, `QuietLine`, `CleanupHint`, `CleanupSheet` (lazy), `TitleContextBanners`, `FindingCard`, `RestoreList`, `FreeSpace`, `StorageReadout`, `MaintenanceDialog`, `useScreenAnchor`, `useCuratorFindings` |

Build order (fits contract Phase 2 → 3): nav + shell → primitives (§4) → Library → Following → Discover → Title / Collection → Inbox / Downloads / Settings → i18n → visual QA.

---

## 12. Visual QA checklist

Run each in **Marquee** and **Paper**, at **1360 × 900** and **390 × 844**, populated and quiet:

- [ ] Sidebar shows WORKSPACE / MEDIA / SYSTEM (+ Plugins); collapsed shows hairlines, tooltips, dots; at 1280 × 620 the nav scrolls and Conversations keeps ≥ 120px.
- [ ] Paper active nav row keeps a visible count badge.
- [ ] BottomNav reads Chat · Inbox · Library · Discover · More; More dot is solid for attention, hollow for active-only, absent otherwise; screen reader hears the composed label.
- [ ] Library: Level 1 filled, Level 2 outline; no poster ever shows two top-left chips; `New` only on items filed ≤ 7 days ago; kind tag hidden under Shows/Anime pills; < 640px shows sliders + search icon and pills on their own row.
- [ ] Cleanup hint is absent when all cull keys are seen; × hides it until a new key appears; Keep moves the film to Maintenance → Kept.
- [ ] Discover: Spotlight never shows an owned/watched title; `#complete` scrolls below the sticky header and focuses the heading; dismissed-only shows one QuietLine; migration hint only with `from=curator` and zero Discover gaps; `?q=` wins over `#complete`.
- [ ] Following: four tabs; Upcoming ≤ 5 rows before expand; follows visible above the fold at 1360 × 900 with Missing seasons folded; Missing seasons renders with zero follows.
- [ ] Title Detail: zero gap when no banner applies; trash (warning, deadline) and unlinked (info, no expiry) are visually distinct; Restore all reports partial failures.
- [ ] Collection Detail: exactly one Fill missing; gap count jumps to the filter; mute shows the chip with Undo; CollectionsTab card shows "● n released missing" only for open gaps.
- [ ] Inbox trash notice ≤ 15 rows + "+N more"; low-space card has Review cleanup; historical programme has no Open button.
- [ ] Downloads subtitle shows free space; turns warning under 50 GiB.
- [ ] Settings Overview is the only screen that requests `library.storage`; Maintenance dialog shows last/next look, notices and three tabs.
- [ ] No horizontal overflow at 390; all focus rings visible; reduced motion removes all animation.
