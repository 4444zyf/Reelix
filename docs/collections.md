# Collections (living media memory)

Date: 2026-12-25
Status: implemented on 2026-12-25 (see §Implementation status)

Related: [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md) (§4.4 Memory), [collection-curator.md](collection-curator.md), [film-night.md](film-night.md), [trends.md](trends.md), [title-page.md](title-page.md), [mcp-server.md](mcp-server.md), [web-app.md](web-app.md), [api.md](api.md).

## 1. What it is

Reelix's existing memory holds free-form owner taste (`notes/preferences.md`), setup facts (`notes/library.md`), and per-title corrections (`titles.notes`). What it lacks is a way to group related films, shows, and anime together as a **living, owner + AI co-maintained memory graph** — trilogies, franchises, watch-order timelines, director retrospectives, seasonal marathons, or shared household watchlists that include titles not yet on disk.

Collections fill that gap:

- **One SQLite source of truth** shared by the Library UI, Chat (prompt context + rich cards), the autonomous background organizer, the weekly Curator, "For you" recommendations, Film Night, and read-only MCP clients.
- **Cross-type, many-to-many, wishlist-capable:** a collection mixes `movie`, `show`, and `anime` freely; one title can belong to many collections; unowned/missing titles appear dimmed with one-click release search.
- **Ordered with per-item notes:** each collection supports a custom watch order (plus year/name sorting), an overall note, and an optional short note per member.
- **Purely logical:** creating, editing, reordering, or deleting a collection **never moves, renames, or edits files on disk** and never touches hard links or seeding.

### Collections vs. Collection Curator

The existing [Collection Curator](collection-curator.md) is a **weekly diagnostic** that scans the shelf for missing sequels, director films, aired seasons, and 24-month unwatched culls. **Collections** are persistent user/AI groupings. To eliminate confusion in the Library tab bar, the existing diagnostic tab is relabeled **Curator** (`整理` / `Curation` / `Куратор`) while its URL (`?tab=collection`, plus alias `?tab=curator`) and operations (`collection.*`) remain intact for compatibility.

### Out of scope for v1

- Automatic TMDB collection import (`belongs_to_collection` sync).
- Bidirectional Jellyfin / Emby BoxSet sync.

Both can be layered cleanly onto this schema later without altering core collection semantics.

## 2. What exists today & naming compatibility

| Piece | Where | How Collections uses or preserves it |
| --- | --- | --- |
| Database & migrations | `packages/core/src/db.ts` | 25 migrations exist; Collections adds **Migration #26** (array index `25`). Backed up automatically by `nightly.ts` `VACUUM INTO`. |
| Core op registration | `packages/core/src/ops/index.ts`, `packages/core/src/registry.ts`, `packages/core/src/index.ts` | Core operations are declared via import side effects and sealed by `sealCoreOperations()`. **`../collections.ts` must be imported explicitly in `packages/core/src/ops/index.ts` BEFORE sealing**; `packages/core/src/index.ts` exports public helpers. |
| Titles & TMDB metadata | `packages/core/src/titles.ts`, `packages/core/src/clients/tmdb.ts` | `TmdbDetails` carries `release_date` / `first_air_date`, persisted in the new `titles.release_date` column. `requireTitle()` throws `unknown_title`, which Collections maps consistently to `not_found` for absent local IDs. |
| Library state & removals | `packages/core/src/library.ts` (`libraryOverview`, `removeFromLibrary`, `restoreRemoved`) | `libraryOverview()` includes folder-only rows and counts `video`/`disc` rows separately. `removeFromLibrary()` preserves the `titles` row and clears `library_folder` only when zero `files` rows remain. |
| File arrival points | `packages/core/src/organiser.ts` (`applyPlan` / `recordApplied`), `packages/core/src/adopt.ts` (calls `applyPlan`), `packages/core/src/library-register.ts` (`registerFolder`) | Detects atomic first-arrival transitions (`0 → ≥ 1` `video`/`disc` rows in `files`) inside the caller's SQL transaction. `restoreRemoved` never triggers arrival. |
| Collection Curator | `packages/core/src/curator.ts`, `packages/server/src/curator.ts`, `packages/web/src/components/media/CollectionTab.tsx`, `packages/web/src/components/media/RemoveDialog.tsx` | Keeps `curator_findings` and `collection.*`. Gains `user_collection_gap`, deterministic primary/dedupe reconciliation, `in_collection` cull protection, and proactive cull closing. |
| Agent host, prompt & tools | `packages/server/src/agent/host.ts`, `packages/server/src/agent/prompt.ts`, `packages/server/src/agent/tools.ts`, `packages/server/src/models.ts` | Injects `markOutside`-wrapped collections summary into `systemPrompt()` only; marks non-MCP chat sessions stale on collection edits; adds `show(kind="collection")` bounded snapshot; exposes `stopReason` on `ModelRouter.complete()`. |
| Recommendations | `packages/core/src/trends.ts` | Adds `markOutside`-wrapped collections taste summary, deterministic `suggestionBasis()` fingerprint, and updates `nothing_known`. |
| Film Night | `packages/core/src/film-night.ts` | Persists `collection_id`, `collection_name`, `include_watched` through `checkLimits()` into `limits_json`; enforces strict collection membership even with `by_owner: true`. |
| MCP server | `packages/core/src/mcp.ts`, `packages/server/src/mcp.ts`, `packages/server/src/agent/mcp-tools.ts` | Adds read-only `collections.list` / `collections.get` via shared strict field projections + `redactDeep`. |
| Server startup & events | `packages/server/src/main.ts`, `packages/server/src/http.ts`, `packages/core/src/app.ts` | `registerCollections()` returns an async disposer invoked on shutdown before `host.dispose()` and `app.close()`. Internal arrival events emit on `"internal:library-arrival"`, never on SSE `"event"`. |
| Web Library & routing | `packages/web/src/screens/LibraryScreen.tsx`, `packages/web/src/screens/TitleScreen.tsx`, `packages/web/src/screens/ProgrammeScreen.tsx`, `packages/web/src/app/router.tsx`, `packages/web/src/lib/events.tsx`, `packages/web/src/components/cards/ChatCard.tsx` | Adds `Collections` tab, relabels `Collection` tab to `Curator`, keeps `?tab=collection` working, adds `/library/collections/:id`, title chips, chat card, and SSE invalidation. |

### Zero-breakage namespace & URL compatibility

