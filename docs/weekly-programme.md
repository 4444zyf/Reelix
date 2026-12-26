# A weekly programme

Date: 2026-12-07
Status: **Superseded on 2026-12-26 by [ui-rearchitecture.md](ui-rearchitecture.md)** (Programme removal, §1 and §7). Agreed and built on 2026-12-08; kept as the historical record of what the weekly programme was.

> **Superseded.** The weekly programme is gone: no `/programme` page (old links redirect to `/library`), no weekly `programme` job, no `schedule.programme_day` / `schedule.programme_at`, no `programme.*` operations and no `programme` event. Its five parts now live where the owner already looks ([ui-rearchitecture.md](ui-rearchitecture.md) §2.1): **Arrived** → Library → Shelf, sorted *Recently added* with a 7-day "New" badge; **Next week** → Following → *Upcoming · next 7 days*; **One for you** → Discover → *For you* Spotlight; **Leaving the trash** → the title page's banner and a nightly Inbox notice with per-file and bulk Restore; **The house** → Downloads' free space and Settings → Overview → Storage. Historical Inbox items keep their summary and body; their "Open programme" button is removed. Everything below describes the retired feature.

Related: design §5.9 (nightly tidy-up and morning summary), §4.5 (background work, spending), §7.4 (Telegram); [trends.md](trends.md) §2 (suggestions); [web-app.md](web-app.md) (notifications); [ui-themes.md](ui-themes.md); [collection-curator.md](collection-curator.md) §7.1.

## 1. What it is

The morning summary is a maintenance report: backed up, two indexers failing. It is useful and nobody looks forward to it.

Once a week, on the day and at the time the owner chooses (Sunday 09:00 unless changed), Reelix makes a short magazine page:

1. **Arrived**: what came into the library this week.
2. **Next week**: what airs from the followed shows.
3. **One for you**: a single title the agent thinks the owner will love, and why.
4. **Leaving the trash**: what will be deleted for good in the next seven days.
5. **The house**: disk space, and tracker accounts when the `sites` plugin is on.

Code gathers every fact and draws every factual line. One model call adds a headline, a short lead and the reason for the pick: commentary, set apart from the facts. The page is complete without it.

### What the owner sees

- **Web:** a page, `/programme`, with this week's issue and the earlier ones. It opens from the Inbox item, from the notification, and from a line at the top of the Library (§6).
- **Inbox:** one item per issue, with the headline as its title and the lead as its summary (§6.2).
- **Telegram:** one message: the pick's poster, the headline, the lead and up to eight fact lines.
- **Phone (push):** one notification with the headline; a tap opens the page.
- **Chat:** "what's on this week?" is answered from the same issue (`programme_show`).

## 2. What exists today

| Piece | Where | Note |
| --- | --- | --- |
| The nightly job and its summary | `packages/server/src/nightly.ts` (`registerNightly`) | Scheduled `daily <schedule.nightly_at>` (03:30). One Inbox item of kind `summary` every night, `payload.urgent` when something is wrong or waiting |
| The scheduler | `packages/server/src/jobs.ts` (`JobRunner.schedule`, `nextRunAt`) | Knows `daily HH:MM` and `every Nm`. There is no weekly form |
| Settings for it | `schedule.nightly_at`, `schedule.timezone` in `packages/core/src/config.ts`; the limits and schedule card in `packages/web/src/screens/SettingsScreen.tsx` | |
| What reaches the owner's devices | `packages/core/src/notify.ts` (`NotificationDispatcher`, `noticeFor`), `inbox.ts` (`inboxNeedsOwner`, `addInbox`); plugins `telegram` and `push` | |
| Arrivals | `downloads.filed_at`, `downloads.title_id`, `downloads.size`; `file_episodes` | |
| Next week | `follow_episodes.air_date` of active follows (`follows.ts`, refreshed daily at 05:00 by `follow_refresh`) | |
| The pick | `trends.ts` (`readSuggestions`, `suggestionsStale`, `watchHistory`), `cache/suggestions.json`; `packages/server/src/suggestions.ts` (`refreshSuggestions`) | Up to 8 TMDB titles, each with a reason, already chosen for this owner |
| The trash | `removed` (`trash_path`, `expires_at`), `listRemoved`, `library.restore` | |
| Disk | `freeSpace`, `downloaderFreeSpace` | |
| Tracker accounts | `plugins/sites`; its count of sites that need the owner, set with `ctx.screen.badge` and kept by Reelix (`packages/server/src/plugins/manager.ts`) | |
| One model call outside a conversation | `ModelRouter.complete(role, system, user, { scope })` in `packages/server/src/models.ts` | No tools. Records the cost; does not check the background caps |
| Posters | `GET /api/poster`, kept in `cache/posters` (`packages/server/src/http.ts`) | |
| Themes | `themes/*/theme.css`; recipes `.display`, `.feature`, `.surface-card`, `font-prose` in `packages/web/src/styles/global.css` | |

