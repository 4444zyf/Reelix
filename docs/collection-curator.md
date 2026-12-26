# The library as a collection, curated

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: design §5.7 (follows), §5.8 and §9 (removing, the trash), §5.9 (nightly); [trends.md](trends.md) §2 (suggestions); [title-page.md](title-page.md); [library-register.md](library-register.md); [weekly-programme.md](weekly-programme.md) §3.4 (superseded); [ui-rearchitecture.md](ui-rearchitecture.md) §2.2, §4 (where findings surface since 2026-12-26).

## 1. What it is

Today Reelix fetches what the owner asks for and then forgets the shelf. This makes it look at the shelf as a collection, once a week, and quietly say what it noticed:

- **Missing**: a film series with one part absent, a director the owner has six of nine films from, a show that stops at season 2.
- **Space to get back**: films nobody has played for two years, with an estimate of the disk space each would free.

**Better copies** (a clearly better release now exists) are not in this first version: §3.2 says why and what a later design must hold to.

Code works out every finding. One model call a week chooses which few are worth the owner's attention and adds a sentence of commentary. Nothing is downloaded or removed without the owner.

### What the owner sees

- **Web:** a **Collection** tab in the Library (§5). At most five new findings a week, each a card: the facts, one sentence of commentary, and its buttons. No Inbox item, no notification, no count in the navigation.
- **Chat and Telegram:** nothing arrives by itself. The owner can ask ("anything missing from my collection?", "what could I delete?") and the agent answers from the same findings (`collection_findings`).
- ~~**The weekly programme**, when both are built, carries one line (§7.1).~~ Retired with the programme on 2026-12-26 ([ui-rearchitecture.md](ui-rearchitecture.md) §7).

## 2. What exists today

| Piece | Where | What the curator uses |
| --- | --- | --- |
| Titles and files | `packages/core/src/db.ts` (`titles`, `files`, `file_episodes`, `downloads`); `library.ts` (`libraryOverview`, `titleFiles`) | What is on the shelf, which episodes, which download a file came from |
| Seasons | `titles.seasons_json` (season number, episode count, air date); `seasons.ts` and the `tmdb_seasons` cache (`title.season`) | Which seasons exist and have aired |
| Watch history | `reelix:media.server@1` (`users`, `items` with `plays`, `lastPlayedAt`, `favourite`); `trends.ts` (`watchHistory`, `chooseWatchUsers`); the `jellyfin` plugin | Last played, favourites |
| Removing a title | `library.remove` (destructive; levels entry, torrent, data), `removeFromLibrary`, the 14-day trash (`limits.trash_days`), `library.restore`; the dialog in `packages/web/src/screens/TitleScreen.tsx` | The only removal the curator leads to. `download.remove` also exists and is not used here |
| Follows | `follows.ts` (`follows`, `follow_episodes`, `followTick`) | What is already being looked after (§7) |
| Suggestions | `trends.ts` (`makeSuggestions`, `parseSuggestions`, `ownerPreferences`), `packages/server/src/suggestions.ts` | The pattern: candidates by code, one model call that may only answer with the ids it was given |
| Jobs and spending | `packages/server/src/jobs.ts` (`JobRunner`, `daily HH:MM`), `spend.ts`, `host.spendToday()` | The run and its limit |

Found while reading, and what follows from each:

- The TMDB client (`packages/core/src/clients/tmdb.ts`) has no call for a collection, for credits or for a person's films, and Reelix keeps no collection and no director of a title.
- The table `lookups` (key, result, expiry) has been in the database since the first migration and nothing reads or writes it.
- **The media server cannot say its answer is complete.** The `jellyfin` plugin's played-shows query reads at most 500 played episodes per user, and the seam has no way to report that it stopped there. So "nobody watched this show" cannot be proven today (§3.3).
- **`files.created_at` is when Reelix recorded the file**, not when it came into the library: for a registered folder it is the day of registration (`registerFolder`).
- **`library.remove` above the `entry` level removes whole torrents**, with everything in them, and a last copy goes to the trash, which frees nothing for 14 days. A file's size is therefore not the space a removal frees (§3.3).
- `ModelRouter.complete` records what a call cost but does not check the background caps; the job runner checks them only for agent turns. A direct call must check for itself (§6).

## 3. Findings

A finding is one fact about the collection with one thing to do about it. Its `key` is stable.