| Surface | Existing Curator (unchanged) | New Collections |
| --- | --- | --- |
| Operations | `collection.findings`, `collection.check`, `collection.dismiss`, `collection.restore`, `collection.cull_check` | `collections.list`, `collections.get`, `collections.create`, `collections.update`, `collections.delete`, `collections.add`, `collections.remove`, `collections.reorder`, `collections.organize` |
| Event bus / SSE (`AppEvent`) | `{ type: "collection" }` | `{ type: "collections"; id?: string }` (internal arrival uses `app.events.emit("internal:library-arrival", titleId)` so it never crosses SSE) |
| React Query keys | `["collection"]` | `["collections"]`, `["collection-detail", id]` |
| Library URL tab | `?tab=collection` (still accepted) and alias `?tab=curator` | `?tab=collections` |
| Detail route | — | `/library/collections/:id` (declared alongside `library/adopt` and `library/register` in `packages/web/src/app/router.tsx`) |
| Tab label (`en` / `zh` / `fr` / `ru`) | `Curator` / `整理` / `Curation` / `Куратор` | `Collections` / `合集` / `Collections` / `Подборки` |

## 3. Data model & invariants

### 3.1 Migration #26 (`packages/core/src/db.ts`)

Appended as Migration #26 (array index `25`). All table/index creations use `IF NOT EXISTS`.

```sql
ALTER TABLE titles ADD COLUMN release_date TEXT;
CREATE INDEX IF NOT EXISTS files_title_kind ON files(title_id, kind);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,                    -- "col_<random>"
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,                 -- Unicode NFKC + whitespace-collapsed + lowercase
  notes TEXT NOT NULL DEFAULT '',
  notes_by TEXT NOT NULL DEFAULT 'owner', -- owner | chat | auto
  cover_title_id TEXT,                    -- nullable; validated member id, or NULL for auto 2x2 collage
  locked INTEGER NOT NULL DEFAULT 0,      -- 1 = background AI cannot modify
  created_by TEXT NOT NULL DEFAULT 'owner', -- owner | chat | auto
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS collections_name_key ON collections(name_key);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  title_id TEXT NOT NULL REFERENCES titles(id),
  position INTEGER NOT NULL,              -- dense 0..N-1 order
  note TEXT NOT NULL DEFAULT '',
  note_by TEXT NOT NULL DEFAULT 'owner',  -- owner | chat | auto
  added_by TEXT NOT NULL DEFAULT 'owner', -- owner | chat | auto
  added_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, title_id)
);
CREATE INDEX IF NOT EXISTS collection_items_title ON collection_items(title_id);
CREATE INDEX IF NOT EXISTS collection_items_order ON collection_items(collection_id, position);

CREATE TABLE IF NOT EXISTS collection_exclusions (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  title_id TEXT NOT NULL REFERENCES titles(id),
  excluded_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, title_id)
);

CREATE TABLE IF NOT EXISTS collection_arrival_queue (
  title_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL DEFAULT 1,
  first_enqueued_at TEXT NOT NULL,
  last_enqueued_at TEXT NOT NULL
);
```

Because `nightly.ts` runs `VACUUM INTO` on the main SQLite database every night, all four tables and `titles.release_date` are backed up automatically. `packages/core/test/helpers.ts` (`dropRecentTables`) must also drop `collection_arrival_queue`, `collection_exclusions`, `collection_items`, `collections`, `files_title_kind`, and `titles.release_date`.

`files_title_kind` ensures ownership aggregation uses an index instead of scanning `files` per membership row.

### 3.2 Field bounds & Unicode uniqueness

| Field | Rule |
| --- | --- |
| `name` | Trimmed, whitespace-collapsed display text, 1..120 characters. |
| `name_key` | `name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en")`. Enforced unique by `collections_name_key` (unlike SQLite `lower()`, this properly folds Unicode such as `Été`/`été` and `Мир`/`мир`). Conflicts map to `ReelixError("exists", ...)`. |
| `notes` | Up to 4,000 UTF-16 code units. |
| `item.note` | Trimmed plain text, up to 300 UTF-16 code units. |
| `position` | Dense `0..N-1` integers per collection, re-compacted inside the same SQL transaction on every insert-at-position, remove, or reorder. |
| `cover_title_id` | Either `NULL` (auto 2×2 collage) or a `title_id` present in the collection's **final** `collection_items` membership. Setting a non-member throws `invalid_input`. |
| `locked` | Boolean in API/tools, stored as `0` / `1`. |

### 3.3 Ownership predicates & title lifecycle

Three distinct predicates prevent disagreement across Library, Collections, Curator, and Film Night:

| Predicate | Definition | Used by |
| --- | --- | --- |
| `recorded_in_library` | `titles.library_folder IS NOT NULL OR EXISTS (SELECT 1 FROM files WHERE title_id = t.id)` | `libraryOverview()` shelf listing (unchanged). |
| `playable_file_count` / `in_library` | `COUNT(f.id) WHERE f.title_id = t.id AND f.kind IN ('video', 'disc')` (`in_library = playable_file_count > 0`) | Collections `in_library` & `file_count`, Curator `user_collection_gap`, first-arrival transitions, background organizer eligibility. |
| `on_disk_ready` | At least one `video`/`disc` row in `files` passes `existsSync(dest)` | Film Night `filmOnDisk()` (unchanged). |

Lifecycle rules:

- **Subtitle-only & folder-only titles:** a title with only subtitle rows or a bare `library_folder` has `playable_file_count = 0`, so it is treated as `in_library = false` in Collections and eligible for Curator `user_collection_gap` (never falsely considered owned).
- **Adding titles (TMDB resolution before SQL transaction):**
  - Canonicalize every `title_id` with `normaliseTitleId()` before deduplicating or validating.
  - Resolve any `movie:<n>` or `tv:<n>` absent from `titles` via `fetchTitle(app, kind, tmdbId, signal)` **before** opening the synchronous SQL transaction (`not_found` if TMDB rejects it).
  - Absent `local:*` or malformed IDs throw `ReelixError("not_found", ...)` (never leaking `unknown_title`).
  - Simultaneous inserts in `collections.create` / `collections.add` preserve input order (deduplicating repeated IDs, keeping the last provided note when duplicates appear in the same batch).