Where the code differs from the documents, or limits this design:

- **Every morning's summary goes to every notifier.** Design §5.9 says "if anything needs the owner"; `inboxNeedsOwner` passes anything that is not a `notice`, and `payload.urgent` only raises the priority.
- **A notice is built one way for every item** (`noticeFor`): its text is the item's summary when it has one, else its body; an item of kind `summary` with no buttons is offered a typed reply; its path is `/inbox?item=<id>`. The Telegram plugin sends the title and that text, and no link.
- **`addInbox` only looks for a duplicate among open items.** A dismissed item does not stop a second one with the same key.
- **`JobRunner.schedule` changes a job's schedule but keeps its old next run.** A new time takes effect only after the old one has passed. This is true of `schedule.nightly_at` today.
- **`schedule.timezone` is in the settings form and the config, and no code reads it.** `nextRunAt` uses the server's own clock, and so does the programme.

## 3. An issue

### 3.1 One key, one window

- An issue's **key** is the date of the programme day it belongs to: the most recent programme day at or before the time the run was **due**, "2026-12-06". It is the row's id. The job's run carries its due time (`job_runs.due_at`), so a run that starts a week late (the NAS was off) still makes the issue it was for; `programme.make` and a run started by hand use the present time.
- Its **week** is the seven days ending at the programme time on that date. **Next week** is the seven days after. Both come from the key, not from when the job happened to run, so a late run and a remake see the same week.
- There is at most one issue per key, and no issue is made when its key is less than seven days after the last issue's (the owner moved the day).

### 3.2 Facts, gathered and drawn by code

| Part | Facts | From |
| --- | --- | --- |
| Arrived | Titles with a download filed in the week: id, name, year, poster, kind; for a show, the episodes filed. At most 30 titles; the rest as a count. A download with no title is listed by its name | `downloads`, `file_episodes` |
| Next week | Episodes of active follows with an air date in the next week: show, season, episode, date | `follow_episodes` |
| One for you | Up to 8 candidates: the kept "For you" list, less what is now in the library, what was watched, and the picks of the last 8 issues | `readSuggestions`, `watchHistory`, `programmes` |
| Leaving the trash | Entries whose `expires_at` falls in the next week: title, size, date | `removed` |
| The house | Free space now and its change since the last issue; **bytes downloaded** in the week (the sum of `downloads.size` of what was filed: what was fetched, not the space the library gained); the trash's size; open Inbox questions | `freeSpace`, `downloads`, `inbox` |
| Tracker accounts | The `sites` plugin's count, when the plugin is on: "Tracker accounts: 1 needs you" or "nothing needs you", linked to its screen | the screen's count |
| Collection | §3.4: findings the collection curator showed since the previous issue | `curator_findings` |

A part with no facts is left out. The house part does not repeat the nightly job's results (backups, the trash emptied): those stay in the nightly's own Inbox item (§5).

**The pick's candidates** follow the suggestions' own rule, not a second one: when `suggestionsStale` says the kept list is stale (older than a day, another language, other notes or titles), the job asks for a new one through `refreshSuggestions`, under the suggestions' own scope and limit. That is their model call, not the programme's. With no usable list, the issue has no pick.

