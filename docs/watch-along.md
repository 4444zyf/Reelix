# Watch-along companion

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [trends.md](trends.md) §2.1 (whose watch history counts), [web-app.md](web-app.md) (play links, the phone app), [subtitle-translation.md](subtitle-translation.md) (reading subtitles), [models.md](models.md) (roles), [plugins.md](plugins.md) §7.7 (the media server seam), [voice.md](voice.md).

## 1. What it is

While something plays in Jellyfin, Reelix knows the title and the position. The owner picks up the phone and asks:

- "Who is that?"
- "What did I miss in the last ten minutes?"
- "Who is this character again?"
- "Remind me what happened before this episode."

**The guarantee, exactly.** The model that writes a watch answer is given only the material of §4.1: subtitle lines that have ended by a position the owner has seen and accepted, and for a show, summaries of earlier episodes. It is given nothing from later. This is a restriction on what one model call receives, enforced by code. It is not a promise that no answer can ever contain a spoiler; §4.3 lists what it does not cover.

Why: this is the moment a media copilot is most wanted and no media server offers it. Reelix already has the three parts: the library file, its subtitles, and a model.

### What the owner sees

| Where | What |
| --- | --- |
| **Chat screen (web and phone app)** | When the chat screen opens and something is playing, a slim line above the composer: "Watching *Dune* · 1:12:40". A tap opens the **watch panel**. |
| **The watch panel** | A sheet over the chat: the title and the position, with an "earlier" control to correct it; three quick questions (Who is in this scene? · What did I miss? · The story so far) and a field for any other. The answer appears in the panel with the position it was cut at and, for people, a row of faces (actor photo, actor, character). A speaker button reads the answer aloud. |
| **Telegram** | `/watch` and a question. The bot answers in text: the answer, the position, then "Actor as Character" lines. `/watch` alone lists what plays; `/watch at 1:02:30 …` gives the position (needed when the report is old); `/watch 2 …` picks the second of several; `/watch summarise` starts the missing summaries. |
| **Nothing playing** | The line is absent. "The story so far" for a show still works from its title page (§6). |

A panel or `/watch` question goes straight to the watch handler (§5). The chat agent does not see it, and the handler's answer is shown as it is. There is no new screen and no navigation entry.

## 2. What exists today

| Part | Where | State |
| --- | --- | --- |
| The media server seam `reelix:media.server@1`: `info`, `libraries`, `users`, `changed`, `refreshAll`, `items`, `episodes`, `nextUp` | `packages/plugin/src/seams.ts`, `packages/core/src/media-server.ts` | No method reads what is playing now. |
| The `jellyfin` plugin: `/System/Info`, `/Library/Media/Updated`, `/Library/Refresh`, `/Users`, `/Items?userId=`, `/Shows/NextUp`, `/Shows/{id}/Episodes`, `/Library/VirtualFolders` | `plugins/jellyfin/src/client.ts`, `index.ts` | Never calls `/Sessions`. `nextUp` is per user, covers every show that user started, and includes half-watched episodes (`enableResumable=true`). |
| Whose history counts: `watch_users`, else the only user, else the administrators | `chooseWatchUsers` in `packages/core/src/media-server.ts` | Reused as "whose playback counts". |
| Paths between Jellyfin and Reelix | `ourServerPath` in `packages/core/src/media-server.ts` | Reused to find the library file of what plays. |
| The `players` plugin: links into Infuse, Swiftfin, Jellyfin web | `plugins/players/src/index.ts` | Links only. |
| Reading SRT, WebVTT and ASS into timed lines (`Cue`: `start`, `end`, `text`, `kind`) | `packages/core/src/subtitles/cues.ts` | Reused as it is. |
| A video's text subtitles, next to it or embedded; picture tracks listed as unusable; Reelix's own translations excluded; extraction with ffmpeg | `translationSources`, `pickSource`, `loadSource` in `packages/core/src/subtitles/translate.ts` | Reused. `pickSource` prefers the asked language, then English, puts forced tracks last and prefers a file over a track in a tie. |
| One question, one answer, no tools, with role fallback and spend recording | `ModelRouter.complete` in `packages/server/src/models.ts` | Reused. It checks no daily cap itself. |
| Season data from TMDB, **with every episode's overview** | `packages/core/src/seasons.ts`, operation `title.season` | The chat agent can read it. Matters for §4.3. |
| The table `lookups` (key, result, expiry) | `packages/core/src/db.ts` | Created; nothing reads or writes it today. TMDB credits are not fetched anywhere. |
| The chat agent has a shell and file tools in every thread | `packages/server/src/agent/host.ts`, design §4.2 | Matters for §4.3. |