- **Partial & whole library removal:** `removeFromLibrary()` preserves the `titles` row and `collection_items` rows. Partial episode removals keep `in_library = true` while ≥ 1 `video`/`disc` row remains; once the last playable row is removed, `in_library` automatically becomes `false` (`file_count = 0`). Both `removeFromLibrary()` and `restoreRemoved()` emit `{ type: "collections" }` when any affected `title_id` belongs to `collection_items`.
- **Restores:** `restoreRemoved()` flips `in_library` back to `true` when restoring a video/disc row and never enqueues first-arrival.
- **Removing an item from a collection:** runs in one transaction: deletes `collection_items`, sets `cover_title_id = NULL` if it pointed to the removed item, re-compacts `position` to `0..N-1`, bumps `updated_at`, inserts `(collection_id, title_id, excluded_at)` into `collection_exclusions`, and reconciles/closes open `user_collection:<title_id>` findings (falling back to any remaining eligible collection or closing as `done`).
- **Deleting a collection:** runs in one transaction: deletes `collections` (cascading `collection_items` and `collection_exclusions`), and reconciles any open `user_collection:<title_id>` findings whose primary collection was the deleted one (re-homing to the next deterministic eligible collection or closing as `done`).

## 4. Actor model, operations & autonomous AI maintenance

### 4.1 Operations contract

Eight core operations live in `packages/core/src/collections.ts` (imported explicitly by `packages/core/src/ops/index.ts` before `sealCoreOperations()`). The model-calling `collections.organize` operation is registered by `packages/server/src/collections.ts` (mirroring `collection.check` in `packages/server/src/curator.ts`).

| Operation | Effect | Tool name | MCP | Input summary | Behavior / Output |
| --- | --- | --- | --- | --- | --- |
| `collections.list` | `read` | `collections_list` | Yes (projection) | `{ query?, title_id? }` | Preaggregated CTE over `files(title_id, kind)` + single `ROW_NUMBER()` cover-poster query (pinned `cover_title_id` first, else first 4 by `position`). Zero N+1 queries. |
| `collections.get` | `read` | `collections_get` | Yes (projection) | `{ id, limit?, offset? }` | Metadata + paginated ordered items (`limit` default `200`, max `500`, `offset` default `0`), `total_items`, `owned_count`, `missing_count`. `exclusions` included only for `owner:*` and `agent:*` (omitted from MCP). |
| `collections.create` | `write` | `collections_create` | No | `{ name, notes?, locked?, cover_title_id?, items?: [{ title_id, note? }] }` | Pre-resolves TMDB IDs, validates `cover_title_id` against final membership, writes in one transaction, proactively closes open `cull:<title_id>` findings for members. |
| `collections.update` | `write` | `collections_update` | No | `{ id, name?, notes?, locked?, cover_title_id?: string \| null, force? }` | Updates fields with actor/lock checks; `cover_title_id: null` resets to auto 2×2 collage. Updates `notes_by` only when `notes` changes. |
| `collections.delete` | `destructive` | — (via `reelix` tool, UI, CLI) | No | `{ id, force? }` | Transactional delete (cascading items/exclusions) + reconciles `user_collection:*` findings. |
| `collections.add` | `write` | `collections_add` | No | `{ id, items: [{ title_id, note?, position? }], force? }` | Pre-resolves TMDB IDs, appends/inserts or updates note of existing member (preserving original `added_by` on note-only update), clears `collection_exclusions`, compacts positions, closes open `cull:<title_id>` findings. |
| `collections.remove` | `write` | `collections_remove` | No | `{ id, title_ids: string[], force? }` | Removes items, clears `cover_title_id` if removed, compacts positions, writes `collection_exclusions`, reconciles `user_collection:*` findings. |
| `collections.reorder` | `write` | `collections_reorder` | No | `{ id, title_ids: string[], force? }` | Requires exact permutation of current members (no duplicates, omissions, or strangers); writes dense `0..N-1` in one transaction. |
| `collections.organize` | `write` | — (server-registered, UI button + CLI) | No | `{}` | Runs one bounded cursor-paged full-library organizer pass via `applyOrganizerPlan()`. `busy` if already running; returns quiet deferred summary if `spendToday().reached`. |

Every mutation emits `{ type: "collections", id }` (plus `{ type: "collection" }` whenever Curator findings changed).

### 4.2 Default-deny actor authorization matrix & single attribution rule

Authorization is enforced in core with a **default-deny** check (`assertCanMutateCollections`):

| Actor | `list` / `get` | `create` / `update` / `add` / `remove` / `reorder` | `delete` | `locked = 1` override | `collections.organize` |
| --- | --- | --- | --- | --- | --- |
| `owner:*` | Allowed | Allowed | Allowed | Allowed directly | Allowed |
| `agent:*` (`agent:<thread>`, `agent:cli`, `agent:socket`) | Allowed | Allowed | Allowed (soft chat rule: explicit request = execute; own idea = confirm first) | Requires `force: true` (**soft interactive guardrail**, not cryptographic proof of owner intent) | Allowed |
| `mcp:<client>` / `mcp:<client>:<run>` | Allowed via shared MCP projection only | **Denied (`not_allowed`)** | **Denied (`not_allowed`)** | Denied | Denied |
| `job:*`, `plugin:*`, unknown / unattributed | Allowed | **Denied (`not_allowed`)** | **Denied (`not_allowed`)** | Denied | Denied |

**Narrow internal organizer interface (`applyOrganizerPlan`):** the background organizer never invokes general mutating operations. It runs exclusively through `applyOrganizerPlan()` in `packages/core/src/collections.ts`, which is **strictly additive** and enforces all invariants in code inside a single SQL transaction:

1. **Never deletes** any collection.
2. **Never removes** any item.
3. **Never modifies** any collection with `locked = 1`.
4. **Never overwrites** non-empty `collections.notes` when `notes_by IN ('owner', 'chat')`, and never overwrites non-empty `collection_items.note` when `note_by IN ('owner', 'chat')`.
5. **Never adds** any `(collection_id, title_id)` present in `collection_exclusions`.
6. **Separate allowlists & live revalidation:** builds two disjoint sets at prompt time: `eligibleOwnedIds` (strictly `playable_file_count > 0`, **never** wishlist members) and `mutableCollectionIds` (`locked = 0`). When applying the model's response, revalidates live DB ownership, `locked = 0`, exclusions, attribution, Unicode `name_key` collisions (merging into matching unlocked collection or skipping locked), minimum `>= 2` distinct valid owned titles for any new collection, and aggregate run caps (`MAX_NEW_PER_RUN = 10`, `MAX_ADDITIONS_PER_RUN = 100`).
7. **Strict completion & JSON validation:** `ModelRouter.complete()` (`packages/server/src/models.ts`) returns `stopReason`. Truncated responses (`stopReason === "length"`), malformed JSON, non-matching schema shapes, or unknown IDs are rejected without committing mutations or acknowledging queue items.
8. **Prompt-injection boundary:** every collection-derived and title-derived text block (including collection names, notes, and title names) is redacted and wrapped completely in `markOutside(...)` inside the organizer prompt (`<= 24_000` chars total). No file paths, release names, tracker names, filenames, or raw overviews are included.