**Tracker accounts need no plugin contract.** Reelix already holds the number. The job reads the `sites` screen's count directly; a general rule for plugin screens waits for a second screen that needs one.

### 3.3 Commentary, written by one model call

**What the model is given, and nothing else:**

- the owner's notes (the first 4,000 characters);
- Arrived: each title's id, name, year and kind;
- Next week: each show's id and name, and the weekday;
- the candidates: id, name, year, TMDB's overview, and the reason "For you" already wrote.

No sizes, counts, dates or episode numbers. No trash, disk, tracker or collection lines. No paths, release names or user names. A download with no title is not sent.

**What it writes** (role `background`, no tools, JSON only):

```json
{ "headline": "…", "lead": "…", "pick": { "id": "tv:95396", "why": "…" } }
```

| Field | What it is | Limit |
| --- | --- | --- |
| `headline` | The issue's title | 80 characters |
| `lead` | The week in a few sentences | 600 characters |
| `pick.id` | One of the candidate ids | must be one it was given |
| `pick.why` | Why this owner may love it | 500 characters |

**What code checks:**

1. **Titles by id.** A title is written as its id in braces (`{movie:872585}`); code puts in the name and a link. An id that was not given makes the field invalid.
2. **No digits** outside those braces: figures belong to the code-drawn lines.
3. **The pick** is a candidate id, as in `parseSuggestions`.
4. Lengths; plain text, never rendered as Markdown or HTML.

