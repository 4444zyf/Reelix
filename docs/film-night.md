# A film night that plans itself

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [trends.md](trends.md) §2 (candidates from TMDB), [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md) §4.5 (jobs), §7.3 (access), §7.4 (Telegram), [plugins.md](plugins.md) §11.2 (effects).

## 1. What it is

The owner says one sentence: "Friday, four of us, two don't like horror, under two hours." Reelix proposes three films. Each guest votes from an invitation link, with no account. The winner is downloaded, subtitled and in the library before the evening. If the winner cannot be had in time, the next film takes its place and the owner is told.

Why: choosing a film for a group is the slowest part of the evening, and it is the kind of work an agent does well: read the wishes, pick with taste, chase the result until it is ready. The parts that must be exact (who may vote, the count, the deadline, the running time, what gets downloaded) are code.

### What the owner sees

- **Chat.** The answer to the sentence is one card, "Film night, Friday 11 December": three films with poster, year, running time and one sentence of why, plus "already in your library" where true. Buttons: **Open voting**, **Swap** on each film, **Cancel**. After opening: **Copy invitations**, who has voted, the time left, **Close voting**. After the vote: the winner and how its download stands. On the day: a play card.
- **Telegram.** The same as text, without the invitations: those are copied from the web app only (§5.1). The owner can plan, swap, vote, close and cancel from Telegram.
- **Inbox and notifications.** Four notices, each through the existing dispatcher: everyone has voted (with **Close now**); the vote is decided; the plan fell back to another film; the film is ready (or will not be, with the reason).
- **A page** `/film-night/<id>` in the web app: the same facts as the card, larger, with the ballots and the record of what was done (§7).

### What a guest sees

One small page in their own language: "Film night, Friday 11 December", three posters with title, year, running time, genres and TMDB's overview, an optional field for their first name, a tick per film ("I'd happily watch this"), one optional star ("my favourite"), and **Send**. Afterwards: "Thanks, Mia. You can change your vote until voting closes (Thursday 20:00 at the latest)." Nothing on it leads anywhere else.

## 2. What exists today that it builds on

| Piece | Where | What film night uses, and what it must not copy |
| --- | --- | --- |
| Sign-in | `packages/server/src/auth.ts`, `http.ts` (`webApp`) | One owner, one signed cookie. Every `/api/*` route needs it except session, login, first password and themes. The static web UI is served without sign-in. The cross-site check looks at `Origin` only when the header is present and also accepts `web.allowed_origins`. The login limiter trusts `X-Forwarded-For` from anyone. There is no guest and no link sign-in. **Film night adds nothing to this app** (§5.2). |
| Several listeners in one process | `packages/server/src/main.ts` (`socketApp`, `agentSocketApp`, `webApp`, each its own Hono app) | The pattern for a guest listener of its own |
| Candidates from TMDB | `packages/core/src/trends.ts` (`suggestionCandidates`, `parseSuggestions`, `watchHistory`), `clients/tmdb.ts` (`trending`, `recommendations`, `details`) | The rule "the model only picks among offered ids" and its check. `suggestionCandidates` itself drops owned and watched titles and adds the plugins' trend sources, so film night needs its own list (§4.2). The limits are checked against `titles.runtime_min` and the genres in `titles.genres_json`. |
| Jobs | `packages/server/src/jobs.ts` (`schedule`, `enqueue`, `CapReached`) | A tick by code, as follows have, and agent jobs. `enqueue`'s `dedupe` only sees runs that are queued, running or parked: it does not stop a second run after the first has ended (§6.1). |
| Downloading and filing | `addDownload` (`packages/core/src/downloads.ts`), `download.status`, the watcher, `organise` | `download.add` is `write` and needs no approval. A release a plugin hid is refused unless the owner allows it. |
| Release search | `searchReleases` (`packages/core/src/releases.ts`): `total` counts visible releases only; `indexers[].ok` says which sites answered | The availability check (§4.3) |
| Subtitles after filing | `plugins/auto-subtitles/src/index.ts` (listens to `download.filed`) | Unchanged. Film night only reads whether a subtitle is there. |
| Inbox and notifications | `packages/core/src/inbox.ts`, `notify.ts`, plugins `telegram` and `push` | Notices that need the owner reach their devices |
| Play links | `title.play`, the `show` tool's `kind=play` | The "ready" notice and card |
| Spending | `packages/core/src/spend.ts`, `limits.background_daily_*` | Job turns count as `background` |