**Single attribution enum (`'owner' | 'chat' | 'auto'`):**
- `owner:*` writes set `'owner'`.
- Interactive `agent:*` writes set `'chat'` (so owner-directed chat edits are also protected from background organizer overwrites).
- `applyOrganizerPlan()` writes set `'auto'`.
- Updating an existing item's `note` never overwrites its original `added_by`.

### 4.3 Atomic first-arrival queue, debounce & shutdown (`packages/server/src/collections.ts`)

1. **Atomic enqueue (`recordPlayableArrivalTx`):**
   - Runs **inside** the caller's synchronous SQL transaction in both `recordApplied()` (`packages/core/src/organiser.ts`, now wrapped in `BEGIN`/`COMMIT`/`ROLLBACK` — covering both `organise` and `adopt.ts`) and `registerFolder()` (`packages/core/src/library-register.ts`).
   - Captures `beforePlayable = playableFileCount(app, titleId)` before writing `files` rows (tracking both `plan.title_id` and any destination reassigned on conflict).
   - After writing rows and before `COMMIT`, if `beforePlayable === 0 && playableFileCount(app, titleId) > 0`, upserts into `collection_arrival_queue` (incrementing `generation` on conflict and updating `last_enqueued_at`, preserving `first_enqueued_at`).
   - Emits `app.events.emit("internal:library-arrival", titleId)` **only after `COMMIT`**. Because it uses a dedicated internal event name (not `"event"`), it is never forwarded to SSE (`packages/server/src/http.ts`).
   - `restoreRemoved()` never calls `recordPlayableArrivalTx()`.
2. **Non-lossy batching & anchored debounce:**
   - Never truncates or drops queued titles (handles 500-folder bulk registrations safely).
   - Debounces with `ARRIVAL_DEBOUNCE_MS = 60_000`, with a `5 * 60_000 ms` max-wait anchored to `MIN(first_enqueued_at)` so continuous imports flush periodically.
   - Processes up to `ARRIVAL_BATCH_SIZE = 50` rows per run (`ORDER BY first_enqueued_at ASC, title_id ASC`), capturing each item's `(title_id, generation)`.
   - Both the debounced trigger and manual `collections.organize` serialize behind one in-flight promise (`organizing`).
   - In `applyOrganizerPlan()`, committing mutations and running `DELETE FROM collection_arrival_queue WHERE title_id = ? AND generation = ?` happen in the **same SQL transaction**. If a title left and re-entered during inference (bumping its `generation`), its new generation stays queued automatically.
   - A `finally` block reschedules the debounce timer whenever rows remain in `collection_arrival_queue`.
3. **Cap, failure, restart & cursor durability:**
   - Checks `host.spendToday().reached` before calling the model. On cap exhaustion, unavailable model, truncated response, or invalid JSON, queued rows remain intact silently (no Inbox notice, no `CapReached` throw).
   - On server startup, if `collection_arrival_queue` is non-empty, schedules the debounce timer. A lightweight daily catch-up job (`collections-catchup`, `daily 04:45`) flushes pending rows after the daily cap resets and returns a quiet deferred summary when capped.
   - Manual `collections.organize` advances a persistent continuation cursor (`kv` key `collections.organize_cursor`) over deterministic `titles.id` ordering (wrapping around to start when reaching the end) so repeated clicks cover large libraries completely. Each prompt stays bounded (`<= 24_000` chars, sampling member titles per mutable collection).
4. **Explicit async disposer:**
   - `registerCollections(app, jobs, host)` returns `stopCollections(): Promise<void>`, which sets `stopping = true`, removes the `"internal:library-arrival"` listener, clears debounce timers, aborts any in-flight model call via `AbortController`, and awaits the active `organizing` promise.
   - `packages/server/src/main.ts` awaits `stopCollections()` during shutdown **before** `host.dispose()` and `app.close()`.

## 5. Memory context & chat integration

### 5.1 System prompt injection (`packages/server/src/agent/prompt.ts`)

Injected in `systemPrompt()` immediately after `# What you have learned about this setup (notes/library.md)` — **never** automatically injected into `mcpSystemPrompt()` (note: `reelix_ask` sessions can still invoke `collections_list`/`collections_get` via their tools; see §6.4).

- Entire collection-derived block is built by `collectionsPromptSummary(app)`: redacted via `app.redact(...)` and **wrapped in `markOutside("owner's collections", ...)`**. Trusted instructions live outside the `markOutside` block.
- Ordered by `updated_at DESC`, up to `30` collections; total output including `markOutside` delimiters and overflow line (`…(N more collections; call collections_list)`) is strictly capped at `COLLECTIONS_PROMPT_CAP = 3_000` chars. Each note excerpt is truncated to `120` chars on one line; up to `5` representative members are listed with `[missing]` markers.
- `packages/server/src/agent/host.ts` listens for `{ type: "collections" }` on `app.events` and sets `rt.stale = true` on cached non-MCP sessions so open conversations reload updated collection memory on their next turn.

Concise agent rules added under `# Rules learned the hard way` (outside the `markOutside` block):
- Collections are living memory shared with the owner: use `collections_*` tools; call `title_find` first for unowned TMDB titles.
- Respect `[locked]` collections: do not modify them unless the owner explicitly names that collection and asks for the change (pass `force: true`).
- For movie nights from a collection, call `film_night_plan` with `collection_id`.
- When discussing a specific collection, call `show` with `kind="collection"` and its `id`.

### 5.2 Chat rich card (`packages/server/src/agent/tools.ts`, `ChatCard.tsx`)