An invalid field is dropped: a plain headline ("Programme: the week of 29 November", the week's first day), no lead, or, for the pick, the first candidate with the reason "For you" already wrote for it. A valid pick whose why fails the checks keeps the pick, with the reason "For you" wrote.

**What code cannot check.** These checks cover references and form, not truth. "The director's final film" or "the best season yet" passes all four. So the model's words are **commentary**, and the design keeps them where a wrong sentence costs little:

- they appear in three places only (headline, lead, the pick's why), in the prose face, as the agent's voice;
- every fact (what arrived, which episode, when, how big) is a line drawn by code beside them, and there is no model sentence inside a list;
- they change nothing: not which parts appear, not what a button does.

**Without a model** (none set, a background cap reached, an answer that is not JSON): the issue is made from the facts, with the plain headline. The pick is then the first candidate with the reason "For you" wrote for it. The job checks the caps itself (`host.spendToday().reached`) before the call, since `complete` does not.

### 3.4 The collection's line

The same rule is written in [collection-curator.md](collection-curator.md) §7.1. It was built with the curator (2026-12-08), the second of the two.

- **What is counted:** findings whose `shown_at` is later than the previous issue was made (the last seven days for a first issue).
- **Where:** one line in the house part, "Collection: 3 new", linked to the tab; in the Telegram digest as one of its fact lines. Left out when the count is 0.
- **A quiet week stays quiet:** the line never makes an issue by itself. In a quiet issue it is on the page only.
- It is a count, drawn by code. The model is not given it.

### 3.5 A quiet week

- **Quiet means:** nothing arrived, nothing airs next week, nothing leaves the trash. This is decided before the suggestions are looked at: a pick alone does not make an issue, and no model is called for one.
- A quiet issue is recorded, as "A quiet week" with the house lines, so the page has no hole in its dates. **No Inbox item, no notification, no model call.**
- Some parts empty: they are left out.

## 4. Data, operations, the job

### 4.1 Data

```
programmes
  id TEXT PRIMARY KEY      -- the key of §3.1, "2026-12-06"
  number INTEGER           -- No. 1, 2, 3 …
  made_at TEXT
  language TEXT            -- the language the commentary was written in
  facts_json TEXT          -- §3.2, with title ids; no paths
  prose_json TEXT          -- §3.3 after the checks; null without a model
  model TEXT
  inbox_id TEXT            -- set once; an issue is announced once
  remade INTEGER           -- 0 or 1
```

- In the database, so the nightly backup keeps it. `cache/` is for what can be made again; an issue cannot, a week later.
- **26 issues are kept** (half a year). The job deletes older ones.
- Settings, with the nightly time in the same card and under the same Save: `schedule.programme_day` (`mon` … `sun`, or `off`; default `sun`) and `schedule.programme_at` (default `09:00`).

### 4.2 Operations

| Operation | Effect | Does |
| --- | --- | --- |
| `programme.show { id? }` | read; tool `programme_show` | One issue, the latest without an id: facts and commentary |
| `programme.list {}` | read | The kept issues: id, number, headline |
| `programme.make {}` | write | Make the issue for the current key. If it exists, remake it once: same key, same week, same number, new facts and commentary, **no second Inbox item and no second notification**. Refused when it was already remade. Asked while the job is making the same issue, it waits and answers with that issue, which is not its remake |

So a week costs at most two programme model calls.

### 4.3 The job

- `nextRunAt` gains a third form, `weekly <day> HH:MM`. The job `programme` is scheduled with it, and unscheduled when the day is `off`.
- **The day first, then its time.** `nextRunAt` settles the calendar day of a daily or weekly run and builds the local time on that day, so a clock change on another day never moves the hour (in New York, "Monday 02:30" worked out on the Sunday the clocks go forward is Monday 02:30). A time the day itself skips runs after the gap; a time it has twice runs at the first. All of this is on the server's own clock (§2).
- **A due run is queued with the time it was due, in the same step that moves the schedule on** (`JobRunner.tick`): a stop between the two loses neither the run nor its date.
- **Issues are made one at a time** (`makeProgramme`), and the database allows one Inbox item per issue (a unique index on `payload.programme`, migration 23): the job and `programme.make` together give one commentary, one item and one notification.
- **`JobRunner.schedule` works out the next run again when the schedule's text changes.** Without this a new day or time would wait for the old one to pass. The nightly time gains the same.
- `packages/core/src/programme.ts`: the facts, the prompt, the checks, the table. `packages/server/src/programme.ts`: the job and the model call.
- Steps, each safe to repeat after an interruption:
  1. Work out the key. An issue with this key that is already announced (`inbox_id` set) or quiet: stop.
  2. Gather the facts. Quiet (§3.5): save the row and stop.
  3. Candidates (§3.2); the cap check; one model call; the checks. Save the row. A row that already has its commentary is not written again.
  4. The pick's poster into `cache/posters`. The Inbox item, unless an item with this `payload.programme` exists in any state; then `inbox_id`.
  5. Delete issues beyond 26.
- A missed day (the NAS was off) runs at the next start, as every scheduled job does, for the key and week of the day it was due, even when a later programme day has passed since. If a later issue was made meanwhile, the missed one is not made after it.

## 5. The morning summary

The nightly job is not changed. It runs every night and **always** puts its summary in the Inbox, on the programme's day too, whether the programme is on, off, late or failed. Nothing about maintenance depends on a magazine.

What changes is **which summaries reach the owner's devices**, by one rule in `inboxNeedsOwner`, for every day of the week:

| Inbox item | Telegram and push |
| --- | --- |
| A nightly summary with problems or something waiting (`payload.urgent`) | Yes, as now |
| A quiet nightly summary | **No.** It stays in the Inbox, as design §5.9 intended |
| The programme (`payload.programme`) | Yes, once |

So the owner's phone gets problems when they happen and the programme once a week, and the Inbox still holds every night's record.

A day has one summary item (`dedupeKey` `summary:<date>`). When the nightly job runs twice in a day (its time was moved later) and the first summary was quiet and is still open, a second one **with a problem** takes its place in the same item and is sent, once. `addInbox` does this for any item with a `dedupeKey`: an open item that did not go to the owner's devices becomes the new one when the new one must go. A second quiet summary, or a second urgent one, changes nothing.

## 6. Where it shows

### 6.1 The page

`/programme` is the latest issue; `/programme/<id>` is one issue. Described here; mock-ups come from Stitch, in both themes, after this is agreed.

- **Masthead:** "Programme", the issue's number and date, in the theme's title face (`.display`: Fraunces in Marquee, Newsreader in Paper). Then the headline and the lead in the prose face (`.md`, the agent's writing in chat; there is no `font-prose` class), set like the agent's writing in chat.
- **Arrived:** a row of posters that scrolls sideways on a phone. A show's poster carries its episodes ("S02E05–06"). Each opens the title's page.
- **Next week:** a short list by day: "Tue 9 · Frieren S02E07".
- **One for you:** the one large block (`.feature`): the poster, the name and year, the why, and two buttons: **Find releases** (opens the title in Trends) and **Not for me** (opens the chat with the title, so the agent can write the reason into the notes, as "Ask about it" does under a suggestion).
- **Leaving the trash:** a list with sizes and dates, each with **Restore** (`library.restore`).
- **The house:** a few quiet lines in small type: free space and its change, downloaded this week, tracker accounts, the collection, what is waiting.
- **Earlier issues:** at the bottom, number, date and headline; previous and next at the top.
- **No issue yet:** what the programme is, when the first one comes, and **Make this week's now**.
- One column at a comfortable reading width; on a phone the same column. Token classes and existing recipes only; nothing is coloured by theme name. If a recipe is missing (a masthead rule, say), it is added as a token in both themes, by the rules in ui-themes.md.

### 6.2 Getting there

- **The Inbox item** (kind `summary`, `payload.programme`): the headline as its title, the lead as its summary, a button **Open the programme**.
- **A line at the top of the Library**, until the next issue: "This week's programme: <headline>". After the owner has opened the issue it shrinks to a small link.
- No entry in the main navigation (question 2).

### 6.3 Telegram and push: the programme's own notice

`noticeFor` builds a programme's notice by its own rule, since the general one would send only the lead and invite a reply:

- **Text:** the digest, built by code from the issue and kept as the item's body: the lead, then up to eight fact lines ("Arrived: 6 titles", "Tue: Frieren S02E07", "One for you: Arrival", "Leaving the trash from 11 Dec: 2 files, about 14 GB", "Tracker accounts: 1 needs you", "Collection: 3 new"). The episodes of next week take the lines the other parts leave.
- **Picture:** the pick's poster, where the notifier can send one.
- **No reply and no buttons** (`answer.kind` "none").
- **Path:** `/programme/<id>`, so a tap on the push notification opens the page.
- Not urgent. Sent once per issue; the dispatcher's usual single retry applies.

Telegram's message has no link (§2); the digest is written to be read on its own.

## 7. Security, privacy, spending

**Privacy.** The model gets the allowlist of §3.3. Telegram's servers get the digest: titles that arrived and that will air, and counts. The morning summary already sends download names there.

**Outside text.** Names and overviews from TMDB are marked as data (`markOutside`). Release names, which strangers write, are not sent. The call has no tools. A steered or mistaken answer can put a false sentence in the headline, the lead or the pick's why, and choose a poor pick among the eight candidates. It cannot alter a fact line or cause an action.

**Nothing changes on the NAS.** The job reads. The only actions on the page are the owner's own: Restore, Find releases.

**Spending.**
- One model call per issue, and one more for the single remake: at most two a week.
- The input is bounded: 30 arrivals, 8 candidates, the notes' first 4,000 characters.
- It is background work, recorded under `background`. The job checks the background caps before the call; at a cap the issue is made without commentary.
- A refresh of the suggestions, when they are stale, is theirs: scope `suggestions`, limit `limits.suggestions_daily_usd`.
- No new setting.

## 8. Four languages

- The page's headings, fact lines, buttons, dates and empty states: `packages/web/src/locales/{en,zh,fr,ru}`, built in the page from `facts_json`, so they follow a language change at once.
- The Inbox title, the digest, the plain headline, "A quiet week" and the job's name: `packages/core/locales/{en,zh,fr,ru}.json`.
- The two settings' labels: the web locales. The day names come from the browser's own `Intl` in the UI language.
- The commentary is written in the owner's language at the time (`LANGUAGE_NAMES`). An older issue keeps the language it was written in; its facts are shown in the current one.
- The name: Programme / 节目单 / Le programme / Программа.

## 9. Left out on purpose

- **Sections contributed by plugins.** The tracker line is the count Reelix already holds. A section seam is designed when a plugin needs to say more than a number.
- **Model sentences above the lists** ("arrived", "next week"). The first draft had them; they are the place where an unsupported claim would sit beside a fact.
- "What you watched this week". The facts exist (`watchHistory`), but it reads as being watched (question 7).
- More than one pick, and trailers or pictures beyond posters.
- Email, RSS, or a page that opens without signing in.
- Layouts chosen by the model. The model writes words; the page is ours.
- Downloading the pick by itself.
- Making `schedule.timezone` work. It is a fault of its own (§2) and should be fixed or removed apart from this.

## 10. Decisions

Agreed on 2026-12-08: every question answered with its recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | Default day and time | **Sunday 09:00**, changed in Settings; `off` turns it off. |
| 2 | Where in the web app | **A page**, reached from the Inbox item and a line at the top of the Library; no navigation entry. |
| 3 | Quiet morning summaries on the phone | **No**: they stay in the Inbox every day; problems and the programme are still sent (§5). |
| 4 | Issues kept | **26.** |
| 5 | The pick may also be on Trends | **Yes**; never a pick of the last 8 issues. |
| 6 | Telegram | **A digest**: poster, headline, lead, up to eight fact lines. |
| 7 | "What you watched" | **Not now.** |
| 8 | A spending limit of its own | **No**: at most two calls a week, under the background caps. |
| 9 | The model's commentary | **Kept**, confined to the headline, the lead and the pick's why. |
| 10 | The collection's line | **Yes**, with whichever of the two is built second: it arrives with the curator. |

## 11. Build order

1. `weekly <day> HH:MM` in `nextRunAt`, and `JobRunner.schedule` working out the next run when the text changes; tests. The two settings in the schedule card (four languages).
2. `programmes`, the key and window, the facts of §3.2, `programme.show`, `programme.list`, `programme.make`. Issues from facts alone. Tests: an ordinary week, a quiet week, a late run, a remake, a moved day.
3. The page at `/programme` from facts alone, in both themes and at phone width, after the Stitch mock-ups are chosen. Four languages.
4. The model call with its allowlist, the cap check and the four checks. Tests: an unknown id, a digit, a pick outside the candidates, an answer that is not JSON, no model, a cap reached. Tried with the real model in the demo.
5. The Inbox item and the programme's own notice (§6.3). Tests: interrupted between saving and announcing; a dismissed item and a remake; no reply offered. Checked in Telegram, where the length of a picture's text must be tried, and as a push notification.
6. The delivery rule of §5, if question 3 is agreed, with design §5.9 and web-app.md brought into line.
7. The line at the top of the Library.
8. The collection's line (§3.4), if the curator exists.
9. Design §5.9 and §7.1, README, website (four languages), a screenshot of the page.

## 12. Changed after review (2026-12-07)

- The nightly summary is always kept in the Inbox; only device delivery is gated, by one rule for every day.
- One key and one window per issue; a remake reuses them and announces nothing; steps are safe to repeat.
- A quiet week is decided before the suggestions are looked at.
- The programme has its own notice: the digest as text, no reply.
- The model's input is an allowlist without figures; its sentences above the lists are gone; what remains is described as commentary.
- The pick's candidates follow `suggestionsStale`. The caps are checked by the job. A changed schedule takes effect at once.
- "Bytes added" is named for what it is: bytes downloaded.
- The collection's line is defined, the same in both documents.

## Implementation status

Built on 2026-12-08 (build steps 1 to 7 and 9 in part); step 8, the collection's line, was built the same day with the curator.

- **Scheduler** (`packages/server/src/jobs.ts`): `nextRunAt` knows `weekly <day> HH:MM` (day `mon` … `sun`); `JobRunner.schedule` works out the next run again when a job's schedule text changes. `packages/server/src/main.ts` schedules the nightly job and the programme again when a `schedule.*` setting changes, so a new time or day takes effect at once without a restart.
- **Settings** (`packages/core/src/config.ts`): `schedule.programme_day` (`sun` … `sat` or `off`, default `sun`) and `schedule.programme_at` (default `09:00`), in the Limits and schedule card under the same Save (`SettingsScreen.tsx`).
- **Data**: migration 17 adds `programmes` (§4.1) in `packages/core/src/db.ts`.
- **Facts, prompt, checks, table** (`packages/core/src/programme.ts`): the key and window, the facts of §3.2 (tracker accounts from the `sites` plugin's screen count as the plugin list reports it), the candidates, the allowlisted prompt with names and overviews marked as outside text, the four checks (ids in braces, no digit in any script, the pick among the candidates, lengths), the digest, the plain headline, 26 issues kept; the operations `programme.show` (tool `programme_show`) and `programme.list`.
- **Job and model call** (`packages/server/src/programme.ts`): the `programme` job and `programme.make` (the server's operation, since it needs the model router): stale "For you" lists are made again through `refreshSuggestions`; the background cap is checked before the one `complete` call; a quiet week records its row and stops; the Inbox item (kind `summary`, `payload.programme`, the pick's poster from `cache/posters` as its picture) is added once, whatever became of an earlier one. The poster cache moved from `http.ts` into `packages/server/src/posters.ts`, which `/api/poster` and the programme share.
- **Delivery** (`packages/core/src/inbox.ts`, `notify.ts`): `inboxNeedsOwner` sends a summary only when it is urgent or a programme; the programme's notice is its digest, no reply, not urgent, path `/programme/<id>`.
- **Web**: `/programme` and `/programme/<id>` (`packages/web/src/screens/ProgrammeScreen.tsx`), the Library's line (`LibraryScreen.tsx`; "opened" is remembered per browser), **Open the programme** on the Inbox item, the weekly schedule and the job's name in Activity. Four languages: core `programme.*`, web `library:programme.*`, `settings:limits.programme*`, `activity:jobs.weekly`, `activity:jobs.kinds.programme`.
- **The collection's line** (§3.4): `house.collection` is the count of curator findings whose `shown_at` is later than the previous issue's `made_at` (the issue's week for a first one), gathered in quiet weeks too; the digest's line "Collection: 3 new" and the house part's line linked to `/library?tab=collection`, both left out at 0; the commentary's prompt never carries it. Issues made before it have no count.
- **Tests**: `packages/server/test/programme.test.ts` (weekly schedules and a changed schedule, key and window, an ordinary week, a quiet week, a late run, a remake, a moved day, the checks, no model, a cap reached, an answer that is not JSON, interrupted announcing, a dismissed item, 26 kept and no repeated pick, the delivery rule, the programme's notice through a notifier, `programme.show` and `programme.list`, the collection's line).
- **After the code review of 2026-12-08** (§3.1, §4.3, §5): `nextRunAt` settles the day before the time (daily and weekly); a scheduled run keeps `due_at` (migration 23) and is queued in the step that moves the schedule on; the programme's job makes the issue of its due time; `makeProgramme` runs one at a time and a unique index keeps one Inbox item per issue; `addInbox` lets a quiet item with a `dedupeKey` become an urgent one and be sent once. `programmeKey` was checked across both clock changes and needed no change. Tests in `packages/server/test/programme.test.ts`: both clock changes in `America/New_York` (through `TZ`) for the next run, the key and the week; the job and `programme.make` together with a slow poster; a run that starts long after it was due; a failure while queuing; a quiet summary made urgent.

Not built, and why:

- **Stitch mock-ups** of the page: the page was built from §6.1 with existing recipes and tokens; it is a candidate for a redesign in Stitch.
- **Live checks**: the real model writing an issue in the demo, the picture's caption length in Telegram, and the push notification on a phone need the owner's accounts and devices. Telegram's plugin already sends a picture's text beyond the caption limit as messages after it.
- **The owner's look at the page.** The README and the website describe the programme, and `website/shots.ts` takes the page and the Library's line from the demo in the four languages; the owner has not yet reviewed the page itself.