Not there today: TMDB's `discover` call; any second web listener; any setting that says under which address guests reach Reelix.

## 3. A plan and its states

Tables in Reelix's database, written only by `packages/core/src/film-night.ts`:

| Table | Holds |
| --- | --- |
| `film_nights` | id (`fn_…`), the owner's sentence, the evening (`starts_at`, in the server's local time zone, shown with its zone), `guests` (people, the owner included), the exact limits, `state`, `revision` (raised by every change to the films), `closes_at`, `winner`, the thread that made it |
| `film_night_candidates` | plan, position (1 to 3, then reserves 4 and 5), title id, the owner-facing reason, TMDB's title and overview in en, zh, fr and ru, poster path, `owned`, `available` (`yes`, `no`, `unknown`; §4.3) |
| `film_night_invites` | plan, number, the SHA-256 hash of its token, and its one ballot: name, ticks, favourite, cast and changed times. `guests − 1` rows; the owner's own ballot is a row without a token. |
| `film_night_attempts` | plan, candidate, state, the job's id, the download's hash, why it ended (§6.1). At most one row per plan and candidate, ever. |

| State | Meaning | Leaves it when |
| --- | --- | --- |
| `draft` | Three films proposed; the owner may swap them. No invitation exists. | The owner opens voting or cancels. A draft nobody opened is cancelled after 7 days. |
| `voting` | Invitations work. | `closes_at` passes, or the owner closes it. Never by itself before that (§5.4). |
| `decided` | There is a winner. Reelix is making it ready. Invitations show the result and take no votes. | The film is in the library; or nothing can be made ready (it stays `decided`, with the reason, until six hours after the evening). |
| `ready` | The film is in the library. | Six hours after `starts_at`. |
| `done` | Over. Invitations are dead. | Never. |
| `cancelled` | By the owner, at any point. Invitations are dead; a queued or running attempt is ended (§6.1); a download already added is kept and the owner is told. | Never. |

One plan may be live (`voting`, `decided` or `ready`) at a time; a second is refused with the first named.

## 4. Choosing the films

### 4.1 The owner's sentence becomes limits and wishes