Extend the `show` tool's `kind` union with `Type.Literal("collection")`:
- Validates `p.id` is a non-empty string; calls `getCollectionCardSnapshot(tc.app, p.id)` (`not_found` if absent), emitting a **bounded snapshot** (`{ kind: "collection", collection }`, with metadata, counts, cover poster paths, and at most `12` preview items — never unbounded full lists in tool results or SSE buffers).
- New `packages/web/src/components/cards/CollectionCard.tsx` rendered by `ChatCard.tsx`:
  - Fetches live updates via `useQuery(["collection-detail", id])` when mounted (falling back to the bounded snapshot for fast paint or deleted state).
  - Reuses the shared collage cover component and singular `/api/poster` URL helper (`posterUrl()` in `packages/web/src/lib/utils.ts`).
  - Respects `readOnly` and `canReply`: hides **Fill missing** (or disables action) when `readOnly` or `!canReply`, while keeping the **Open collection** link (`/library/collections/:id`) available.

## 6. Cross-feature integrations

### 6.1 Weekly Curator (`packages/core/src/curator.ts`, `CollectionTab.tsx`, `RemoveDialog.tsx`)

1. **New finding kind: `user_collection_gap`**
   - Stable key format: **`user_collection:<title_id>`** (does not break if the primary collection shifts or is deleted).
   - Eligibility:
     - Title belongs to at least one collection, has `playable_file_count = 0`, is not `local:*`, and has no whole-show follow (**active or paused**, matching `seasonGaps()`).
     - Release check uses the new `titles.release_date` column:
       - `movie`: require positive release evidence (`release_date <= today`, or legacy row with `release_date IS NULL AND year < currentYear`; never guess current-year movies without an exact date).
       - `tv`: require at least one non-special season (`season_number > 0`) with `air_date < today`.
   - **Dismissal-aware deterministic primary selection & deduplication:**
     - Filter out any collection with an active `dismiss:user_collection:<collection_id>` row **before** selecting the primary collection ordered by `(locked DESC, created_at ASC, id ASC)`.
     - Store `primary: { id, name }` and `also_in: { id, name }[]` inside `facts`.
     - If a single-item dismissal is given (`collection.dismiss` on `user_collection:<title_id>` without `scope`), it follows the `title_id` globally across user collections.
     - Reconcile and close (`state = 'done'`) any existing open TMDB `collection_gap` or `maker_gap` row matching an active `user_collection_gap` `title_id` (even when TMDB is incomplete during a refresh).
   - **Full Curator branch coverage:** update `worked()`, `scopeOf()`, `settleFindings()`, `promptCandidates()`, `candidateLine()`, `findingText()`, `collection.findings` `kind` input union, `curatorLook()` (rechecking `curatorPlaces()` and candidate eligibility before marking picks `shown`), `collection.restore()` (validating title is still missing and has at least one non-dismissed eligible collection membership), `CollectionTab.tsx` (poster, fact line, buttons, dismissal label, scope menu), and `types.ts`.
   - Wrap the Curator candidate block with `markOutside` (already done; ensure `user_collection_gap` lines pass through the same block).

2. **Cull protection & proactive closing**
   - Extend `CullRefusal` with `"in_collection"` (in both `packages/core/src/curator.ts` and `packages/web/src/lib/types.ts`).
   - Add a 7th test inside `cullTests()`:
     ```ts
     if (app.db.prepare("SELECT 1 FROM collection_items WHERE title_id = ? LIMIT 1").get(row.id)) {
       return { refused: "in_collection" };
     }
     ```
   - **Proactive closing:** whenever a title is added to any collection (`createCollection`, `addCollectionItems`, `applyOrganizerPlan`) and inside `settleFindings()`, close any open `cull:<title_id>` row with `state = 'done'`, `closed_at = now`, and `facts.closed = "in_collection"`.
   - In `requireCull()`: if `f.state === 'done'` and `facts.closed === 'in_collection'` (or live `collection_items` contains `title_id`), throw `ReelixError("cull_in_collection", ...)` consistently instead of generic `invalid_input`.
   - Update `CULL_REFUSALS` in `packages/web/src/components/media/RemoveDialog.tsx` and add `collection.refused.in_collection` across all 4 locales.
   - Intentional direct owner removal (`library.remove` **without** `cull`) remains allowed and leaves the title in its collections as `in_library: false`.

### 6.2 Recommendations ("For you", `packages/core/src/trends.ts`)

- Add `collectionsTasteText(app: Reelix): string` (up to `25` collections ordered by `updated_at DESC`, hard-capped at `2_000` chars).
- Wrap the injected `Their collections:` block in `markOutside("owner's collections", ...)` inside `suggestionPrompt()`.
- Compute the collections component of `suggestionBasis(app, history)` by hashing the **exact deterministic `collectionsTasteText(app)` output** (so order, selection, notes, and member changes all invalidate the cache consistently).
- Use the same non-empty collections predicate inside `makeSuggestions()`'s `nothing_known` guard; retain the existing 10-minute retry window for `failed`/`no_model` states (documenting that collection edits immediately invalidate `ok` suggestions).

### 6.3 Film Night (`packages/core/src/film-night.ts`)

- Extend `film_night.plan` input with optional `collection_id?: string` and `include_watched?: boolean` (default `false`).
- Persist `collection_id`, resolved `collection_name`, and `include_watched` through `checkLimits()` into `limits_json` (no extra table column).
- Extend `PoolFilm.source` with `"collection"`.
- In `filmCandidates(app, limits, seeds)`:
  - When `limits.collection_id` is set, require the collection exists (`not_found`), restrict candidates **strictly** to that collection's members (no `discover` / `recommended` / `trending`).
  - Evaluate every member against `left_out`:
    - `kind !== "movie"` → `left_out["not a film"]`.
    - `tmdb_id === null` (`local:*`) → `left_out["local title (no TMDB id)"]`.
    - Watched (when `!include_watched`) → `left_out["already watched"]`. (Note: existing `watchHistory()` caps history at 3 users / 60 movies per user / 80 combined titles; older plays may be absent.)
    - `max_minutes` / `exclude_genres` limits continue to apply (fetching TMDB details when missing).
    - Both owned and unowned TMDB movies are eligible; existing `availability()` semantics retain `"unknown"` and drop only `"no"`.
    - If fewer than `3` eligible movies remain, throw `ReelixError("too_few_candidates", ...)` with the `left_out` summary so the agent explains clearly instead of failing mid-propose.
- **Strict scope enforcement in `film_night.propose`:** when `limits.collection_id` is set, **every** pick — even with `by_owner: true` — must currently belong to that collection and pass film eligibility (live DB check against `collection_items`).

### 6.4 MCP Server read-only access (`packages/core/src/mcp.ts`, `packages/server/src/mcp.ts`, `packages/server/src/agent/mcp-tools.ts`)