| Kind | Key | When code makes it | The buttons |
| --- | --- | --- | --- |
| `collection_gap` | `collection:<tmdb collection>:<film>` | A film in the library belongs to a TMDB collection; another part has been released and is not in the library | Find releases, Ask, Not interested |
| `maker_gap` | `maker:<tmdb person>:<film>` | The library has at least 3 films directed by one person; another film they directed is released and not in the library | the same |
| `season_gap` | `season:<title>:<n>` | A show in the library lacks a whole season that has fully aired, or lacks episodes of a fully aired season it has part of. Specials (season 0) never count | Find releases, Follow (when the newest season is still airing), Ask, Not interested |
| `cull` | `cull:<title>` | A film that passes every test of §3.3 | Remove…, Keep, Ask |

### 3.1 What code computes, and what the model adds

| Code | The model, once a week |
| --- | --- |
| Which collection a film belongs to and its released parts (TMDB) | Which of this week's candidates deserve a place |
| Who directed a film and their other released films (TMDB) | For this owner: a missing part of a trilogy they finished matters; the seventh sequel of a series they dropped does not |
| Seasons and episodes aired, against `file_episodes` | One sentence of commentary, in the owner's language |
| For culls: the evidence, the age, the space estimates | The order |
| Dismissals, the weekly quota, what follows already cover | |

**What the model is given, and nothing else:**

- the owner's notes (the first 4,000 characters, as `ownerPreferences` gives them);
- the watch history and library summaries exactly as "For you" builds them (titles, years, played or favourite);
- per candidate, one line: key, kind, the title's name and year, the collection's or director's name, "have N of M", and for a cull "not played for N months".

No paths, sizes, file names, release names, user names or tracker names.

**What comes back, and what code can check.** The model answers with finding keys and a sentence each. A key it was not given is dropped, as `parseSuggestions` does, so it cannot invent a finding. The sentence is different: **code cannot fact-check it.** It is told to speak only of taste, but a sentence such as "the director's final film" would pass. So:

- every fact on a card (names, counts, dates, sizes) is drawn by code from the finding;
- the sentence is shown apart from the facts, in the prose face, as the agent's comment, at most 300 characters, as plain text;
- it changes nothing: not which buttons appear, not what they do.

There are no scoring rules for "worth mentioning". The floors keep the candidate list honest and small; taste is the model's.

### 3.2 Better copies: not in the first version

An upgrade touches things that are easy to break, and each needs more than a sentence:

- The organiser names a film's file by its resolution unless told otherwise (`organiser.ts`), and it never replaces a file. A same-resolution upgrade (WEBRip → WEB-DL) would collide with the old copy and be refused. The new copy needs a destination of its own, chosen by code.
- `runtimeFits` passes when a file's running time cannot be read (`probe.ts`). It does not prove the new copy is good.
- Searching releases every week for many films costs the owner's standing with private trackers.

A later design must hold to these, and nothing less: the new copy is filed beside the old one under a distinct version; it is verified with a running time that was actually read; only then is the old copy offered for removal, and only by the owner approving the **exact paths** in the web UI, at the `entry` level, so that no torrent stops seeding. Until then the curator makes no upgrade finding and runs no release search.

### 3.3 Culls: only on positive evidence

A cull is the one finding that leads to deletion, so it is shown only when Reelix can prove its case. Anything unproven is not shown, without a message.

**The proof is the look's own.** A cull goes on the tab only in a look whose evidence was read in full, and stays there only while the last look could prove it:

- A look that cannot prove (no media server, an error, an answer that is not whole) offers the model **no cull**, not even a candidate an earlier look left behind, and puts the culls on the tab back to candidates. The next look that proves them may show them again.
- The same happens when the tab is read and no media server is set up.
- Undoing a **Keep** makes the cull a candidate, never a card: its evidence is as old as the dismissal.

**Films only.** For shows the media server cannot prove that nobody watched (§2).

**All of these must hold:**