- **Exact limits**, checked by code on every candidate: the longest running time in minutes ("under two hours" → 120) and genres to leave out ("don't like horror" → TMDB's Horror), compared with TMDB's own figures. A film with no running time in TMDB fails a running-time limit.
- **Wishes in words**, kept as written and used by the agent when picking: "something light".

### 4.2 Candidates come from TMDB

By code, at most 40, in this order, without duplicates:

1. **The library**: films the owner has and, by the media server's history, has not watched. Owned titles are welcome here: an owned film is ready at once.
2. **TMDB discover** with the exact limits (a new call in `clients/tmdb.ts`), by popularity with a floor on the vote count.
3. **TMDB's recommendations** for the titles the agent names as seeds from the wishes (each found through `title.find`).
4. **This week's trending** films.

Every candidate is run through the exact limits. What fails is dropped and counted ("12 left out: over 120 minutes").

### 4.3 The agent picks three

The picking is done by the agent in the conversation where the owner asked. There is no separate model call and no new budget.

- `film_night_plan` returns the candidates with their facts. When `collection_id` is passed (see [collections.md](collections.md) §6.3), candidates are restricted strictly to movies inside that collection (`include_watched` optionally allows already-watched films; non-films and `local:` titles without TMDB ids are counted in `left_out`; fewer than 3 eligible movies throws `too_few_candidates`). The agent picks three and two reserves, each with one sentence of why, guided by the wishes and `notes/preferences.md`.
- `film_night_propose` takes title ids. **An id that is not among the plan's candidates is refused.** The exception is a film the owner names (only for unscoped plans — collection-scoped plans enforce live collection membership even with `by_owner`): the agent finds it with `title.find` and adds it with `by_owner`; if it breaks an exact limit, the card says so beside it ("128 minutes; your limit is 120") and it stays.
- **Each pick that is not owned is checked for availability by code**, one release search each. `yes`: at least one visible release (hidden ones do not count). `no`: every indexer answered and none had one; the pick is replaced by the next reserve. `unknown`: nothing found, but an indexer failed; the pick stays and the card says "could not be checked: 2 of 5 sites did not answer". Whether a release is *good* is judged later, by the agent, for the film being fetched (§6).

### 4.4 What guests are shown

Only TMDB's facts, fetched by code in the four languages when voting opens and stored with the candidate. The guest listener answers from those stored fields and from nothing else: no title id, no reason, no "already in the library", no name of the plan. The heading is built by code from the date. **No text written by the model reaches a guest.**

## 5. Voting

### 5.1 Opening is the owner's own act, in the web app

Invitations are the first thing in Reelix that someone without the password can use.

- `film_night.open { id, revision }` is refused in code for every actor but the signed-in owner in the web app (`owner:web`). The agent, jobs, plugins and chat channels cannot run it; the agent can only say "open it from the card". It is a one-time decision for each plan.
- It names the `revision` the card showed. If the films changed since, it is refused and the card reloads: the owner opens exactly the ballot they saw.
- The confirmation says what opens: "3 invitations. Each lets one person see these three films and vote until Thursday 20:00. Nothing else of Reelix is reachable through them."
- **Invitations never pass through the model.** Opening reserves the ballot slots. **Copy invitations** generates tokens through the signed-in `POST /api/film-night/<id>/invitations` route. Reelix stores only their hashes. Each copy replaces earlier tokens, and tokens stay out of tool results, transcripts and the Activity ledger.

### 5.2 A listener of its own for guests

The guest page is not added to the web app. The review of this design showed why: the app's server already has cookie exceptions, a cross-site check that depends on a header being present, and a rate limiter that believes `X-Forwarded-For`. A vote page inside it would inherit all three, and exposing it to guests would expose the sign-in page too.

Instead Reelix starts a **second listener** on its own port (`web.guest_port`, 7879 by default), as it already runs separate listeners for its sockets. It is a separate small app that knows four routes and nothing else:

| Route | Answers |
| --- | --- |
| `GET /` | The guest page: one static document with its own script and style. Nothing of the web app is served here. |
| `GET /vote` | With a valid token: the date, the state, `closes_at`, the three candidates (the stored TMDB fields in the asked language), this invitation's own ballot, and after the vote the result. |
| `POST /vote` | `{ name?, ticks, favourite? }`. Ticks and favourite are positions 1 to 3. The name is at most 24 characters of plain text. One statement writes the ballot only if the plan is still `voting`, so a vote and the close cannot cross. |
| `GET /poster/<1-3>` | That candidate's poster from the poster cache. |

- **The token** is 128 random bits, in the link's fragment (`http://<address>:7879/#<token>`), which browsers do not send. The page sends it in a header (`x-reelix-vote`) on every data request, the poster included. It never appears in an address a server or proxy logs.
- **One invitation, one ballot.** The ballot belongs to the token, not to a browser: opening the link on a second device shows and changes the same ballot. There is no voter key and nothing kept in the browser but the language choice.
- **When a token works:** to vote while the plan is `voting`; to read the result while it is `decided` or `ready`; never after `done`, `cancelled`, a replacement of the invitations, or `starts_at` plus six hours, whichever comes first. Every dead or unknown token gets the same 404.
- **Cookies** are neither set nor read. **Writes** need an `Origin` header that exactly matches the listener’s HTTP origin or the configured `web.guest_url` origin for an HTTPS proxy.
- **Limits by code:** 30 requests a minute per invitation, 600 an hour per plan, and 20 wrong tokens a minute for the whole listener, after which unknown tokens wait. The limits apply across connections. The listener ignores forwarded-address headers. A request body is at most 1 KB.
- **Headers:** `cache-control: no-store`, `referrer-policy: no-referrer`, `x-robots-tag: noindex`, `x-content-type-options: nosniff`, and a Content-Security-Policy allowing only the page's own script, style and posters.
- **The listener runs only while a plan is live.** With no live plan the port is closed.
- A guest's name is outside text: shown to the owner as text, and marked as data if the agent ever reads ballots. No address is stored with a ballot.

### 5.3 Who can reach it

The listener is plain HTTP on the NAS, like the web app. That is the honest first version for a home NAS:

- **Guests on the home network or the owner's VPN** reach `http://<nas>:7879`. A token read off the home network lets someone change one film vote; that is the whole risk.
- **Guests elsewhere:** the owner may publish **only this port** through a tunnel or reverse proxy they already run, which adds HTTPS. The web app, its sign-in page and its API stay unpublished. Reelix opens no port to the internet and no tunnel by itself.
- The HTTP or HTTPS origin written into invitations is the setting `web.guest_url` (Settings → System, owner only like the rest of `web`). Empty: the host the owner's browser is using, with the guest port.
- Under Docker the port must be published; `docker-compose.example.yml` and `docs/install-with-agent.md` gain the line. Doctor checks the listener when a plan is live.

A dedicated HTTPS origin for guests, as the review asked for, cannot be required of every home NAS: it needs a host name and a certificate the guest's phone trusts. The separate port gives the same isolation of code and data, and lets an owner who has HTTPS put it in front. (Question 1.)

### 5.4 Counting

By code, the same every time:

1. The film with the most ticks wins.
2. A tie goes to the film with more favourites.
3. A tie still goes to the film placed higher. The owner approved that order when opening.

- **Voting closes at `closes_at` or when the owner closes it.** A ballot can be changed until then, as the page promises. When every ballot is in, the owner gets one notice with **Close now**; nothing closes by itself early.
- **The deadline** `closes_at` is the evening minus 24 hours by default. The agent may shorten the gap when the owner plans late, but never under 6 hours between closing and the evening, and at least one hour of voting. If that does not fit ("tonight at eight", said at five), no vote is offered: the agent says so and picks with the owner in chat.
- **Nobody voted:** the first film wins, and the notice says "nobody voted; I took my first pick". (Question 3.)
- **The owner votes** from the card or by telling the agent (`film_night.vote`, owner actors only). Their slot is always theirs; no invitation can take it.

## 6. From the winner to "ready"

### 6.1 One attempt per film, kept in the database

Fetching a film is an **attempt**: a row in `film_night_attempts`, made by the tick, never by the agent.

| State | Meaning |
| --- | --- |
| `choosing` | An agent job is queued or running to choose a release |
| `downloading` | A download was added; its hash is on the row |
| `filed` | It is in the library |
| `gave_up` | Ended, with the reason: no acceptable release, stalled, too slow, out of time, cancelled, the job failed |

- The table allows one attempt per plan and candidate. A film that was tried is never tried again by film night, whatever happened to the job.
- **The job cannot add a download with `download_add` for the plan.** Its prompt tells it to choose a release per the preferences note and call `film_night_fetch { plan, handle }`. That operation checks in code that the plan is `decided`, that the current attempt is `choosing` and belongs to a running job, that the cutoff has not passed, that the handle is for that film, and that no plugin hid the release. A failing check stops the fetch before it adds anything. Reelix serializes fetch, cancellation and fallback for each plan.
- **The cutoff holds while the release is being prepared.** Fetching the `.torrent`, checking space, a plugin's answer or a magnet's file list take time. The cutoff is looked at again before each step that changes the downloader. Past it nothing more is asked of the downloader, a transfer this fetch had added and not yet started is removed again, and the fetch fails.
- **A restart in the middle of a fetch.** The downloader call crosses a process boundary, so Reelix can stop after the downloader took the transfer and before the attempt kept its hash. On start the Activity ledger settles that fetch under the job it recorded. The downloader does not have the transfer: the fetch failed and the job may fetch again. It has it: the fetch is finished from that transfer, by the hash Reelix noted before the downloader call; the release's provider is not asked again, since it may now answer the same release with another torrent, or not answer at all. The transfer must be in the download folder and its own file list must pass the checks again (RAR-packed, plugins). Then the download is recorded (and started, if Reelix had added it paused and the cutoff has not passed), the attempt becomes `downloading`, and the job cannot fetch a second release for the film. When those checks fail, or the transfer has no file list yet, nothing is started or recorded and the fetch's outcome is `unknown` in Activity.
- So a job that wakes late (after the daily cap, after a fallback, after a cancel) finds its attempt `gave_up` and can add nothing. Cancelling a plan and falling back both set `gave_up` first, then move on.

### 6.2 The tick

The code-only `film_night_tick` runs every five minutes while a plan is live or a draft is waiting to expire. It decides nothing that needs taste.

| The tick sees | It does |
| --- | --- |
| `voting`, `closes_at` passed | Counts, sets `decided`, posts the "decided" notice |
| `decided`, the current film is owned | Checks its files exist: `ready` |
| `decided`, no attempt for the current film | Makes the attempt and queues one agent job for it |
| attempt `choosing`, its job ended without a download | `gave_up` (the job's own reason), fall back |
| attempt `downloading` | Reads `download.status`. Filed: `ready`. A reason to give up (below): `gave_up`, fall back. |
| `ready` | Posts the "ready" notice once, with the play link and whether subtitles are there. Six hours after `starts_at`: `done`. |

**Giving up on a film** when: no acceptable release (the agent's judgement, as for every download); the download is `stalled`, `gone` or `needs_agent`; the downloader's estimate, read after 20 minutes of downloading, ends after `starts_at` minus one hour; or the point of no return has passed (`starts_at` minus 2 hours) and it is not filed.

**Falling back** goes to the next film in the count's order that has no attempt, and after the three voted films to the reserves (positions 4 and 5) in their order. A reserve was proposed by the agent and seen by the owner in the draft, but nobody voted on it; the fallback notice names it. After the point of no return only an owned film can still be ready, so the tick goes straight to the best-placed owned film if there is one. If Reelix stops between giving a film up and moving on, the next tick moves on from the attempt it finds given up. If nothing is left, the plan stays `decided` and an urgent notice says plainly that nothing will be ready, with **Continue in chat**. Reelix keeps downloads it has already added. Film Night handles their fallback, so the normal stalled-download job does not start a second search for them.

**Subtitles do not hold the film back.** A film is `ready` when it is filed. `auto-subtitles` works as always; the "ready" notice says whether a subtitle in the owner's first wanted language is there, and one later notice is sent if it arrives before `starts_at`.

## 7. Operations, tools and screens

| Operation | Tool | Effect and who | What it does |
| --- | --- | --- | --- |
| `film_night.plan` | `film_night_plan` | write | Makes a draft from the sentence, limits and wishes; returns candidates |
| `film_night.propose` | `film_night_propose` | write | Sets or swaps the picks (§4.3); raises `revision` |
| `film_night.open` | none | write; `owner:web` only, in code | Starts voting on the revision shown (§5.1) |
| `film_night.vote` | through `reelix` | write; owner actors only | The owner's own ballot |
| `film_night.close`, `.cancel`, `.remove_ballot` | through `reelix` | write; owner actors only | Close voting now; cancel; clear one invitation's ballot |
| `film_night.fetch` | `film_night_fetch` | write; the attempt's own job only | Adds the chosen release for the current film (§6.1) |
| `film_night.show`, `.list` | `film_night_show` | read | A plan with ballots (names as outside text), attempts and its record. Never a token. |

"Owner actors only" is checked in the operation, not left to the prompt: the agent may propose and read, the owner decides.

- **Card** `film_night` in chat (§1), live from a new app event `{ type: "film_night", id, state }`.
- **Page** `/film-night/<id>`: the three films with their counts, the invitations (number, name, voted or not, Clear), **Copy invitations**, the attempts with the download's progress, and the plan's record, each step linking to its Activity row.
- **No entry in the navigation.** The page is reached from the card, the notices and a "Plan a film night" button on Trends that puts a draft sentence into chat. (Question 4.)

## 8. Security and privacy

- A guest can do three things: read three films' TMDB facts, write one ballot, read the result. The listener takes no id, no path and no free text besides a name, and shares no code path with the signed-in API.
- A leaked invitation lets a stranger change one ballot. The owner sees it and can clear it or replace all invitations.
- The owner's cookie is useless on the guest listener and a guest's token is useless on the web app.
- The nightly cleanup deletes guests' names and individual ballots 30 days after the plan ends. The plan, films and aggregate vote count stay as history.
- To the model go, as today, the owner's notes and library summary, in the owner's own conversation. Tokens never do; guests' names only if the owner asks the agent about the ballots.

## 9. Spending

- Picking the films costs what a chat turn costs; chat is not capped.
- Background model use is one agent job per attempt, so at most one per film and five per plan. They count as `background` and stop at the owner's daily cap like any job.
- If the cap holds a film-night job past the point of no return, the tick gives that attempt up as "out of time" and posts one urgent notice naming the limit. It does not go around the cap.
- Counting votes, the availability check, the tick and the guest listener use no model.
- TMDB: up to 12 calls when voting opens (three films, four languages), by code.

## 10. Languages

- Owner side: `film_night` keys in `packages/core/locales/<lang>.json` (notices, card texts) and a `filmnight` namespace in `packages/web/src/locales/<lang>/`.
- Guest page: its own small string file per language, built into the page. It follows the browser's languages (`navigator.languages`), falls back to English, and has a four-way switch at the top, remembered in that browser.
- Film facts come from TMDB in each of the four languages; a missing overview falls back to English.

## 11. Deliberately left out

- **Voting through the Telegram bot.** It would need nothing opened on the NAS, but it is the first path by which a stranger's tap is acted on by the bot, and needs a new plugin capability. It gets its own design after the web vote has been used for real. (Question 2.)
- Opening invitations without the owner: by the agent, by a job, or by a standing approval. [standing-approvals.md](standing-approvals.md) covers one plugin's clean-up and nothing of film night.
- Shows and anime as candidates: a film night is one sitting.
- Downloading all three in advance. Closing early by arithmetic.
- Ranked voting, vetoes, comments, guest accounts, remembering a guest between nights, learning the group's taste.
- Cleaning up after the night. Removing a film is the owner's decision.
- HTTPS, tunnels or port forwarding made by Reelix.

## 12. Decisions

| Question | Decision |
| --- | --- |
| How do guests connect? | Use a separate HTTP port on the home network or VPN. The owner can publish that port through an HTTPS proxy they already run. |
| Can guests vote through Telegram? | Leave that for its own design after web voting has been used. |
| What if nobody votes? | Take the first pick and tell the owner. |
| Does Film Night need a navigation entry? | Open it from the chat card, Inbox notices, or the button on Trends. |
| How many invitations? | Give each guest a separate invitation and reserve the owner's ballot. |
| Where are invitations copied? | Copy them from the signed-in web app. |
| Can voting close when everyone has voted? | Voting closes at the deadline or when the owner closes it. |
| What happens when it is too late to download? | Skip to the highest-ranked film already in the library. |

## 13. Build order

1. Tables, states, the count and the closing rules (§3, §5.4), with tests for ties, nobody voting, a vote crossing the close. No UI.
2. TMDB `discover`; candidates and the exact limits; `film_night.plan` and `.propose` with the id check and the three-way availability check. Still no UI: tried from the command line.
3. Mock-ups of the card, the page and the guest page through Stitch; the owner picks.
4. The chat card in `draft`; `film_night.open` for `owner:web` with the revision check; invitations and their signed-in route.
5. The guest listener and page in four languages. Tests: unknown, dead and replaced tokens answer alike; the port is closed with no live plan; nothing of the web app is served on it and no token works on the web app; a write without the exact `Origin` is refused; forwarded headers change nothing; the limits.
6. Attempts and `film_night.fetch` (§6.1), with tests for a job that wakes after a fallback, after a cancel and after its run ended; a hidden release; a handle of another title.
7. `film_night_tick`: closing, attempts, giving up, falling back, `ready`, `done`; the four notices; the play card. Tested with a fake downloader that stalls and one that is slow.
8. The page `/film-night/<id>`, the button on Trends, `web.guest_port` and `web.guest_url` in Settings, the Compose example and the install skill, Doctor's check.
9. README, website (four languages) and screenshots.

## 14. Changed after review (2026-12-07)

| Was | Now | Why |
| --- | --- | --- |
| Public routes added to the web app, limits copied from the login limiter | A guest listener of its own; no forwarded headers; exact `Origin` for writes | The app's cookie exceptions, header-dependent cross-site check and `X-Forwarded-For` trust would have been inherited |
| One shared link, a voter key in the browser | One invitation per guest, the ballot bound to the token; the owner's slot reserved | A shared link limited slots, not voters |
| Voting closed early by arithmetic | Only at the deadline or by the owner | It contradicted "you can change your vote" |
| The agent could open voting with an approval; the link was returned by an operation | `owner:web` only; tokens never in a tool result | `recordOutput` hides a value from the ledger only |
| Job `dedupe` kept one attempt per film; the job called `download_add` | An attempts table; `film_night.fetch` checks plan, attempt, title and visibility in code | `dedupe` does not see ended runs; a late job could add after a fallback |
| Telegram voting in the first version; a standing approval for opening | Both left out | Smaller first version |
| A two-hour wait for subtitles; 3-hour lead time | Subtitles never hold "ready"; at least 6 hours between closing and the evening | The times could not all hold |


## Implementation status

- Migration 21 in `packages/core/src/db.ts` stores plans, localized TMDB facts, invitation hashes, aggregate vote counts and fetch attempts. `packages/core/src/film-night.ts` checks the limits, revision, vote and fetch rules.
- `packages/server/src/film-night-guest.ts` serves the voting page and its four-language assets from `packages/server/src/film-night-guest/`. The signed-in copy route in `packages/server/src/http.ts` generates fresh links. The Compose files, install skill, Settings and Doctor cover the guest port.
- `packages/server/src/film-night.ts` closes voting at its deadline, follows the download, falls back and sends notices. The tick closes a plan six hours after the evening even if no film became ready.
- The chat card and `/film-night/<id>` page live under `packages/web/src/components/filmnight/` and `packages/web/src/screens/FilmNightScreen.tsx`. The Trends button starts a chat draft. The standalone guest page follows the browser's language and colour scheme.
- Automated tests in `packages/core/test/film-night.test.ts` and `packages/server/test/film-night.test.ts` exercise the count, strict routing, ballot isolation, token replacement during a write and the download lifecycle. The guest form was also exercised in Chromium at phone width.
- After review (2026-12-08): the fallback goes on to the reserves (§6.2); a tick moves on from an attempt a restart left given up (§6.2); `film_night.fetch` carries its cutoff into `addDownload` (`notAfter` in `packages/core/src/downloads.ts`) and its reconcile step runs under the recorded job and asks the downloader (§6.1; `reconcileAction` in `packages/core/src/registry.ts` passes the ledger's actor).
- Guest voting over Telegram remains deferred. The agreed implementation used existing components without Stitch. Live verification on the NAS with the owner's services and an external HTTPS proxy remains pending. The README and the website describe it; the Trends screenshot shows its button. The card and the page have no screenshot: the demo's TMDB offers only made-up candidates with no releases, so a plan cannot be proposed there.