## 3. Learning what plays and where

### 3.1 A read when asked, no polling

Reelix asks Jellyfin only when the chat screen opens or comes to the front, when the panel opens, and when a question is asked. There is no timer, no job and no stored "now playing" state.

### 3.2 The seam gets one method

`MediaServer.playing(call): Promise<ServerPlaying[]>`

```
ServerPlaying = {
  sessionId: string        // the server's own id for this playback session
  userId: string
  itemId: string
  kind: "movie" | "episode"
  showId?: string; season?: number; episode?: number
  path?: string            // the file of the version being played, as the server names it
  positionS: number
  reportedAt?: string      // when the player last reported; absent when the server has no report
  durationS?: number
  paused: boolean
}
```

Sessions with nothing playing are left out. The device name, the client name and the network address never cross the seam.

### 3.3 The `jellyfin` plugin

- `GET /Sessions?activeWithinSeconds=600` with the API key the plugin already has.
- From each session: `Id`, `UserId`, `LastPlaybackCheckIn`, `NowPlayingItem` (`Id`, `Type`, `SeriesId`, `ParentIndexNumber`, `IndexNumber`, `RunTimeTicks`) and `PlayState` (`PositionTicks`, `IsPaused`, `MediaSourceId`).
- The path of the version being played comes from a separate item request (`Fields=Path,MediaSources`), matched by `MediaSourceId`.

Checked on 2026-12-07 in Jellyfin's source (`master`): the route and its parameters (`SessionController.cs`); the fields of `SessionInfoDto` and `PlayerStateInfo`; an API key sees every user's sessions; a client's progress report sets `PlayState.PositionTicks` and `LastPlaybackCheckIn` (`SessionManager.cs`).

Built against a fake server (`plugins/jellyfin/test/fake-jellyfin.ts`) and answers written in Jellyfin's shapes (`plugins/jellyfin/test/check.ts`). Jellyfin writes "no report" as the year 1; that becomes no `reportedAt`. A session whose `MediaSourceId` names none of the item's versions, with several versions, has no `path`; with one version and no `MediaSourceId`, that version's path is used. Sessions playing anything but a film or an episode (music, live TV) are left out.

Assumed, not checked: which fields `NowPlayingItem` carries in a session; how media sources are listed for an item with several versions; how often each player reports. Other projects' notes say 5 to 10 seconds. Infuse is the owner's first player and its reporting is not documented.

### 3.4 From a session to a file, and choosing a session

1. Keep the sessions of the watch users (`chooseWatchUsers`). Nobody else's is read into an answer or shown.
2. Map the playing version's path to Reelix's own (`ourServerPath`) and find the row in `files`: the title, season and episode. When the version cannot be matched to one file but lies in the folder of exactly one filed title (another version Reelix did not file), the session is shown with that title and the server's season and episode, and no subtitle lines are used (§4.4). Without a path (§3.3) the title cannot be told: as in 3.
3. An item Reelix has not filed is shown as "playing, but not a title Reelix has filed", and cannot be asked about.
4. `watch.now` gives each session a **reference**: a random id kept in memory for ten minutes, bound to the session id, the item, the version's path, the file and the position shown. The panel and Telegram choose by reference. Two plays of the same film are two references.
5. `watch.ask` reads Jellyfin again and refuses a reference ("this changed, look again", `watch_changed`) whose session has ended, now plays another item or another version of it, or whose player is now **behind** the position that was shown: after a jump back, what was shown is ahead of the screen. This holds even when the owner sends a position with the question. The panel then reads again and shows the new position; nothing typed or accepted for the old one carries over.