- **Explicit disclosure policy:** read-only MCP clients granted access to Reelix may read collection names, notes, ordered member lists, ownership status, and per-item notes (parallel to how `reelix_ask` already shares `notes/preferences.md`). `redactDeep()` calls `app.redact()`, which scrubs configured secrets — **not** arbitrary personal prose or unrecognized paths. `mcpSystemPrompt()` omits automatic collection context to keep ask prompts minimal, though `reelix_ask` agents may still call `collections_list` / `collections_get` explicitly.
- Add **only** `"collections.list"` and `"collections.get"` to `MCP_READ_OPERATIONS` in `packages/core/src/mcp.ts` (inherited by `MCP_SESSION_OPERATIONS`). All mutating and `organize` operations stay strictly forbidden for `mcp:*`.
- Define shared strict field projections in `packages/core/src/mcp.ts` used by **both** `packages/server/src/mcp.ts` and `packages/server/src/agent/mcp-tools.ts`, always passed through `redactDeep(app, ...)`:
  - `collectionsListAnswer(list, query?)`: `{ collections: [{ id, name, notes, locked, item_count, owned_count, missing_count, updated_at }] }`.
  - `collectionDetailAnswer(detail)`: `{ id, name, notes, locked, total_items, owned_count, missing_count, limit, offset, updated_at, items: [{ position, title_id, kind, media_class, name, original_name, year, in_library, file_count, note }] }`.
  - **Excluded:** `exclusions`, disk paths (`source`/`dest`), `cover_title_id`, `added_by`/`note_by` provenance.
- Expose `reelix_collections` / `reelix_collection` on `POST /mcp` and `collections_list` / `collections_get` in `buildMcpTools()`. Update exact tool-list assertions in `packages/server/test/mcp.test.ts`.

## 7. Web UI, routing, i18n & memory budget

### 7.1 Library screen tabs (`packages/web/src/screens/LibraryScreen.tsx`)

- Tab order: `all | movie | show | anime | following | collections | curator`
  - `en`: `All | Films | Shows | Anime | Following | Collections | Curator`
  - `zh`: `全部 | 电影 | 剧集 | 动画 | 追更中 | 合集 | 整理`
  - `fr`: `Tous | Films | Séries | Anime | Suivis | Collections | Curation`
  - `ru`: `Все | Фильмы | Сериалы | Аниме | Отслеживаемые | Подборки | Куратор`
- Normalize `rawTab === "collection"` to `"curator"` **before** passing `value` to `<Tabs>`, rendering `<CollectionTab />`, and deciding whether to show the search input `q`. Preserve `q` and existing links such as `ProgrammeScreen.tsx` (`/library?tab=collection`).
- Extract the shared poster card (`MediaCard`) out of `LibraryScreen.tsx` into `packages/web/src/components/media/MediaCard.tsx` (and shared collage component `CollectionCover.tsx`) for reuse in `CollectionDetailScreen` and `CollectionCard`.

### 7.2 `CollectionsTab.tsx` (`packages/web/src/components/media/CollectionsTab.tsx`)

- Top action bar: **New collection** dialog + **Organize with AI** button (calls `collections.organize`, spinner + summary toast).
- Responsive card grid with `CollectionCover` (pinned `cover_title_id` poster or 2×2 collage handling 0/1/2/3/4+ members gracefully), name, `owned / total` pill, lock icon, 2-line note excerpt.

### 7.3 `CollectionDetailScreen.tsx` (`packages/web/src/screens/CollectionDetailScreen.tsx`)

Lazy-loaded in `packages/web/src/app/router.tsx` at `library/collections/:id`.

- Header: editable name & notes, `Locked` toggle, cover picker (Auto 2×2 vs member poster), **Ask assistant**, **Organize with AI**, **Fill missing** (when `missing_count > 0`), **Delete collection** confirm dialog.
- Toolbar: View toggle (**Poster wall** / **Ordered list**), Sort (**Custom order** / **Year** / **Name**), Filter (**All** / **In library** / **Missing**), **Add title** modal (local library filter + debounced `title.find`).
- Reordering (drag-and-drop + keyboard/mobile Move Up / Move Down) is **enabled only when Sort = `Custom order` AND Filter = `All`** (preventing partial-subset permutation mismatches).

### 7.4 Title page (`packages/web/src/screens/TitleScreen.tsx`)

- **Collections** chip row linking to `/library/collections/:id`, plus **+ Add to collection** popover/dialog with checkboxes and inline quick-create.

### 7.5 SSE & reconnect (`packages/web/src/lib/events.tsx`, `packages/web/src/lib/types.ts`)

- Extend `AppEvent` in `packages/web/src/lib/types.ts` with `{ type: "collections"; id?: string }`.
- Add `"collections"` and `"collection-detail"` to `TITLE_VIEWS` so reconnect and language switches refresh them automatically.
- Inside `AppEvents`'s existing 150 ms coalesced invalidator, use **`queueInvalidate`**:
  ```ts
  case "collections":
    queueInvalidate(["collections"]);
    queueInvalidate(e.id ? ["collection-detail", e.id] : ["collection-detail"]);
    queueInvalidate(["collection"]);
    queueInvalidate(["title"]);
    queueInvalidate(["suggestions"]);
    break;
  ```
- Also call `queueInvalidate(["collections"])` / `queueInvalidate(["collection-detail"])` when `download` transitions to `"filed"`.

### 7.6 i18n

Audit and update all four locales (`en`, `zh`, `fr`, `ru`):
- Update stale Curator terminology across `library.json` (tabs, `collection.*`, `programme.collection*`, scopes, prompts, `collection.refused.in_collection`, `collection.facts.userCollection`, `collection.scopes.user_collection`).
- Add `collections.*` UI strings in `library.json` and `cards.collection.*` in `chat.json`.
- Verify parity, plurals, and placeholders with `npm -w @reelix/web run check`.

### 7.7 Performance & memory budget (`< 3 GB` target)

- `files_title_kind` index eliminates full table scans in `collections.list` and `applyOrganizerPlan()`.
- `collections.get` paginates (`limit` default 200 / max 500); `show(kind="collection")` emits a bounded snapshot (≤ 12 preview items).
- `CollectionDetailScreen` is route-level `React.lazy()`.
- Prompt budgets are strictly capped (`3_000` chars in `prompt.ts`, `2_000` chars in `trends.ts`, `24_000` chars in organizer prompts).
- Organizer runs are debounced, serialized, capped (`MAX_NEW_PER_RUN = 10`, `MAX_ADDITIONS_PER_RUN = 100`), and gated by `spendToday().reached`.

