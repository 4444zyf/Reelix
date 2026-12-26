# Reelix UI Rearchitecture: Invisible Intelligence, Decomposed Flows & Programme Removal

Date: 2026-12-26
Status: Revised after [Astra 6.3 review](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3A8d12770c-1ba6-4b38-a69d-176c179ef983%3Adelegate-task%3Aui-rearch-design-review-astra-1) (all 25 findings resolved: B1–B3, H1–H8, M1–M9, L1–L5) — ready for Opus UI redesign & implementation.

Related:
[collections.md](collections.md),
[collection-curator.md](collection-curator.md),
[weekly-programme.md](weekly-programme.md),
[trends.md](trends.md),
[title-page.md](title-page.md),
[web-app.md](web-app.md),
[ui-themes.md](ui-themes.md),
[api.md](api.md),
[settings.md](settings.md),
[plugins.md](plugins.md),
[2026-11-17-reelix-design.md](2026-11-17-reelix-design.md).

---

## 1. Motivation & Design Principles

A review of Reelix's current web UI identified three structural problems that create clutter and cognitive overhead:

1. **Overloaded Media Library tab bar** ([LibraryScreen.tsx](../packages/web/src/screens/LibraryScreen.tsx)): seven sibling tabs mix four unrelated concepts at the same level — media-type filters (`All`, `Films`, `Shows`, `Anime`), a duplicate of the sidebar's `/following` page (`Following`), living user/AI groupings (`Collections`), and background audit cards (`Curator`) — plus a weekly newspaper banner pinned above the poster wall.
2. **Split intent inside `Curator`** (former `CollectionTab.tsx`, now removed): one tab mixes two opposite user intents — *acquiring missing media* (`collection_gap`, `maker_gap`, `season_gap`, `user_collection_gap`) and *deleting unplayed media to reclaim space* (`cull`).
3. **Orphaned 5-in-1 `Programme` newspaper** (former `ProgrammeScreen.tsx`, now removed): `/programme` has no sidebar entry and bundles five unrelated concerns (arrivals, next week's episodes, one recommendation, expiring trash, and disk/tracker/inbox counters) into a static weekly issue that duplicates existing screens and hides trash recovery inside a magazine page.

### Guiding Principles (Agreed Decisions)

1. **Invisible Intelligence (无感智能)**: No standalone `Curator` tab, no standalone `Programme` page, no standalone `Storage / Trash` page, and no permanent cleanup/trash button cluttering the Library chrome. Background intelligence stays silent when there is nothing actionable and surfaces lightly only inside the context where it belongs — while keeping every consequential action discoverable, reversible, and recoverable via a quiet secondary maintenance path in **Settings → Library**.
2. **Intent-First Decomposition (按意图充分分拆)**: Every capability lives in the screen where the user already holds that intent — acquiring gaps in **Discover** / **Following** / **Collections**, tracking upcoming air dates in **Following**, viewing recent arrivals in **Library**, reclaiming space or restoring removed files on **Title Detail** / contextual Library hints / nightly **Inbox** nudges, and disk headroom in **Downloads** / **Settings**.
3. **Chat-First Parity & Enforceable Safety (全链路对话管理与硬性权限)**: Every decomposed capability is natively readable and manageable via typed Chat tools, backed by enforceable operation-level authorization (not just prompt instructions) and strict `markOutside` + `app.redact()` boundaries.
4. **Keep Collections inside Library**: `Collections` does **not** take a sidebar slot. Library uses a clean two-level structure: Level 1 switches `Shelf | Collections`; Level 2 media-type filters (`All | Films | Shows | Anime`) appear only under `Shelf`.
5. **Unify `Trends` & `Discover` into one page**: Single **`Discover / 发现`** page at canonical route **`/discover`** containing search, `For you` (with Spotlight #1), `Complete your shelf`, and `Trending`. Legacy `/trends` and `/search` redirect to `/discover` preserving all query parameters and hash fragments.
6. **Remove `Programme` completely**: Drop `/programme`, the weekly `programme` cron job, `schedule.programme_day` / `schedule.programme_at`, `programmes`, `inbox_programme`, and `programme.*` operations cleanly via config and database migrations while preserving historical Inbox rows and shared scheduling tests/utilities.

---

## 2. Complete Feature Decomposition Map

### 2.1 `Programme` (5 parts → removed & redistributed, explicit retirements)

| Old `Programme` part | New home | Explicit retirement / changed behavior |
| --- | --- | --- |
| **Arrived** (newly filed this week) | **Library → Shelf** default sort **`Recently added`** (`last_filed_at DESC`) + subtle **7-day** `"New"` badge + compact recent-episode summary for shows | Untitled downloads (no `title_id`) no longer appear in a weekly magazine; they stay visible in `Downloads` history |
| **Next week** (upcoming followed episodes) | **Following** (`/following`) top foldable section **`Airing soon (next 7 days)`**, deduplicated by `(title_id, season, episode)` | Uses explicit date-only calendar semantics in server timezone (Contract 2 §5.4) |
| **One for you** (single pick) | **Discover** (`/discover`) **`For you`**: first live-eligible suggestion promoted to an editorial **Hero Spotlight** `.feature` card | Retires the 8-issue pick-repetition memory; enforces live ownership & watched-history filtering instead of showing stale cache |
| **Leaving the trash** (files expiring in 7 days) | **Title Detail** (`/library/:titleId`) restorable banner + **nightly Inbox nudge** (`payload.trashExpiring`) with **individual & bulk Restore** + Chat tools | Full round-trip metadata restoration (Contract 2 §5.2) and complete >200-row expiry query (Contract 2 §5.3) |
| **The house** (disk, downloaded bytes, trash, trackers, inbox, curator count) | Disk headroom → **Downloads** subtitle & **Settings → Overview**; trash/cull summary → **Settings → Overview** (when non-empty) & `library_storage` Chat tool; trackers/inbox → keep existing badges | Retires weekly issue archive, remake-once, AI prose headline/lead, weekly push digest, free-space delta vs last issue, and curator new-count line |

### 2.2 `Curator` (5 finding kinds → decomposed by intent)

The backend engine ([curator.ts](../packages/core/src/curator.ts)) remains intact — weekly `curator` job (`daily 04:30`), `curator_findings` table, dismissal scopes, `cullTests()`, and `requireCull()` — while the mixed UI tab (former `CollectionTab.tsx`, now removed) is removed and each finding kind renders through a single shared selector (`useCuratorFindings()`, Contract 1 §4.1):

| Curator finding kind | Primary home | Secondary / recovery home | Empty / dismissed behavior |
| --- | --- | --- | --- |
| `collection_gap` (missing film in TMDB series) | **Discover** (`/discover#complete`) quiet **`Complete your shelf`** | Settings → Library **Maintenance** dialog (`Kept / Dismissed`) | Hidden when `visible.length === 0`; if dismissed items exist, keeps a compact `"N dismissed · Undo"` line |
| `maker_gap` (missing film by collected director) | **Discover** (`/discover#complete`) quiet **`Complete your shelf`** | Same as above | Same as above |
| `season_gap` (missing season/episodes of owned show) | **Following** (`/following`) foldable **`Missing seasons`** + **Title Detail** banner | Settings → Library **Maintenance** dialog | Hidden when `visible.length === 0`; dismissed-only Undo line preserved |
| `user_collection_gap` (released missing item inside owner collection) | **Collection Detail** (`/library/collections/:id`) integrated progress line + unified `Fill missing` + **CollectionsTab** badge/count | Settings → Library **Maintenance** dialog | Hidden when zero released gaps; muted collection shows `"Gap reminders muted · Undo"` chip |
| `cull` (film unplayed for ≥ 2 years) | **No dedicated page/tab.** Dismissible Library hint strip opening lazy `CleanupSheet` + **Title Detail** banner + nightly low-space `Review cleanup` action + Chat tools | Settings → Library **Maintenance** dialog (`Cleanup`, `Kept`, `Removed files`) | Zero UI noise when empty or all current finding IDs are locally acknowledged |

### 2.3 `Library` (7 flat tabs → clean 2-level layout)

| Current `/library` tab | New location | Preserved behaviors |
| --- | --- | --- |
| `all`, `movie`, `show`, `anime` | **Library → Shelf** Level-2 filter pills (`All`, `Films`, `Shows`, `Anime`) | Retains `anime` class, original-name & alias search, follow indicator, prefetched play links, Adopt, untracked-folder notice & Register |
| `following` | Removed from Library (canonical home is `/following` in sidebar) | Followed shows with 0 files remain accessible in `/following` |
| `collections` | **Library → Collections** Level-1 view switcher (`Shelf \| Collections`) | Retains collection creation, AI organize, lock/cover/notes/reorder |
| `curator` (legacy `?tab=collection`) | Removed (decomposed per §2.2) | Redirects to `/discover#complete` with transient migration hint if Discover has no open gaps (§3.3) |

---

## 3. Navigation & Routing Architecture

### 3.1 Desktop Sidebar ([Sidebar.tsx](../packages/web/src/app/Sidebar.tsx), [nav.ts](../packages/web/src/app/nav.ts))

Reorganize navigation into three non-interactive labeled groups, keeping the `<nav>` container scrollable on short desktop heights when multiple plugins are active:

```text
Reelix.                           [<]

WORKSPACE
  Chat                /chat
  Inbox               /inbox      [2]

MEDIA
  Library             /library
  Following           /following
  Discover            /discover

SYSTEM
  Downloads           /downloads
  Sites (plugin)      /plugins/sites  [1]
  Activity            /activity
  Browser             /browser
  Settings            /settings
─────────────────────────────────────
CONVERSATIONS
  ...
```

- **Collections** stays inside **Library** (no extra sidebar entry).
- Group headers are non-interactive (`aria-hidden` or `<p>` labels) and collapse into subtle horizontal dividers when the sidebar is collapsed; tooltips, count badges, and conversation access remain intact.
- Built-in plugin main screens (`place === "main"`, e.g. `Sites`) render inside **SYSTEM** directly after `Downloads`; other plugin screens remain under a `Plugins` divider below `SYSTEM`.

### 3.2 Mobile Bottom Navigation ([BottomNav.tsx](../packages/web/src/app/BottomNav.tsx))

- Primary bar (5 slots): **`Chat`** · **`Inbox`** (badge) · **`Library`** · **`Discover`** · **`More`**.
- `More` menu contains: `Following`, `Downloads` (with active/attention count readout), main plugin screens (with badge counts), `Activity`, `Browser`, `Settings`, other plugin screens, `Sign out`.
- **Unified activity signal (no extra global polling)**: extend `GET /api/status` ([http.ts](../packages/server/src/http.ts)) with a compact `downloads: { active: number; attention: number }` object (where `active` = `added | downloading | complete`, and `attention` = `stalled | needs_agent | gone`), invalidated via existing SSE `download` events.
  - Priority on the `More` dot: plugin attention (`screen.badge > 0`) or `downloads.attention > 0` shows an attention dot; `downloads.active > 0` shows a subtle active dot; screen-reader `aria-label` explicitly states which alerts or active transfers are present.

### 3.3 Route Map, Anchor Behavior & Backward-Compatible Redirects

| Route / Query | Behavior |
| --- | --- |
| `/library` | Library Level-1 **`Shelf`** (`type=all`, `sort=recent`); preserves `view`, `type`, `sort`, `q` in URL across Back/Forward |
| `/library?view=collections` | Library Level-1 **`Collections`** |
| `/library?tab=collections` | Normalized alias → `/library?view=collections` |
| `/library?tab=all\|movie\|show\|anime` | Normalized alias → `/library?view=shelf&type=<tab>` |
| `/library?tab=following` | Redirect (`replace`) → `/following` |
| `/library?tab=collection` or `?tab=curator` | Redirect (`replace`) → `/discover#complete&from=curator` (transient hint if Discover has zero open gaps while Following/Collections/Cleanup have open items; never a permanent menu) |
| `/library/collections/:id` | Preserved unchanged (`CollectionDetailScreen`) |
| `/library/:titleId` | Preserved (`TitleScreen` + `TitleContextBanners`) |
| `/following` | Preserved (`FollowingScreen` + foldable `Upcoming` + `Missing seasons`) |
| `/discover` | Canonical **Discover** screen (search, `For you` Spotlight #1 + grid, `Complete your shelf`, `Trending`) |
| `/trends`, `/search` | Redirect (`replace`) → `/discover` preserving all query params (`title`, `q`, `kind`, `season`, `episode`) and hash (`#complete`) |
| `/programme`, `/programme/:id` | Redirect (`replace`) → `/library` (zero 404s for old bookmarks or push taps) |

- **Discover URL sync & `#complete` scrolling**:
  - Sync `SearchScreen`'s `kind` and `text` state whenever URL query params change (fixes Back/Forward and same-title season/episode links). Search results (`?title=` or `?q=`) always take precedence over `#complete`.
  - Implement a reusable `<Screen>`-aware anchor scroll helper (`useScreenAnchor`) that waits for async findings to settle, scrolls the `<Screen>` scroller offsetting `--screen-header`, focuses the target heading for accessibility, and avoids re-scrolling on Back/Forward restoration.
- **Complete rename**: update `currentHref()` in [nav.ts](../packages/web/src/app/nav.ts), [TitleCard.tsx](../packages/web/src/components/cards/TitleCard.tsx), [Seasons.tsx](../packages/web/src/components/media/Seasons.tsx), `CollectionDetailScreen.tsx`, `CollectionCard.tsx`, and `LibraryScreen.tsx` to link to `/discover`.

---

## 4. Contract 1 — Finding Visibility, Dismissal & Recovery

### 4.1 Shared `useCuratorFindings()` Selector

`endpoints.collection()` calls `collection.findings({ all: true })` and returns candidates, shown findings, dismissed items, and `dismiss:*` scope rows together. Every consumer MUST read through a single shared `useCuratorFindings()` hook (never filtering only by `kind`):

```ts
export type CuratorSelectors = {
  visible: Finding[];             // state === "shown" && !isScope(key)
  dismissed: Finding[];           // state === "dismissed" && !isScope(key), deduplicated against covering scopes
  scopes: ScopeFinding[];         // isScope(key) && state === "dismissed"
  byKind: {
    collectionGaps: Finding[];    // visible: collection_gap | maker_gap
    seasonGaps: Finding[];        // visible: season_gap
    userCollectionGaps: Finding[]; // visible: user_collection_gap
    culls: Finding[];             // visible: cull
  };
  dismissedByKind: Record<"discover" | "season" | "user_collection" | "cull", (Finding | ScopeFinding)[]>;
  meta: { looked_at?: string; next_look?: string; due: boolean; media_server: boolean };
};
```

- **Strict isolation**: `candidate` rows and `dismiss:*` `ScopeFacts` never leak into rendered cards, counts, `library_storage` aggregates, or nightly notices.
- **Distinct query keys**: keep `["collection"]` strictly for curator findings and `["collections"]` / `["collection-detail", id, ...]` strictly for owner groupings.

### 4.2 Explicit Secondary-Collection Scope Dismissal (`user_collection_gap`)

Because a `user_collection_gap` can belong to `primary` and multiple `also_in` collections, `collection.dismiss` with `scope: true` MUST accept an optional validated `collection_id`:

- If `f.kind === "user_collection_gap"` and `i.scope === true`:
  - Require `collection_id` when called from Collection Detail (fallback to `primary.id` only if omitted in single-collection legacy calls; validate that `collection_id` is in `[primary.id, ...also_in.map(a => a.id)]`, else reject with `invalid_input`).
  - Insert/update `dismiss:user_collection:<collection_id>` using the targeted collection's live name.
  - Recalculate `primary` / `also_in` for all open `user_collection_gap` rows referencing `<collection_id>` (keeping rows open on remaining eligible collections; closing as `'done'` — never `'dismissed'` — when none remain).
- Per-title dismissal (`scope: false`) still sets `user_collection:<title_id>` to `'dismissed'` globally across collections.
- `collection.findings` text output includes both `primary.id` and `also_in` IDs so Chat can pass the exact `collection_id` when asked to mute a specific collection.

### 4.3 Guaranteed Recovery Paths (No Dead Ends)

Quiet screens never trap the owner without an Undo or restore path:

1. **Settings → Library Maintenance dialog** (unified secondary recovery home, zero new sidebar entry):
   - Single compact modal with contextual tabs (`Cleanup suggestions`, `Kept / Dismissed`, `Removed files`), plus the manual **`Check shelf & space now`** button reusing existing `endpoints.lookAtCollection()`.
   - Displays last look date, next eligible date (**7-day rule** — never "already looked today"), busy state, missing media-server notice, spending-cap deferral, and uncounted failure messages.
2. **Dismissed-only Undo stays reachable**:
   - In **Discover** (`#complete`) and **Following** (`Missing seasons`), if `visible.length === 0` while `dismissedByKind[...].length > 0`, render a single quiet inline line (`"N dismissed · Undo"` popover) instead of removing the Undo affordance entirely.
   - In **Collection Detail**, if `dismiss:user_collection:<id>` is active, render a subtle inline `"Gap reminders muted · Undo"` chip in the header metadata.
3. **Post-removal recovery toast**:
   - Removing a title's final file in `RemoveDialog` displays a toast with a direct **`Undo / Restore`** action (calling `library.restore`), since the title may leave the Library poster wall immediately.
4. **Local hint dismissal vs permanent `Keep`**:
   - The Library cleanup hint stores acknowledged finding keys in `localStorage` under `reelix.cleanup.seenIds` (wrapped in `try/catch` for private windows).
   - **"Hide for now"** adds currently shown `cull` keys to `seenIds` — the hint reappears **only** when a genuinely new eligible `cull` key is shown (never resurrecting identical findings after a quiet weekly look).
   - **"Keep"** permanently calls `collection.dismiss({ key, scope: false })` and moves the film to `Kept / Dismissed`.

### 4.4 Screen-by-Screen Surface Rules

- **Media Library (`/library`, [LibraryScreen.tsx](../packages/web/src/screens/LibraryScreen.tsx))**:
  - Level-1 switcher: **`Shelf | Collections`**.
  - Level-2 (Shelf only): lightweight pills (`All | Films | Shows | Anime`), sort `<Select>` (`Recently added` default, `Name`, `Year`), search input (searches `name`, `original_name`, aliases). On narrow phones (`<640px`), collapse sort & secondary actions into a compact filter/overflow trigger so posters dominate the viewport.
  - **Single non-overlapping poster badge slot**: place the 7-day `"New"` pill cleanly without colliding with the top-left Follow indicator (e.g., `"New"` pill at top-right or inside a single compact badge stack alongside the Follow icon).
  - **Invisible cleanup hint**: renders only when unseen `visible` `cull` findings exist; opens lazy `CleanupSheet` (`React.lazy()`) or triggers ID-only Chat handoff (`Review in chat`).
- **Following (`/following`, [FollowingScreen.tsx](../packages/web/src/screens/FollowingScreen.tsx))**:
  - Preserves distinct **`Active` / `Paused` / `Finished` / `All`** states (do NOT merge paused shows into "Done").
  - Top **foldable `Upcoming · next 7 days`** timeline (capped to ~5 rows before expanding so the management list stays visible above the fold; omitted when empty).
  - Quiet **foldable `Missing seasons`** strip (`season_gap`, rendered independently even when the followed list is empty): groups multiple season gaps for the same show into one title-level row, preserves whole-season vs partial-episode copy, exact missing episode numbers, season-specific `/discover?title=...&season=...` links, show-level dismissal, and `facts.followable` gating on the `Follow` button.
- **Discover (`/discover`, [SearchScreen.tsx](../packages/web/src/screens/SearchScreen.tsx))**:
  - Search bar + `Plan film night` CTA at top.
  - **`For you`**: promotes the first **live-eligible** suggestion (filtered against current library ownership & watch history so stale cached lists during refresh never spotlight an owned/watched title) to a `.feature` **Hero Spotlight** card; remaining picks sit in a responsive grid below.
  - **`Complete your shelf`** (`#complete`): `collection_gap` + `maker_gap` findings (owned mini-posters + dimmed missing poster, fact line, AI rationale, `Find releases`, `Ask`, `Not interested`), plus folded dismissed-only Undo line.
  - **`Trending`**: existing poster wall below.
- **Title Detail (`/library/:titleId`, [TitleScreen.tsx](../packages/web/src/screens/TitleScreen.tsx))**:
  - `TitleContextBanners` slot (zero height when nothing applies):
    1. **Removed / Trash banner**: clearly distinguishes **expiring trash** (`trash_path != null`, permanent deletion date) from **restorable unlinked hard links** (`source` still present in downloads, no expiry), with per-file and all-files **`Restore`**.
    2. **Missing season banner** (TV shows only): matches `season_gap` by `title_id`; preserves season link, `followable` gating, dismiss/undo.
    3. **Unplayed space hint** (movies only): matches `cull` by `title_id`; shows delayed entry-only vs with-data estimate honestly, **`Keep`**, **`Remove…`** (runs live `cullCheck` before opening `RemoveDialog`), and ID-only **`Ask AI`**.
- **Collection Detail (`/library/collections/:id`, [CollectionDetailScreen.tsx](../packages/web/src/screens/CollectionDetailScreen.tsx))**:
  - **No duplicate `Fill missing` button**: fold actionable released-gap count (`user_collection_gap`) directly into the existing progress line (e.g., `"4 of 7 in library · 2 released missing"` with a clickable filter jump to those missing items) and keep **one** unified `Fill missing` action whose target set is explicit.
  - Quiet/mute action passes **this collection's explicit `collection_id`** (`H1`), plus per-title dismiss, rationale, Ask, and Undo.
  - In `CollectionsTab`, show a quiet released-gap indicator only when open `user_collection_gap` rows exist for that collection so gaps don't disappear unseen inside closed collections.
- **Downloads (`/downloads`) & Settings (`/settings`)**:
  - `DownloadsScreen`: appends download-filesystem free space subtly to subtitle (`"Active transfers · 1.8 TB free on downloads"`), cached `staleTime: 60_000`.
  - `SettingsScreen`: removes `schedule.programme_day` & `schedule.programme_at`; **Overview** queries `library.storage` **only when `activeGroup === "overview"`** (never inside hidden mounted groups), showing free space + restorable trash summary when `trash_count > 0`; **Library** hosts the unified **Maintenance** dialog trigger (`Cleanup`, `Kept`, `Removed`, `Check shelf & space now`).

---

## 5. Contract 2 — Arrival, Restoration, Storage, Calendar & Invalidation

### 5.1 Canonical Arrival Semantics (`last_filed_at`)

- Define `last_filed_at` strictly as the timestamp when a **newly filed playable item** (`video` or `disc`) entered the library via download filing (`downloads.filed_at` / `organise` apply / `adopt` filing).
  - Bulk `library.register` of pre-existing folders does **NOT** mark titles as `"New"` or set `recent_days` eligibility (its `files.created_at` stays recorded, while `last_filed_at` stays `NULL` unless a new download later arrives).
  - `library.restore` preserves the entry's `original_created_at` (never resetting `last_filed_at` or re-marking restored files as `"New"`).
  - `titles.updated_at` is used **only** as a deterministic sorting fallback after `last_filed_at` (`ORDER BY last_filed_at IS NULL ASC, last_filed_at DESC, updated_at DESC, id ASC`) — **never** for `"New"` badge or `recent_days` filtering.
- Include a compact `recent_episodes?: { season: number; episode: number; filed_at: string }[]` summary (capped at 10 newest episodes in the last 7 days) on TV titles in `library.list` so Chat can answer *"what arrived this week?"* with episode detail.
- Shared `"New"` window: **7 days** (matching the former weekly window).

### 5.2 Complete Round-Trip Restoration (`removed`, `library.restore`)

Extend `removed` in Migration #27 so restoration is a faithful round trip (legacy rows lacking the new columns restore best-effort and report missing metadata cleanly):

- New nullable columns on `removed`: `download_hash TEXT`, `version_label TEXT`, `episodes_json TEXT`, `is_disc INTEGER DEFAULT 0`, `original_created_at TEXT`.
- `removeFromLibrary()` persists `download_hash`, `version_label`, `episodes_json` (from `file_episodes`), `is_disc` (`kind === 'disc'`), and `original_created_at` (`files.created_at`) before deleting `file_episodes` / `files`.
- `restoreRemoved()` restores `files` with original metadata, recreates `file_episodes`, restores disc directory grouping cleanly (instead of splitting into individual files when `is_disc = 1`), and revalidates filesystem availability at execution.
- Return **explicit per-ID outcomes** instead of silently skipping stale IDs:
  ```ts
  type RestoreOutcome = {
    id: number;
    dest: string;
    status: "restored" | "already_restored" | "unavailable" | "conflict" | "failed";
    error?: string;
  };
  ```
- UI (`InboxScreen`, `TitleScreen`, Maintenance dialog) supports **both individual per-file Restore and bulk Restore**, reporting partial failures honestly — a stale notification must never claim everything was restored when nothing changed.

### 5.3 Nightly Expiring-Trash Nudge & Structured Low-Space Link ([nightly.ts](../packages/server/src/nightly.ts), [InboxScreen.tsx](../packages/web/src/screens/InboxScreen.tsx))

- **Complete SQL query (no 200-row cap)**: query all restorable trash rows directly via SQL (`WHERE trash_path IS NOT NULL AND restored_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC`), verifying `existsSync(trash_path)`, using the single shared **7-day expiry window** across nightly notices, `library.storage`, and Chat.
- **Single reconciled reminder (no nightly spam)**:
  - Use a stable unresolved dedupe key (`trash-expiring:active`) instead of a date-based key.
  - If an open notice already exists, reconcile its `payload.trashExpiring` IDs/bytes (closing the notice automatically once every referenced row is restored or expired; escalating urgency only when genuinely new expiring IDs enter the set).
  - Cap inline preview rows (e.g., 15 newest-expiring items + `"+N more in chat"`), fetching current safe display metadata (`title_name`, `bytes`, `expires_at`, `restorable`) live by ID when opening the notice — never relying on stale baked strings or exposing raw disk paths in push/Telegram copy.
  - Render **both per-item `Restore` and `Restore all`** buttons inside `InboxScreen`.
- **Structured low-space cleanup cross-link**:
  - When `free < 50 * 1024^3` in `nightly.ts` and open `cull` findings exist (`state === "shown"`), attach structured `payload.cleanup: { count, data_bytes, entry_bytes, unknown_count }` directly to the nightly summary (independent of model prose).
  - `InboxScreen` renders a reliable **`Review cleanup`** button (opening `CleanupSheet` or safe ID-only `askAbout()`) and never requires `job_run_id` or triggers automatic deletion.
- **Historical `payload.programme` Inbox rows**: remain readable as plain summary + markdown body; dead `"Open programme"` button is removed.

### 5.4 Shared Upcoming Calendar Semantics

Used identically by `FollowingScreen` and `follow_list`:
- Date-only `YYYY-MM-DD` comparison in the configured server timezone (matching `programmeTime` / `schedule.timezone` convention).
- Deduplicate overlapping follows by `(title_id, season, episode)`.
- Support explicit `from` (`YYYY-MM-DD`), `to` (`YYYY-MM-DD`, exclusive), and shorthand `upcoming_days` (default `7` when answering upcoming questions).
- Rules: exclude `state === "filed"` and paused follows (`active === 0`); include `wanted` and `grabbed` (badged distinctly); exclude unknown `air_date` from the dated timeline (still shown in the show's own row). Sort ascending by `(air_date, title_name, season, episode)`.

### 5.5 Honest Storage Measurement Contract (`library.storage`)

```ts
export type LibraryStorage = {
  as_of: string;
  free_bytes?: number;
  free_scope: "downloads" | "downloader" | "unknown"; // matches existing freeSpace/downloaderFreeSpace
  trash_count: number;
  trash_bytes: number;
  trash_unknown_count: number;
  trash_retention_days: number;
  restorable_unlinked_count: number;  // hard links still in downloads, NOT expiring trash
  expiring_soon_count: number;        // trash expiring within 7 days (full SQL set)
  expiring_soon_bytes: number;
  recent_7d_count: number;            // newly filed titles in last 7 days
  cull_count: number;                 // state === "shown" culls only
  cull_data_bytes: number;            // deduplicated shared-download bytes if data is deleted
  cull_entry_bytes: number;           // delayed savings after trash expiry (entry-only)
  cull_unknown_count: number;
};
```

- Deduplicate shared download paths/hashes when summing `cull_data_bytes`; always label `cull_entry_bytes` as **delayed savings after trash retention**.
- Use the same `50 × 1024³` byte low-space threshold across `nightly.ts`, `DownloadsScreen`, and `SettingsScreen`.
- Avoid expensive recursive directory walks during ordinary navigation (cache briefly in memory / query `staleTime: 60_000`; compute full trash sizes on demand in `library.storage` / `nightly.ts` / Maintenance dialog).

### 5.6 Unified Mutation / Event Invalidation Matrix

Emit `{ type: "library" }` on `removeFromLibrary()`, `restoreRemoved()`, and `applyPlan()`/`registerFolder()`; emit `{ type: "follows" }` on `follow.add/set/remove/check`. In [events.tsx](../packages/web/src/lib/events.tsx):

| Event | Invalidated React Query keys |
| --- | --- |
| `library` | `["library"]`, `["title"]`, `["removed"]`, `["storage"]`, `["play-links"]`, `["collection"]`, `["collections"]`, `["collection-detail"]`, `["suggestions"]` |
| `follows` | `["follows"]`, `["library"]`, `["collection"]` |
| `download` | `["downloads"]`, `["status"]` (when state changes, so `BottomNav` dot stays fresh) |
| `collection` | `["collection"]`, `["storage"]` |
| `collections` | `["collections"]`, `["collection-detail"]`, `["collection"]`, `["suggestions"]` |
| `inbox` | `["inbox"]`, `["status"]`, `["removed"]`, `["storage"]` |

Apply the same invalidation paths whether mutations originated from web UI, Chat, Telegram, or nightly jobs.

---

## 6. Contract 3 — Chat Operations, Authorization & Prompt Safety

### 6.1 Enforceable Operation-Level Removal Policy (`library.remove`)

Prompt instructions alone are NOT sufficient for destructive actions. Enforce the policy directly inside `library.remove` ([media.ts](../packages/core/src/ops/media.ts)) and [tools.ts](../packages/server/src/agent/tools.ts) (covering **both** typed tools and generic `reelix` shell calls via [approvals.ts](../packages/core/src/approvals.ts) and `ownerApproves()`):

| Actor | Enforcement rule for `library.remove` |
| --- | --- |
| `owner:*` | Direct explicit confirmation via `RemoveDialog` (unchanged) |
| `agent:*` | Requires single-use owner approval (`consumeApproval`) bound to exact `{ title_id, level, scope, cull, target_bytes }`. Distinguish ordinary owner-requested removal from curator-proposed removal (`cull` set); always revalidate `requireCull()` live at execution when `cull` is provided |
| `job:*` | Never removes directly; posts approval request to Inbox and parks waiting for owner answer |
| `mcp:*` | Unconditionally denied (`not_allowed`) |
| `plugin:*` | Preserves existing destructive approval and standing-approval rules |

Add unit tests covering refusal, approval expiry, changed target/level/bytes, repeated execution (single-use consumption), background jobs, and channels lacking `mayApprove`.

### 6.2 Complete Typed Chat Tool Matrix

| Operation | Typed tool | Effect | Contract / Enhancements |
| --- | --- | --- | --- |
| `library.list` | `library_list` *(new typed owner-agent tool)* | read | Adds `last_filed_at`, `recent_episodes`, `sort: "recent" \| "name" \| "year"`, `recent_days` (excludes `library.register`/`restore`/`updated_at` from `recent_days`) |
| `library.storage` | `library_storage` *(new)* | read | Honest storage snapshot per §5.5 (`as_of`, `free_scope`, deduplicated estimates, full expiry counts) |
| `library.removed` | `library_removed` *(expose typed)* | read | Adds `title_id`, `only_expiring`, `limit`, `offset`, `title_name`, `bytes`, `days_until_expiry`, `kind: "trash" \| "unlinked"` |
| `library.restore` | `library_restore` *(expose typed)* | write | Bounded validated `ids[]` (max 50 per call) returning explicit per-ID `RestoreOutcome[]` (§5.2) |
| `library.remove` | `library_remove` *(new typed)* | destructive | Routes through enforceable approval policy (§6.1) + live `requireCull()` |
| `follow.list` | `follow_list` *(expose typed)* | read | Adds `from`, `to`, `upcoming_days` with deduplicated calendar semantics (§5.4) |
| `collection.findings` | `collection_findings` *(existing)* | read | Adds `collection_id` filter, `state` selector (`shown \| dismissed \| all`), exact missing episodes, and `primary.id` + `also_in[].id` |
| `collection.dismiss` | `collection_dismiss` *(expose typed)* | write | Adds explicit validated `collection_id` for `user_collection_gap` scope dismissal (§4.2) |
| `collection.restore` | `collection_restore` *(expose typed)* | write | Preserves `shown: false` and explains deferred return to next look when slot cap reached or cull |
| `collection.cull_check` | `collection_cull_check` *(expose typed)* | read | Restricts actionable checks to `state === "shown"` culls; returns renewed estimates & refusal reason |
| `collection.check` | `collection_check` *(expose typed)* | write | Matches Settings → Library manual 7-day shelf & space check |
| `collections.organize` | `collections_organize` *(expose typed)* | write | Matches Collections tab AI organize button (same additive guardrails & cursor) |

- **Explicitly documented generic fallbacks**: `follow.add/set/remove/check` remain callable via the existing `reelix` tool (and can optionally receive typed wrappers in Phase 2); personalized suggestions (`GET /api/suggestions` / `POST /api/suggestions/refresh`) stay HTTP + `trends.ts` for Discover (no need to duplicate them as extra core tools unless desired).
- **MCP isolation**: None of the new or newly exposed cleanup/storage/restore/dismiss/follow/organize operations enter `MCP_READ_OPERATIONS` or `mcpSystemPrompt()`. Existing MCP `library_list` projection stays unchanged.

### 6.3 Prompt-Injection Defense on UI-Drafted Chat Prompts

UI buttons (`Ask`, `Review in chat`, `Not for me`, `Fill missing`, `Review cleanup`) MUST pass **only stable IDs and a fixed localized intent string** into `askAbout()` — **never** interpolating raw title names, release names, filenames, disk paths, or model-generated reasons into the owner-authored message.

- Example: `"Review cleanup suggestions (cull findings) with me."` or `"Check collection col_abc123 for released missing titles."` instead of embedding arbitrary external text.
- The agent reads live names, reasons, and metadata through typed tool calls, which automatically pass through `app.redact()` and `markOutside()` ([outside.ts](../packages/core/src/outside.ts)).
- Review `trends.ts` (`suggestionPrompt()`) and `curator.ts` (`promptCandidates()`) during implementation to ensure all history/library/candidate text is enclosed in `markOutside()` blocks.
- Keep approval dialogs, Inbox payloads, cards, and Telegram notifications free of unnecessary raw disk paths.

---

## 7. Contract 4 — Complete `Programme` Removal, Migrations & Regression Targets

### 7.1 Files to Delete

- `packages/web/src/screens/ProgrammeScreen.tsx`
- `packages/web/src/components/media/CollectionTab.tsx` (replaced by shared `FindingCard` / `FindingActions`, inline strips, and lazy `CleanupSheet.tsx`)
- `packages/core/src/programme.ts`
- `packages/server/src/programme.ts`
- `packages/server/test/programme.test.ts` (**only after moving** generic weekly-schedule, DST, atomic-scheduling, and nightly-summary escalation tests into `packages/server/test/server.test.ts` / `nightly.test.ts`)

### 7.2 Mandatory Import, Config & SQLite Migration #27

1. **Core operation registry ([ops/index.ts](../packages/core/src/ops/index.ts))**: remove `import "../programme.ts";` (otherwise core fails to load).
2. **Persistence-aware config migration ([config.ts](../packages/core/src/config.ts))**:
   - Remove `programme_day` and `programme_at` from `ConfigSchema.schedule`.
   - Add `removeLegacyProgrammeSchedule(raw): boolean` and invoke it in `loadConfig()` alongside `moveBrowserSettings(raw)` (`const moved = moveSettingsToPlugins(raw, owners) || browserMoved || programmeRemoved;`), preserving `configGood` fallback and writing cleaned `config.yaml` with zero warnings.
3. **SQLite Migration #27 ([db.ts](../packages/core/src/db.ts))**:
   ```sql
   -- 27: full round-trip restore metadata + remove weekly programme (docs/ui-rearchitecture.md §7.2)
   ALTER TABLE removed ADD COLUMN download_hash TEXT;
   ALTER TABLE removed ADD COLUMN version_label TEXT;
   ALTER TABLE removed ADD COLUMN episodes_json TEXT;
   ALTER TABLE removed ADD COLUMN is_disc INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE removed ADD COLUMN original_created_at TEXT;

   UPDATE job_runs
     SET state = 'interrupted', summary = 'Weekly programme was removed.'
     WHERE kind = 'programme' AND state IN ('queued', 'running', 'waiting');
   DELETE FROM jobs WHERE id = 'programme';
   DROP INDEX IF EXISTS inbox_programme;
   DROP TABLE IF EXISTS programmes;
   ```
   - Preserves historical `inbox` rows and completed `job_runs` history; leaves historical migrations (#1–#26) and shared weekly scheduling utilities (`WEEKDAYS`, `nextRunAt` weekly form) untouched.
   - Update `dropRecentTables()` in [helpers.ts](../packages/core/test/helpers.ts) to match Migration #27.
   - Test both fresh install and upgrade from schema 26 (including disabled Programme config and queued/interrupted Programme runs).

### 7.3 Complete Cleanup & Fixture Inventory

- **Core/server code**: `packages/core/src/index.ts` (drop `export * from "./programme.ts"`), `packages/core/src/inbox.ts` & `packages/core/src/notify.ts` (drop `payload.programme`, add `payload.trashExpiring` & `payload.cleanup`), `packages/server/src/main.ts` (remove `registerProgramme` and its slot in `rescheduled`), `packages/server/src/http.ts` (add `downloads: { active, attention }` to `/api/status`).
- **Core locales**: remove `programme.*` and `programme_show` tool-step labels from `packages/core/locales/{en,zh,fr,ru}.json`.
- **Web code**: `packages/web/src/lib/{events.tsx,api.ts,types.ts}`, `packages/web/src/app/{router.tsx,nav.ts,Sidebar.tsx,BottomNav.tsx}`, `packages/web/src/screens/InboxScreen.tsx`; reuse existing `endpoints.lookAtCollection()` (do NOT add duplicate `lookCollection()`).
- **Web locales (`en`/`zh`/`fr`/`ru`)**: `nav.json` (groups + `Discover`), `library.json` (drop `programme.*`, `wall.tabs.following`, `wall.tabs.curator`; add `wall.views.*`, `wall.sorts.*`, `wall.newBadge`, `cleanup.*`), `media.json` (`following.upcoming.*`, `following.missingSeasons.*`, `discover.completeShelf.*`, `discover.spotlight`), `activity.json`, `settings.json`, `common.json`.
- **Tests & fixtures dropping `inbox_programme` or expecting Programme**:
  - `plugins/push/test/push.test.ts` (remove Programme urgency expectation + fixture drop)
  - `packages/server/test/plugins.test.ts`, `packages/server/test/plugin-api.test.ts`
  - `plugins/telegram/test/telegram.test.ts`, `plugins/douban/test/douban.test.ts`, `plugins/qbittorrent/test/qbittorrent.test.ts`
- **Website & Docs**:
  - `website/shots.ts` (remove deleted `programme.*` ops, config keys, and UI waits), website locales/assets referencing Programme, `README.md`, `docs/plugins.md`.
  - Mark [weekly-programme.md](weekly-programme.md) superseded; update [collection-curator.md](collection-curator.md), [collections.md](collections.md), [web-app.md](web-app.md), [trends.md](trends.md), [api.md](api.md), [settings.md](settings.md), and [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md).

---

## 8. Performance Acceptance Targets & Phased Implementation Plan

### 8.1 Acceptance Targets (Measured, Not Assumed)

- Measure and compare compressed initial bundle (`App.*.js` gzip) and lazy route chunks (`LibraryScreen`, `SearchScreen`/`Discover`, `FollowingScreen`, `CollectionDetailScreen`, `CleanupSheet`) before and after refactor.
- Verify **zero** recursive trash filesystem scans during ordinary navigation (`/library`, `/discover`, `/following`, `/downloads`, `/settings` outside Overview).
- Gate `SettingsScreen`'s `library.storage` query strictly on `activeGroup === "overview"` (Settings keeps hidden groups mounted).
- Keep `CleanupSheet` `React.lazy()`-loaded and reuse the single `["collection"]` cache across screens.
- Keep host memory well under 3 GB (no extra timers, polling, or background processes; removing `programme` removes one scheduled job).

### 8.2 Phased Implementation

1. **Phase 1 — Backend contracts, enforceable safety & `Programme` removal**:
   - Move generic weekly-schedule/DST/nightly tests out of `programme.test.ts`; delete `programme.ts` files and `ops/index.ts` import; add Migration #27 + `removeLegacyProgrammeSchedule()`; update fixtures/locales.
   - Implement round-trip `removed` metadata + per-ID `RestoreOutcome[]`, canonical `last_filed_at` + `recent_episodes`, `library.storage`, full-SQL nightly `trashExpiring` reconciliation + structured `payload.cleanup`, explicit `collection_id` on `collection.dismiss`, enforceable `library.remove` approval policy, all typed Chat tools (§6.2), `/api/status` `downloads` summary, event emissions, and `prompt.ts` updates.
2. **Phase 2 — Navigation, shared selectors & reusable UI primitives**:
   - Grouped `Sidebar.tsx`, updated `BottomNav.tsx` (with activity/attention dot priority & `aria-label`), `nav.ts`, `router.tsx` redirects, `useScreenAnchor`, `useCuratorFindings()`, unified `events.tsx` invalidation matrix, lazy `CleanupSheet.tsx`, `TitleContextBanners.tsx`, and Maintenance dialog.
3. **Phase 3 — Screen redesigns & 4-language i18n**:
   - Redesign `LibraryScreen`, `FollowingScreen`, `SearchScreen` (`/discover`), `TitleScreen`, `CollectionDetailScreen`, `CollectionsTab`, `DownloadsScreen`, `InboxScreen`, and `SettingsScreen` following the approved **Opus UI redesign** (`docs/ui-redesign-opus.md` + `docs/mocks/ui-rearchitecture/`).
   - Sync `en`/`zh`/`fr`/`ru` locales, update docs & `website/shots.ts`.
4. **Phase 4 — Verification & visual audit**:
   - `npm run typecheck`, `npm -w @reelix/web run check`, `npm -w @reelix/web run build` (record gzip bundle sizes), full `npm test -- --test-concurrency=1` (including new Migration #26→#27, approval policy, bulk restore, secondary-collection dismiss, >200-row expiry, and calendar tests).
   - Real-browser Playwright E2E covering redirects (`/programme`, `/trends?title=...`, `/search?q=...`, `/library?tab=collection`, `/library?tab=following`, `/library?tab=collections`), Back/Forward `kind` sync, Library 2-level switch + 7-day `"New"` badge + non-overlapping Follow icon, invisible empty states, active findings across all 5 kinds, lazy `CleanupSheet` + `Hide for now` vs `Keep` + Settings Maintenance recovery, expiring-trash per-item & bulk Restore, low-space `Review cleanup`, desktop (`1360×900`) & mobile (`390×844`) overflow checks in **Marquee** & **Paper**, and 0 console/page/API errors.
   - Confirm `git diff --check` clean and 0 orphan Chromium/test processes.

---

## 9. Agreed Decisions (Summary)

1. **7-day `"New"` badge** on Library Shelf posters (driven strictly by `last_filed_at`, never `library.register`, `restore`, or `updated_at`).
2. **Unified `Discover / 发现`** at canonical route `/discover` (`/trends` and `/search` redirect preserving query & hash).
3. **Collections stays inside Library** as Level-1 `Shelf | Collections` (not a sidebar item).
4. **Mobile `BottomNav`**: `Chat` · `Inbox` · `Library` · `Discover` · `More` (moving `Downloads` to `More` with accessible active/attention dot).
5. **Complete `Programme` removal** + clean upgrade migration (preserving historical Inbox rows & completed job history).
6. **Zero standalone Curator/Storage/Trash pages**, paired with quiet Settings → Library **Maintenance** recovery dialog and full typed Chat management.