### 3.5 A confirmed position

The cut uses the position **the owner was shown**, the one bound to the reference: the whole second on the screen, never the fraction of a second behind it (a report of 20:00.9 is shown and cut as 20:00). It never uses a later reading the owner has not seen.

- A report less than 30 seconds old: the position is shown and asking is the confirmation. This is judged again when the question arrives: a report that has grown older than 30 seconds since it was shown (a player that stopped reporting) is answered with `confirm_position`, and the owner confirms or corrects first.
- An older report, or none: the panel asks first, "The player last reported 1:12:40, four minutes ago. Still there?", with the "earlier" control. Nothing is cut until the owner accepts or corrects it. A player that jumped back and has not reported since is the case this is for: its last report is ahead of the screen.
- Reelix never adds elapsed seconds to a report.

### 3.6 When no player reports

The owner chooses the title and gives the position in the panel (from the title page: "Ask while watching"). The cut works the same way.

## 4. The boundary

### 4.1 What the direct call is given

`watch.ask` builds one request for a model call with **no tools**. Code assembles it. This table is the whole of it.

| Material | Film | Episode |
| --- | --- | --- |
| Subtitle lines | every line with `end ≤ position`, from the file being played | the same, for this episode |
| Earlier story | none | the stored summary (§6) of each episode before this one, in order |
| Names | credits entries whose character name occurs in those lines (§4.2) | the same, from this episode's credits |
| Facts | title, year, the position, the owner's language | the same, with season and episode number |

Not given, ever: the film's overview; this episode's overview, name or summary; anything of a later episode; the series-wide cast; the running time.

Rules in code, each with a test:

- A line is included when it has **ended**. A line still on screen is not: its text may run past what has been said.
- Karaoke and drawing lines (`kind: "keep"`) are dropped. Signs stay.
- Each line carries its time, so "the last ten minutes" is the model's reading of the times.
- Above 120,000 characters of lines the earliest are dropped and the request says so.
- Subtitle text is outside text, marked as data. With no tools, a line that reads like an instruction can bend one answer and nothing else.

### 4.2 Names without giving names away

TMDB's credits list everyone in a film, including a surprise guest in the last scene, and a character's name can itself give something away. So the model gets a credits entry only when a word of its character name (three letters or more, or two Chinese characters) occurs in the lines it is given. Code does the match. The faces row shows exactly those entries the answer names.

This loses people nobody has named yet. The answer then says it cannot tell from the dialogue so far. The panel has a link, "Show the full cast (may give things away)", which shows TMDB's list without any model. The owner chooses.

Credits are kept in `lookups` under `tmdb:credits:<movie|tv>:<id>[:<season>:<episode>]:<language>` for 30 days.

### 4.3 What is not covered

1. **The model's own memory.** It may know how a famous film ends. The request tells it to answer only from the material and to say "not shown yet" otherwise. That is an instruction.
2. **The chat agent.** A watch question typed into ordinary chat reaches the agent. It has a `watch_ask` tool and is told to use it and add nothing. But it also has a shell that can open the subtitle, and `title.season`, which returns every episode's overview. What the agent itself writes is outside the guarantee. The panel and `/watch` are the covered routes, and the line above the composer leads to the panel for that reason.
3. **Subtitles that run ahead.** A badly timed subtitle, or a line that names something a moment before it is shown, is passed on as it is.
4. **A wrong position accepted by the owner.**

### 4.4 Which subtitle, and none

Watch-along has its own listing on top of `translationSources`; translation's rules do not change.

- Order: the owner's language, then English, then any other text subtitle; a file before a track in a tie (`pickSource`).
- A forced track is not used: it holds only the foreign-language lines.
- A subtitle file is a video's only when its name is the video's whole name, then nothing but language and flag tags (`.en`, `.zh-Hans`, `.chs&eng`, `.简体`, `.default`, `.forced`, `.AI.fr`), then the extension, and no other video in the folder has a longer name that also fits. `Show.S01E01-extra-S01E02.en.srt` is not the subtitle of `Show.S01E01.mkv`. In doubt the file is not used, and is listed with the reason. The same rule now holds for translation's sources (`isSidecarOf` in `subtitles/translate.ts`): a subtitle of something else is no better translated than read.
- A Reelix translation (`….AI.xx.ass`) is used when nothing else is usable. Only here; translation still never reads its own output.
- An embedded track is extracted once with ffmpeg and kept in `cache/watch/`, named by a hash of the video's path, size and modification time and the track number (hashing a whole video would read gigabytes).