## 8. Implementation phases

1. **Phase 1 — Core data, operations, guardrails & arrival hooks**
   - Migration #26 (`titles.release_date`, `files_title_kind`, `collections`, `collection_items`, `collection_exclusions`, `collection_arrival_queue`) in `packages/core/src/db.ts` + `dropRecentTables()` in `packages/core/test/helpers.ts`.
   - Persist `release_date` in `packages/core/src/clients/tmdb.ts` and `packages/core/src/titles.ts`.
   - `packages/core/src/collections.ts`, registered in `packages/core/src/ops/index.ts` before `sealCoreOperations()` and exported from `packages/core/src/index.ts`.
   - Atomic arrival hooks in `packages/core/src/organiser.ts` (`recordApplied` wrapped in transaction) and `packages/core/src/library-register.ts` (`registerFolder`); emit `{ type: "collections" }` on removal/restore in `packages/core/src/library.ts`.
   - Tests: `packages/core/test/collections.test.ts`.
2. **Phase 2 — Autonomous organizer, chat memory & cross-feature integrations**
   - `ModelRouter.complete()` returns `stopReason` (`packages/server/src/models.ts`).
   - `packages/server/src/collections.ts` (debounced runner, max-wait anchor, `04:45` catch-up job, continuation cursor, `collections.organize`, async `stopCollections()` disposer wired in `packages/server/src/main.ts`).
   - `prompt.ts`, `host.ts` (stale invalidation on `collections` event), `tools.ts` (`show` `kind="collection"`).
   - `curator.ts`, `trends.ts`, `film-night.ts`, `core/src/mcp.ts`, `server/src/mcp.ts`, `server/src/agent/mcp-tools.ts`.
   - Server & integration tests + updated `packages/server/test/mcp.test.ts` exact tool lists.
3. **Phase 3 — Web UI, i18n, docs & E2E**
   - `MediaCard.tsx`, `CollectionCover.tsx`, `CollectionsTab.tsx`, `CollectionDetailScreen.tsx`, `CollectionCard.tsx`, `LibraryScreen.tsx`, `TitleScreen.tsx`, `CollectionTab.tsx`, `RemoveDialog.tsx`, `ChatCard.tsx`, `router.tsx`, `events.tsx`, `api.ts`, `types.ts`.
   - 4-language locales + doc sync ([api.md](api.md), [mcp-server.md](mcp-server.md), [collection-curator.md](collection-curator.md), [film-night.md](film-night.md), [trends.md](trends.md), [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md)).
   - Full `typecheck`, `check-locales`, web build, sequential tests, and E2E verification.

## 9. Test matrix

| Area | Key cases to cover |
| --- | --- |
| Registration & migration | Fresh `new Reelix(...)` registers all 8 core `collections.*` ops before sealing; Migration #26 replays idempotently; `EXPLAIN QUERY PLAN` confirms `files_title_kind` index usage. |
| Schema & CRUD | Unicode `name_key` collisions (`Été`/`été`, `Мир`/`мир`); FK cascades; `cover_title_id` validation & reset on remove; dense `position` compaction; exact permutation validation; pagination (`limit`/`offset`); transactional delete. |
| Ownership & lifecycle | Subtitle-only & folder-only titles report `in_library: false`; unowned TMDB resolution via `fetchTitle`; fabricated TMDB & absent `local:*` throw `not_found`; `library.remove` preserves membership (`in_library: false`); partial removal keeps `in_library: true`; `restoreRemoved` restores without enqueueing arrival. |
| Auth & guardrails | Default-deny matrix for `owner:*`, `agent:*` (with/without `force: true`), `job:*`, `plugin:*`, `mcp:*`; `applyOrganizerPlan` enforces locks, exclusions, `'owner'`/`'chat'` note preservation, separate `eligibleOwnedIds`, live revalidation, `>= 2` owned titles for new collections, `MAX_NEW_PER_RUN` / `MAX_ADDITIONS_PER_RUN`, and rejects `stopReason === "length"`. |
| Arrival queue & shutdown | Atomic rollback discards arrival on failure; 500-folder import loses zero rows; second TV episode skipped; generation mismatch preserves re-queued item; max-wait anchored to `MIN(first_enqueued_at)`; cap hit leaves queue silently; cursor wraps across manual passes; `stopCollections()` drains in-flight work before DB close. |
| Prompts & Chat | `markOutside` wraps complete collection blocks in Chat, Trends, Curator, and Organizer; `systemPrompt()` stays within `3_000` chars; `host.ts` marks non-MCP threads stale on edit; `show(kind="collection")` emits ≤ 12 preview items. |
| Curator | Exact `release_date` gating (no guessing current-year films); paused whole-show follows respected; dismissal-aware deterministic primary selection; `user_collection:<title_id>` closes duplicate open TMDB `collection_gap`/`maker_gap`; `collection.restore` validates eligibility; proactive cull closing sets `facts.closed = "in_collection"` and `requireCull` returns `cull_in_collection`. |
| Trends & Film Night | `suggestionBasis` hashes deterministic `collectionsTasteText`; `film_night.plan` persists `collection_id`/`collection_name`/`include_watched` through `checkLimits`; `film_night.propose` rejects non-members even with `by_owner: true`; local/non-film/watched counted separately; `< 3` eligible throws `too_few_candidates`. |
| MCP | Shared projections + `redactDeep`; exact keys tested on both `/mcp` and `buildMcpTools`; omits `exclusions`, paths, and provenance; all mutating ops denied for `mcp:*`; existing exact tool-list assertions updated in `mcp.test.ts`. |
| Web UI & routing | `?tab=collection` and `?tab=curator` both load Curator with `q` preserved; `?tab=collections` loads Collections; `/library/collections/:id` loads detail; reorder disabled while filtered or non-custom sort; `CollectionCard` respects `readOnly`; `check-locales.mjs` passes across `en`/`fr`/`ru`/`zh`; E2E flow. |

## 10. Changed after review (2026-12-25)

Revised from [Design review: Collections (Astra 6.3)](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3Ae0f3f8f5-1136-4ba0-b9ef-d9497caa0608%3Adelegate-task%3Acollections-design-review-astra-1) (2 blockers, 9 high, 10 medium, 4 low):