1. A media server is set up and answered every question below without an error.
2. **Every active user was checked.** For each one, the films they can see, the films they played and their favourites were read with an explicit limit and asked for **whole** (`whole: true` on the seam's `items`): the media server's plugin refuses when the server has more than it gave, by the server's own count, or cannot say. Each answer must also come back shorter than its limit. A refusal, or an answer that reaches its limit: no culls this run.
3. **The film was matched.** The media server lists it with the same TMDB id. A film it does not list, or lists without an id, is never a cull.
4. No user played it in the last 24 months, and it is nobody's favourite.
5. **It has been Reelix's for 24 months:** every one of its files has a `files.created_at` that old. This is the date of Reelix's own record, so a library registered last month gives no culls for two years. That is on purpose (decision 4, §10).
6. It is not followed, has no download younger than 30 days, and is not under a "Keep" (§4.2).

Taste is read from `watch_users` (trends.md §2.1); protection comes from **everyone**. A NAS is often shared, and deleting what someone else watches is the worst mistake this feature can make. Only "played or not" and the latest date are used; no user name is kept or sent anywhere.

**The space figures are estimates,** and the card says "about". Two figures:

| Figure | How it is worked out | When it is "unknown" |
| --- | --- | --- |
| Freed by removing the library entry | Nothing, while a download still holds the data. A last copy goes to the trash: its size, **after 14 days** | The file has more hard links than the library and the download account for |
| Freed by removing with the data | The download's size (`downloads.size`), at once | The download also holds files of another title, its size is not recorded, or the film has no download |

**Remove…**

1. The tests above are run again for this one film when the button is pressed. If any no longer holds, the finding closes and the card says why ("played since").
2. Then the title page's own Remove dialog opens, with its three levels. The owner's click runs `library.remove` as the owner, with `cull` set to the finding's key.
3. **`library.remove` runs the tests once more, at the moment it removes.** The dialog may have stood open while someone played the film. With `cull` given, the operation requires the finding to be on the tab and about this title, reads the evidence again, and when a test no longer holds removes nothing, closes the finding and answers with the reason (error code `cull_<reason>`), which the tab shows as it does for step 1.
4. The weekly job never calls `library.remove`. In chat the agent follows the standing rule: a removal that is its own idea is said first and waits (design §9); when it removes a cull for the owner it passes `cull` too.

## 4. Data, operations, the job

### 4.1 Data

One new table, in the database so the nightly backup has it:

```
curator_findings
  key TEXT PRIMARY KEY     -- "collection:10:1895"
  kind TEXT                -- collection_gap | maker_gap | season_gap | cull
  title_id TEXT            -- the title to get or remove
  facts_json TEXT          -- what the card shows; no paths
  state TEXT               -- candidate | shown | dismissed | done
  why TEXT, why_language TEXT   -- the model's sentence, and the language it was written in
  first_seen TEXT, shown_at TEXT, closed_at TEXT
```

- `candidate`: true, not yet chosen for the owner. `shown`: on the tab. `dismissed`: the owner said no. `done`: no longer true.
- **Closing.** Each run works every open finding out again. One whose fact no longer holds becomes `done`: the film is in the library, the episodes are filed, the film was played. A download that has only started closes nothing: it may fail, or bring other episodes.
- **Reopening.** A `done` finding whose fact holds again (the film was removed) goes back to `candidate` and may be shown once more. A `dismissed` finding never comes back by itself.
- **Undo** (`collection.restore`) puts a finding that was shown back on the tab only while fewer than 12 are open. With 12 open, and for every cull (§3.3), it becomes a candidate again, without its sentence, and a later look may show it. The tab says so.
- **Scope dismissals** are rows too: `dismiss:collection:<id>`, `dismiss:maker:<person>`, `dismiss:show:<title>`. Code makes no finding under a dismissed scope; the open findings under it close when it is made, and come back at the next look when it is undone. A cull has no wider scope: its key is already the film (`cull:<title>`), so **Keep** dismisses that finding, which never comes back by itself.

TMDB's answers are kept in the existing, unused `lookups` table, each row with its own expiry (90 days here). Keys name the endpoint, the id and the language, `tmdb:collection:10:zh-CN`, so another feature can keep other answers there for other lengths of time. A library of a thousand films is read from TMDB once, 100 films a run.

### 4.2 "Not interested" is remembered in the table, not in the notes

- A dismissal is exact data: this film, this collection, this director. Code must obey it every time, for nothing. A row does that; a line in `notes/preferences.md` would be re-read by a model each week and could be overlooked.
- `ownerPreferences` passes the first 4,000 characters of the notes to the model. A hundred dismissals would push the owner's real taste out of it.
- The notes stay what they are: taste in the owner's words. When the owner says *why* ("I don't care for sequels"), in chat or through **Ask**, the agent writes that into the notes as it does today. The curator never writes to the notes itself.

The menu under **Not interested**: "Not this one", and the wider one that fits ("Nothing more from this series", "Nothing more from this director", "Not this show"). On a cull it is **Keep**, which never offers the film again.

### 4.3 Operations

| Operation | Effect | Does |
| --- | --- | --- |
| `collection.findings { kind?, all? }` | read; tool `collection_findings` | The findings on the tab, with facts and commentary; `all` adds candidates and dismissed |
| `collection.dismiss { key, scope? }` | write | "Not interested"; with `scope`, the wider dismissal |
| `collection.restore { key }` | write | Undo a dismissal (the tab's "Dismissed" list); answers `shown: false` when the finding went back as a candidate (§4.1) |
| `collection.check {}` | write | The week's look, now; refused when one was made in the last seven days |
| `collection.cull_check { key }` | read | §3.3 again for one film, before the Remove dialog |

Getting, following and removing are the existing operations (`release.search`, `download.add`, `follow.add`, `library.remove`). `library.remove` gains one input, `cull`: the finding the removal acts on, checked again before anything is removed (§3.3).

New in the TMDB client: `movieMakers(id)` (collection and directors of a film, one request) and `collection(id)` (its parts); `personFilms(id)` (films a person directed) comes with `maker_gap`.

### 4.4 The job, and one weekly quota

`curator` is scheduled `daily 04:30`, after the nightly, and **does its work only when the last look was seven or more days ago**. Otherwise it ends at once. **Look now** (`collection.check`) is the same look under the same rule. So a week holds one look, whoever started it: one model call, at most five findings newly shown.

A look, in `packages/core/src/curator.ts` and `packages/server/src/curator.ts`, split as `trends.ts` and `suggestions.ts` are:

1. **Code:** close and reopen findings (§4.1). Read up to 100 films' makers from TMDB. Work out gaps and culls. Insert new candidates.
2. **Places left:** 12 less the findings shown and still open, and never more than 5. With no place left, no candidate or no model set, the look ends here, without a model call.
3. **The background caps are checked** (`host.spendToday().reached`). At a cap the look ends here and is **not counted**: the next morning tries again. The same holds when no model can answer the call (none set, or every one failing): nothing is spent, and the next morning tries again. And the same when the model's answer cannot be used: no JSON, JSON that does not parse (an answer cut off), no list of picks, or picks of which not one names a key it was given. Such a look is reported as failed, with the reason, on the tab and in the job's summary, and **Look now** may be pressed again. An empty list of picks is an answer: the look counts and says "the model chose none of the N candidates". Without a TMDB key the gaps are not worked out and nothing is closed for it.
4. **One model call** (role `background`, no tools) with the allowlist of §3.1 and at most 60 candidates, oldest first, every kind represented; culls only when this look proved them (§3.3). It returns keys with a sentence each.
5. **Code:** mark the first valid keys `shown`, up to the places left. The rest stay candidates.

The first look happens when the owner first opens the tab and presses **Look now**.

## 5. The screen

> **Superseded on 2026-12-26** ([ui-rearchitecture.md](ui-rearchitecture.md) §2.2, [ui-redesign-opus.md](ui-redesign-opus.md) §4–§5). There is no Curator tab any more: `/library?tab=collection` and `?tab=curator` redirect to `/discover#complete`. Each finding kind surfaces where its intent is — `collection_gap` / `maker_gap` in Discover → *Complete your shelf*; `season_gap` in Following → *Missing seasons* and the title page's banner; `user_collection_gap` in the collection's progress line and the Collections card; `cull` only as a dismissible Library hint, the title page's banner, the nightly low-space card and the lazy cleanup sheet. Every dismissed, kept or muted finding is recoverable in Settings → Library → **Maintenance**, which also holds the manual *Check shelf & space now*. The text below describes the original tab.

**Library → Collection**, the sixth tab (`/library?tab=collection`), beside Following. Described here; mock-ups come from Stitch after this is agreed.

- **Top line:** "3 new this week · looked on 6 December · next look on 13 December". **Look now** only when a look is due. When culls are impossible: "No media server: Reelix cannot tell what was watched".
- **Two parts,** each left out when empty: **Missing** and **Space to get back**.
- **A card:** the poster of the title in question (for a collection gap, the posters the owner has, then the missing one dimmed); the facts in one line by code ("2 of 3 in the library", "6 of 9 films", "Seasons 1–2 of 4", "not played for 31 months · about 42 GB with its data, nothing by the entry alone"); the model's sentence set apart as commentary; the buttons. Titles link to their pages. Paths are never shown (trends.md §3).
- **New** findings carry a small "new" mark until seen once. Nothing else draws the eye.
- **Dismissed**, folded at the bottom, with Undo.
- **Empty:** "Nothing to suggest. Reelix looks once a week."
- Built from the existing poster cards and `surface-card`, with token classes only ([ui-themes.md](ui-themes.md)).

## 6. Security, privacy, spending

**Privacy.** The model gets the allowlist of §3.1, which is what "For you" already gets plus one line per candidate. TMDB gets title, collection and person ids, as it gets title ids now. Indexers get nothing: this version searches no releases.

**Outside text.** Collection and person names come from strangers. They reach the model marked as data (`markOutside`). The call has no tools. Its keys are checked by code; its sentences are shown as plain text and affect nothing. A steered answer can waste a place or put a false remark on a card; it cannot download or delete.

**Destructive steps.** Only `library.remove`, only by the owner's click in the dialog or the owner's yes in chat, and for a cull only after the tests were run again: when the dialog opens, and by `library.remove` itself as it removes.

**Spending.**
- One model call per look; one look in seven days, scheduled or by hand.
- The input is bounded: 60 candidate lines and the summaries "For you" already caps.
- It is background work, recorded under the `background` scope. `ModelRouter.complete` does not check the caps, so the job checks them itself before the call (§4.4, step 3).
- No new setting.

## 7. Follows and the curator do not overlap

| | Follows | Curator |
| --- | --- | --- |
| Looks | forward: episodes as they air | back: what the shelf lacks |
| Acts | by itself, by the owner's standing instruction | never; it offers |
| Runs | every 10 minutes, by code | weekly |

- A season that any follow on the title covers (active or paused; a whole-show follow covers every season) gives **no** `season_gap`. The follow already wants those episodes, and a paused follow is the owner's own decision.
- A season still airing gives no gap. On a show with no follow, the card's button is **Follow**, which opens the chat as "Follow a show" does; the curator creates no follow.

### 7.1 The line in the weekly programme (retired)

Retired with the weekly programme on 2026-12-26; new findings are no longer counted anywhere. Kept for the record:

The same rule is written in [weekly-programme.md](weekly-programme.md) §3.4.

- **What is counted:** findings whose `shown_at` is later than the previous issue was made (the last seven days for a first issue).
- **Where:** one line in the issue's house part, "Collection: 3 new", linked to the tab; in the Telegram digest as one of its fact lines. Left out when the count is 0.
- **A quiet week stays quiet:** the line never makes an issue by itself. In a quiet issue it is on the page only.
- It is a count, drawn by code. The programme's model is not given it.
- The two run apart: the programme counts whatever was shown since its last issue, whenever the look happened.

## 8. Four languages

- Tab, parts, fact lines, buttons, menus and empty states: `packages/web/src/locales/{en,zh,fr,ru}`. Fact lines are built in the page from `facts_json`, so they follow a language change at once.
- The job's name in Activity: `packages/web/src/locales/*/activity.json` (`jobs.kinds.curator`), where every job's name is. The programme's digest line: `packages/core/locales` (`programme.digest.collection`). The tool's description is in English, as every tool's is.
- The model writes its sentence in the owner's language at the time (`LANGUAGE_NAMES` in `trends.ts`). After a language change, old sentences stay as written.

## 9. Left out on purpose

- **Better copies** (§3.2), for films, shows and anime alike.
- **Culls of shows and anime**, until the media server seam can say an answer is complete.
- Actors, writers and studios as "makers". Directors are the case the owner named.
- Anime sequels and side stories through Bangumi's relations. TMDB seasons only.
- Removing several titles in one step.
- Any automatic download or removal, and any setting that would allow one.
- Inbox items, push or Telegram messages for findings.
- Watched marks on the title page (title-page.md, "Not now").

## 10. Decisions

Agreed on 2026-12-08, each question with its recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | Where do findings live? | A Library tab. Never the Inbox. |
| 2 | How many a week? | Up to 5 new, never more than 12 open, one look in seven days, scheduled or by hand. |
| 3 | When is a film a cull candidate? | Only when proven: every user checked, the film matched, nobody played it for 24 months, nobody's favourite. |
| 4 | The age floor uses the date Reelix recorded the file. | Accepted: a library registered today gives no culls for two years. |
| 5 | Whose plays protect a film? | Everyone's. |
| 6 | Better copies out of the first version? | Yes (§3.2). |
| 7 | Culls for films only at first? | Yes. |
| 8 | A spending limit of its own? | No: one call a week under the background caps. |
| 9 | Should the weekly programme mention new findings? | Yes, one line with a link (§7.1). |
| 10 | Director gaps from how many films owned? | 3. |
| 11 | `lookups` or a new table for TMDB's answers? | `lookups`, keys naming endpoint, id and language. |

## 11. Build order

1. TMDB client: `movieMakers` and `collection`, with recorded answers; kept in `lookups`.
2. `curator_findings` and the code for `collection_gap` and `season_gap`, with closing, reopening and the follow rules of §7. Operations `collection.findings`, `collection.dismiss`, `collection.restore`. Tests with a fake TMDB.
3. The Collection tab showing every finding, no model yet. Four languages.
4. The job, the seven-day rule, the cap check, the model call with its allowlist, the places left, `collection.check`. Tests: a look by hand then the schedule in the same week; 11 open; a cap reached; a key that was not offered. Tried with the real model in the demo.
5. `maker_gap`, with `personFilms`.
6. `cull`: the six tests, `collection.cull_check`, the two estimates, the Remove dialog shared with the title page. Tests with the fake Jellyfin: a user whose answer reaches the limit, a query that fails, a film the server does not list, a play by a user outside `watch_users`, a registered file, a download shared with another title.
7. The programme's line (§7.1), if the programme exists.
8. README, website, screenshot.

## 12. Changed after review (2026-12-07)

- Better copies moved out of the first version: the old design relied on the agent asking in chat, on `runtimeFits`, and on a version label that collides.
- Culls need positive evidence, are for films only, and are checked again before the dialog. Space figures are estimates, with "unknown".
- One look in seven days for the schedule and **Look now** together; the 12 is a ceiling, not a threshold.
- A started download no longer closes a finding; reopening is defined.
- The model's input is an allowlist, and its sentence is described as commentary that code cannot check.
- The background caps are checked by the job itself.
- The programme's line is defined, the same in both documents.

## Implementation status

Built on 2026-12-08: build steps 1 to 8. For step 8 the README and the website describe the curator, and `website/shots.ts` takes the Collection tab from the demo in the four languages.

- **Lookups** (`packages/core/src/lookups.ts`): `keptLookup` and `lookup` keep any outside answer in `lookups` with its own expiry; watch-along's TMDB credits (`titleCredits`) use the same code. The curator's keys: `tmdb:movie-makers:<film>:<language>`, `tmdb:collection:<id>:<language>`, `tmdb:person-films:<person>:<language>`, 90 days; a title TMDB does not have is kept as `null` and not asked again.
- **TMDB client** (`packages/core/src/clients/tmdb.ts`): `movieMakers(id)` (`/movie/<id>` with `credits` appended: the collection and the directors), `collection(id)`, `personFilms(id)` (the person's crew credits as director). The fake TMDB (`packages/core/test/fakes/tmdb.ts`) answers them with made-up data in TMDB's shape: a series of three released films and one to come, a director with four released films and one to come. They were not recorded from the real TMDB: that needs the owner's key.
- **Data**: migration 19 adds `curator_findings` (§4.1) in `packages/core/src/db.ts`. `why` and `why_language` are two columns; scope dismissals are rows keyed `dismiss:…` whose facts name the scope, the collection's, director's or show's name, and the finding it was given on (Undo brings that one back).
- **Findings** (`packages/core/src/curator.ts`): collection gaps, maker gaps (a film already a series' gap is not a maker gap too), season gaps (season 0 never; a season is fully aired when TMDB's every episode aired before today; a season any follow covers, and every season of a whole-show follow, gives none; `followable` when the newest season is still airing and the show has no follow), culls with the six tests of §3.3. Every active user's films, played films and favourites are read with a limit of 5,000 (`SERVER_LIMIT`); an answer that long, an error, or no active user means no culls and closes none. A play with no date counts as recent. The two space estimates follow §3.3: by the entry, a file whose only other link is its download's own file frees nothing, a single-link file frees its size after `limits.trash_days`, anything else is unknown; with the data, the downloads' sizes, unknown when a video file has no download, a size is missing, or the download holds another title's files.
- **Closing and reopening**: each look works every finding out again. A finding not found again is closed only when its fact was worked out this time (every library film's makers known, or its collection or director read this time; its show read; the media server's answers complete), or when the library alone settles it. Reading the findings (`collection.findings`) also closes what the library alone settles: a missing film now filed, a cull whose film is gone, so a card goes as soon as the owner removes or gets the title.
- **Operations**: `collection.findings { kind?, all? }` (tool `collection_findings`), `collection.dismiss { key, scope? }` (`scope: true` is the wider dismissal), `collection.restore { key }`, `collection.cull_check { key }` (core); `collection.check {}` (the server's, as `programme.make` is). The look and the job are in `packages/server/src/curator.ts`: `curator`, `daily 04:30`, one look at a time; the seven-day rule is by the calendar (a look on 6 December makes the next due on 13 December), kept in `kv` as `curator.looked_at`. The agent's prompt says to answer collection questions from `collection_findings` and to say a removal of its own idea first.
- **Web**: the Collection tab (`packages/web/src/components/media/CollectionTab.tsx`, `/library?tab=collection`), and the Remove dialog moved out of the title page into `packages/web/src/components/media/RemoveDialog.tsx`, which both use. **Remove…** runs `collection.cull_check` first and opens the dialog only when every test still holds; otherwise the card goes with the reason. The "new" mark is per browser: findings shown since this browser last opened the tab. Four languages: `library:collection.*`, `library:wall.tabs.collection`, `library:programme.collection`, `activity:jobs.kinds.curator`.
- **The programme's line** (§7.1): `house.collection` in `packages/core/src/programme.ts`, the digest line, and the house part's link in `ProgrammeScreen.tsx`.
- **Tests**: `packages/core/test/curator.test.ts` (series and director gaps, released films only, lookups, a started download, closing and reopening; dismissals, the wider one and Undo; 100 films a look; season gaps, specials, airing, follows; culls with the fake Jellyfin: a play by a user outside `watch_users`, a film the server does not list, a registered file, the estimates, a download shared with another title, played since at the check; an answer that reaches the limit; a failing server; the look: 11 open, every kind among the 60, the cap, a key that was not offered, the sentence cut to 300), `packages/server/test/curator.test.ts` (Look now then the schedule in the same week; the calendar rule), `packages/server/test/programme.test.ts` (the collection's line).
- **After the code review of 2026-12-08** (§3.3, §4.1): a look offers and shows culls only when its own evidence was whole, and an unproven look (or a tab read with no media server) puts shown culls back to candidates; a model answer that cannot be used no longer spends the week's look (it was counted as "0 shown" before); `ServerItemsQuery.whole` on `reelix:media.server@1`, which the `jellyfin` plugin answers by comparing each page with Jellyfin's `TotalRecordCount` (the conformance suite checks it); `library.remove { cull }` runs the tests again as it removes (`requireCull`), and the Remove dialog passes the finding's key and shows a refusal's reason; Undo never makes a thirteenth open finding and never puts a cull straight back on the tab (`collection.restore` answers `shown`). Tests in `packages/core/test/curator.test.ts`: a page shorter than the server's count, a leftover cull with the media server down, the media server unset, the removal refused after a play, Undo at twelve.

Not built, and why:

- **The real model and the real TMDB.** A look with the owner's model in the demo, and TMDB answers recorded from the real API, need the owner's accounts.
- **Stitch mock-ups.** The tab was built from §5 with the existing cards, posters and tokens; it is a candidate for a redesign in Stitch.
- **The owner's look at the tab.** The screenshots were taken from the demo before the owner reviewed the tab.

## Updated 2026-12-25: integration with Collections

See [collections.md](collections.md):
- In the Library tab bar, this diagnostic tab is relabeled **Curator** (`整理` / `Curation` / `Куратор`) beside the new **Collections** (`合集`) tab. Existing `?tab=collection` links remain supported (alias `?tab=curator`), and operations stay under `collection.*`.
- New finding kind `user_collection_gap` (`user_collection:<title_id>`) tracks released/aired unowned items inside owner collections, deduplicates with dismissal-aware deterministic primary selection (`also_in`), and closes duplicate TMDB `collection_gap`/`maker_gap` findings.
- Films in any user collection are excluded from `cull` suggestions and refused with `cull_in_collection` across `cullTests()`, `collection.cull_check`, `library.remove({ cull })`, and `RemoveDialog`. Open culls close proactively when a title is added to a collection.