| Case | What happens |
| --- | --- |
| No text subtitle, or only picture-based tracks (PGS, VobSub) | The answer is made from the earlier summaries alone and says it had no dialogue to read, and why. For a film there is nothing to answer from, and the panel says so and offers "Ask the agent to find a subtitle". |
| The playing version matched no file | The same. |

Text recognition and speech-to-text of the film's sound are not part of this.

## 5. Operations

| Operation | Effect | Who | Answer |
| --- | --- | --- | --- |
| `watch.now` | read | panel, agent (`watch_now`), CLI | Each watch user's session: reference, title, season and episode, position, age of the report, paused. No user or device names. |
| `watch.ask` | read | panel, `/watch`, agent (`watch_ask`), CLI | Input: a reference (or a title, episode and position the owner gave) and the question. Answer: the text, the cut, the people. |
| `watch.recap` | read | title page, panel, agent (`watch_recap`), CLI | The story before a boundary (§6), or what is missing for it. |
| `watch.summarise` | admin | the owner only: a button in the panel, the title page, or Telegram | Makes the missing episode summaries for a show up to a boundary, as the background job `watch_summarise`. Not open to the agent. From Telegram only on a channel allowed to approve (its messages count as the owner's). |
| `watch.cast` | read | the panel's "Show the full cast" (§4.2), CLI | TMDB's whole cast of the film or the episode, without any model. Not a tool. |

Where the code goes: `packages/core/src/watch.ts` (session to file, references, the cut, the name match, assembling the request, the summaries' store), `packages/server/src/watch.ts` (the operations, which need the model router, as `model.test` does, the summaries' job and `watchCommand`, the `/watch` handler), `playing` in the `jellyfin` plugin, `credits` in `clients/tmdb.ts`. `ChatBridge` routes a message that starts with `/watch` to `watchCommand` instead of the agent. The panel calls the operations through `/api/ops` like every screen; read operations leave no ledger row, so a panel question is kept nowhere.

A panel answer is not written into any conversation. An answer through the agent's `watch_ask` is a card in that thread, like any tool result.

## 6. Recaps: "previously on"

- **A summary per episode**, made from that episode's own subtitle and nothing else, by one direct call (role `background`). About 150 words in the owner's language. Made this way it cannot contain anything later.
- **Kept** in a new table `episode_recaps` (`title_id`, `season`, `episode`, `language`, the subtitle's hash, the text, the model; migration 18). The hash is of the subtitle file's bytes, or for an embedded track the same key as its cache (§4.4). A changed subtitle or another language makes a new one.
- **The boundary is exclusive.** A recap "before S2E5" uses S1E1 to S2E4. The episode being played, or the half-watched one `nextUp` names, is never inside it.
- **Whose boundary.** An explicit one always works ("before S2E5"). An implied one needs a show and one viewer: `nextUp` of that watch user, filtered to that show. With several watch users, `watch.recap` answers with their names (`whose`) and does not guess. The panel always sends an explicit boundary: the episode playing, or on the title page the episode the owner sets, filled in from where the player says they stopped.
- **Making summaries is bounded.** `watch.ask` and `watch.recap` make at most two missing summaries themselves, the two nearest the boundary, enough for a show followed week by week. The estimate is about 6,500 tokens per missing episode. More than two: they answer with what exists and say "38 earlier episodes are not summarised, about 250,000 tokens", and the owner starts `watch.summarise` with a button. The agent cannot start it, and a `confirm` in a tool call is not consent.
- **The recap** is one call (role `chat`) over the summaries before the boundary; the last three episodes in more detail.
- **A file that holds several episodes is never summarised.** Its summary would be of the whole file, so it could tell episodes after the boundary, and where one episode ends in it is not known. Its episodes are named as not covered ("in a file with other episodes", `several_episodes`), unless the library also has the episode in a file of its own.
- An episode with no text subtitle has no summary. The recap names the episodes it could not cover. TMDB's overviews are not used in their place: they are written to tease, and their accuracy cannot be checked.

## 7. Models, cost and limits

| Call | Role | Scope |
| --- | --- | --- |
| The answer of `watch.ask`, the recap | `chat` | `watch` |
| One episode's summary | `background` | `watch` |

Time limit 60 seconds per call. No new role. `watch` is a new `SpendScope` (`packages/core/src/spend.ts`).

Rough sizes, from line counts and not measured: an episode 30 minutes in, about 3,000 tokens of lines and 200 per earlier episode; a film one hour in, about 10,000; a film near its end, about 25,000. The answer is about 200. A panel question is one call; through the chat agent it is that call plus the agent's turn.

`ModelRouter.complete` checks no cap. `watch.summarise` therefore checks the background daily limit itself before each summary and stops with a notice when it is reached, keeping what is done. What counts against that limit in this check is today's `background` and `watch` spending together, so the summaries are inside it although they are recorded under `watch`. Single questions have no limit of their own: each is one small call the owner just asked for.

## 8. Privacy and security

- **To the model provider:** the title, the position, the subtitle lines before it, the matched names. No user names, device names or addresses.
- **Kept by Reelix:** the episode summaries; the extracted subtitle in the cache. No "now playing" state and no history of positions.
- **Not kept:** panel questions and answers. They are gone when the panel closes.
- **Kept, with the position in them:** an answer given through the agent's `watch_ask` (in that conversation), and every `/watch` exchange (in Telegram, on Telegram's servers).
- **Other people.** Only watch users' sessions are read.
- **Telegram:** only the paired owner reaches `/watch`, as for chat.
- **Secrets:** none new.

## 9. Languages

Every string is in en, zh, fr and ru: the line, the panel, its questions and its position check (`packages/web/src/locales/*/chat.json`), and the texts for `/watch` and failures (`packages/core/locales`). Answers and summaries are in the owner's language whatever the subtitle's. Credits are asked from TMDB in the owner's language; the name match (§4.2) works only when the subtitle and the credits spell a name the same way, which a Chinese subtitle and TMDB's Chinese credits often do not.

**Speech.** A watch answer is not read aloud by itself. Its speaker button reads the answer's text with the device's voice, as [voice.md](voice.md) §6 does for chat; the faces row is never read. The panel's question field has the same microphone as the composer when voice is set up.

## 10. Left out

- **A frame of the scene sent to the model.** See question 3.
- **Live updates** (Jellyfin's WebSocket) and any background watching of playback.
- **Reading picture subtitles; speech-to-text of the film.**
- **Overviews from TMDB** as story material, for films and episodes alike.
- **Binding the chat agent**: taking its shell or `title.season` away during playback.
- **Trivia, an actor's other work, controlling playback.**
- **Other media servers.** Only `jellyfin` provides `playing`.
- **Summaries made ahead of time.**

## 11. Decisions

Agreed on 2026-12-08, each with the recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | The guarantee covers only the panel and `/watch`; ordinary chat is best effort. | **Yes.** |
| 2 | Names only for characters already named in the dialogue; the full cast one deliberate tap away. | **Yes.** |
| 3 | A frame of the current scene to a model that reads pictures? | **No, not in this version.** |
| 4 | A report older than 30 seconds: confirm the position first. | **Yes.** |
| 5 | The line above the composer reads Jellyfin each time the chat opens. | **Yes.** |
| 6 | Whose playback counts? | **The same people as `watch_users`.** |
| 7 | More than two missing summaries need the owner's button, with the count and an estimate, within the background daily limit. | **Yes.** |
| 8 | No TMDB overviews as a stand-in. | **Agreed.** |

## 12. Build order

1. **`playing`** in the `jellyfin` plugin with its fake and tests. Try it against the real Jellyfin with Infuse, Swiftfin and Jellyfin web: what is reported, how often, what a jump back looks like. Write the results into §3.3.
2. **Session to file, references and choice:** path and version mapping, several sessions, unknown items, a reference refused after the session changed. Then `watch.now`.
3. **The cut:** ended lines up to a position, from a file and from a track; watch-along's own subtitle listing; the cache; the cap. Tests that nothing ending after the position can appear.
4. **TMDB credits** in `lookups`, and the name match.
5. **`watch.ask`** for a film: the request, the direct call, the `watch` scope. Tests with a fake model that the request holds exactly §4.1.
6. **The watch panel** with the position check, and the line above the composer. Four languages.
7. **`/watch`** through `ChatBridge`.
8. **Summaries:** the table, the two-summary bound, `watch.summarise` with its button and limit check, the exclusive boundary, `watch.recap`. Then episodes in `watch.ask`.
9. **The agent's `watch_ask` tool** and its prompt lines, last, as the best-effort route.
10. Try a whole evening with the real model; update this document, the README and the website.

## Implementation status

Built on 2026-12-08, steps 1 to 9 of §12. Of step 10, the README and the website describe it; the evening with the real model, Jellyfin and the players is not done, and there is no screenshot, since the demo's Jellyfin plays nothing.

| Part | Where |
| --- | --- |
| `MediaServer.playing` (optional method), its check and the conformance line | `packages/plugin/src/seams.ts`, `packages/core/src/seams.ts`, `packages/plugin-testing/src/index.ts` |
| `/Sessions` and the played version | `plugins/jellyfin/src/client.ts`, `index.ts`; fake `plugins/jellyfin/test/fake-jellyfin.ts`, recorded answers `test/check.ts` |
| Sessions to files, references, the cut, watch-along's subtitle listing and cache, credits in `lookups`, the name match, the requests, the summaries and the recap | `packages/core/src/watch.ts`; `extractTrack` and `isAiFile` shared with translation in `subtitles/translate.ts`; `credits` in `clients/tmdb.ts`; scope `watch` in `spend.ts`; table `episode_recaps` (migration 18) |
| `watch.now`, `watch.ask`, `watch.recap`, `watch.summarise` (job `watch_summarise`), `watch.cast`, `/watch` | `packages/server/src/watch.ts`; `ChatBridge` in `chat.ts`; the agent's prompt line in `agent/prompt.ts`; a `watch` card for `watch_ask` in `agent/tools.ts` |
| The line above the composer, the watch panel, "Ask while watching" on the title page, the agent's watch card | `packages/web/src/components/watch/WatchPanel.tsx`, `lib/speak.ts`, `chat/ChatPane.tsx`, `cards/ChatCard.tsx`, `screens/TitleScreen.tsx` |
| Strings in four languages | `packages/web/src/locales/*/chat.json` (`watch`), `packages/core/locales/*.json` (`watch`) |
| Tests | `packages/core/test/watch.test.ts` (the cut, the names, the request's whole content, stale and changed sessions, episodes, gaps, recaps; after review 3: whose subtitle a file is, a later episode's subtitle never read, files of several episodes, the cut at the shown second, a jump back, another version and a report grown old), `plugins/jellyfin/test/jellyfin.test.ts` (`playing`), `packages/server/test/watch.test.ts` (`/watch`, the summaries' limit, the tools) |

Not built or not checked, and why:

- **Not tried against a real Jellyfin** (none runs here): what Infuse, Swiftfin and Jellyfin web report and how often, a jump back, a session's `NowPlayingItem` fields, an item with several versions (§3.3). Needs the owner's server and players.
- **Embedded subtitle tracks** were not exercised: there is no ffmpeg or ffprobe where this was built, so only subtitle files next to the video were tested.
- **The model's answers** were tested with a fake model only; how well a real one keeps to the material is for step 10.
- **The speaker button** uses the device's own voice (`speechSynthesis`, local voices only, the language rule of [voice.md](voice.md) §6.2), built here because voice is not built yet. The panel's microphone waits for voice.
- **"Ask the agent to find a subtitle"** puts a request in the composer for the owner to send; it does not send it.
- **The watch panel is a new screen** made from existing components and tokens, not designed in Stitch.