- **Registration & auth (B1, B2, M3):** explicit import of `../collections.ts` in `packages/core/src/ops/index.ts` before `sealCoreOperations()`; complete default-deny actor matrix covering `job:*`, `plugin:*`, `agent:cli`, `agent:socket`, `mcp:*`; narrow internal `applyOrganizerPlan()`; single `'owner' | 'chat' | 'auto'` attribution enum; honest documentation of `force: true` as a soft interactive guardrail.
- **Ownership & arrival durability (H1, H2, H3, M8):** separated `recorded_in_library`, `playable_file_count`, and `on_disk_ready`; added `collection_arrival_queue` with `generation` and `first_enqueued_at`; wrapped `recordApplied()` in a SQL transaction and emitted `"internal:library-arrival"` post-commit (excluded from SSE); anchored max-wait, continuation cursor for manual passes, quiet cap deferral, and async `stopCollections()` disposer wired into `main.ts`.
- **AI safety & prompt hygiene (H4, H5, M10):** split `eligibleOwnedIds` vs `mutableCollectionIds`; live transaction-time revalidation; exposed `stopReason` in `ModelRouter.complete()` to reject truncated output; wrapped complete collection data blocks in `markOutside()` across Chat, Trends, Curator, and Organizer; fingerprinted exact `collectionsTasteText()` in `suggestionBasis()` and marked open non-MCP chat threads stale on collection edits.
- **Curator, Film Night & MCP (H6, H7, H8, H9, M4, M5, M6, L4):** stable `user_collection:<title_id>` key, dismissal-before-primary selection, reconciliation of open duplicate TMDB gaps, `titles.release_date` column, paused follow parity, proactive cull closing (`cull_in_collection` + `RemoveDialog`), `checkLimits()` persistence and `by_owner` scoping in Film Night, `< 3` `too_few_candidates` handling, explicit MCP disclosure policy, and shared projections.
- **Schema, performance & UI (M1, M2, M7, M9, L1, L2, L3):** Unicode `name_key`, foreign keys with `ON DELETE CASCADE`, `files_title_kind` index, pagination on `collections.get`, bounded `show` card snapshot, `queueInvalidate` & `TITLE_VIEWS` fixes, shared `MediaCard`/`CollectionCover`, filtered reorder guard, and full 4-locale Curator copy audit.

## Implementation status

Built on 2026-12-25 (Phases 1–3):

- **Core (`packages/core/src/collections.ts`, `db.ts`, `ops/index.ts`, `index.ts`, `clients/tmdb.ts`, `titles.ts`, `organiser.ts`, `library-register.ts`, `library.ts`):** Migration #26 (`titles.release_date`, `files_title_kind`, `collections`, `collection_items`, `collection_exclusions`, `collection_arrival_queue`), 8 core operations registered before `sealCoreOperations()`, Unicode `name_key`, FK cascades, default-deny authorization matrix, narrow additive `applyOrganizerPlan()`, atomic arrival queue with `generation` acknowledgement, `collectionsPromptSummary()` (`markOutside`-wrapped, `<= 3_000` chars), and deterministic `collectionsTasteText()` (`<= 2_000` chars).
- **Server & AI (`packages/server/src/collections.ts`, `models.ts`, `main.ts`, `agent/prompt.ts`, `agent/host.ts`, `agent/tools.ts`):** `stopReason` exposed on `ModelRouter.complete()`, 60 s debounced arrival organizer (5 min max-wait anchored to `MIN(first_enqueued_at)`), `daily 04:45` silent catch-up job, continuation-cursor `collections.organize`, async `stopCollections()` disposer before `host.dispose()` and `app.close()`, `systemPrompt()` injection, stale session refresh on `collections` event for non-MCP threads, and bounded `show(kind="collection")` card snapshot.
- **Integrations:** `curator.ts` (`user_collection_gap`, release-date gating, paused-follow parity, dismissal-aware primary selection, duplicate TMDB gap closing, `collection.restore` checks, proactive cull closing & `cull_in_collection`), `trends.ts` (`markOutside`-wrapped taste prompt, deterministic `suggestionBasis`, `nothing_known` bypass), `film-night.ts` (`collection_id`/`collection_name`/`include_watched` persisted through `checkLimits()`, strict live membership check even with `by_owner: true`, `too_few_candidates`), and `mcp.ts` / `server/src/mcp.ts` / `agent/mcp-tools.ts` (shared read-only allowlisted projections with `redactDeep`).
- **Web UI & i18n (`packages/web/src`):** `MediaCard.tsx`, `CollectionCover.tsx`, `CollectionsTab.tsx`, `CollectionDetailScreen.tsx` (`/library/collections/:id`), `CollectionCard.tsx`, `LibraryScreen.tsx` (`Collections` + `Curator` tabs, `?tab=collection` alias preserved), `TitleScreen.tsx`, `CollectionTab.tsx`, `RemoveDialog.tsx`, `ChatCard.tsx`, `router.tsx`, `events.tsx`, `api.ts`, `types.ts`, and 4-language locales (`en`, `zh`, `fr`, `ru`).

## Updated 2026-12-26: Shelf | Collections and invisible gaps

See [ui-rearchitecture.md](ui-rearchitecture.md) §2.3, §3.3, §4.2 and [ui-redesign-opus.md](ui-redesign-opus.md) §5.5.

- The Library has two levels: **Shelf | Collections** (`/library?view=collections`), with the media-type pills, sort and search only under Shelf. `?tab=collections` redirects to `?view=collections`; the old Curator tab (`?tab=collection`, `?tab=curator`) redirects to `/discover#complete`; `?tab=following` to `/following`.
- **Collection Detail** folds released gaps into its subtitle: "7 of 10 in library · ● 2 released missing" (a button that selects the *Released missing* filter and scrolls to the grid), a tri-segment progress bar, and **one** *Fill missing* button whose count is the open `user_collection_gap` rows for this collection (an ID-only chat prompt: "Find the released missing titles in collection {id}."). The ⋯ menu holds Ask, Change cover, Lock, **Mute gap reminders here** (`collection.dismiss { key, scope: true, collection_id }`, the explicit secondary-collection scope) and Delete. A muted collection shows a dashed "Gap reminders muted · Undo" chip; undo is `collection.restore` on `dismiss:user_collection:<id>`.
- Missing posters are dimmed with a dashed frame; under each, the curator's one-line reason, Find and Not interested (this title only), all hidden while muted.
- The **Collections** card shows "● n released missing" only while open `user_collection_gap` rows exist for it, "Gap reminders muted" when muted, otherwise "Complete" or "owned of total in library".
