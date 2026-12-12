# Tracker strategy: improving accounts, not only keeping them

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [sites.md](sites.md) (Tracker accounts; its decision 22 left this to "a later document"), [plugin-pages.md](plugin-pages.md) §2.6, [plugins.md](plugins.md) §7.5 (the downloader seam) and §10.3 (proposals).

## 1. What it is

Today Reelix keeps a tracker account alive. This lets it make the account better.

- The owner gives a site a **goal**: a ratio to reach, or an amount of upload to gain.
- Reelix looks for **free torrents** on that site that are worth seeding, and offers a **plan**: which torrents, why, how large, what it expects to gain.
- The owner approves the plan in the web app. Reelix downloads the torrents into a folder of their own, seeds them through the active downloader, and watches them.
- When the goal is reached and each torrent has met the site's seeding rule, Reelix offers to remove them.

Why: a low ratio is the commonest way to lose a private-tracker account, and repairing it by hand means reading promotion marks, rule pages and seeding times every day. That is reading and judging, which a model does well, inside a few exact limits, which code does well.

**What can go wrong is the point of this design.** A download that turns out not to be free lowers the ratio it was meant to raise. A torrent removed early is a Hit-and-Run. Both hurt the account more than doing nothing. So throughout: when Reelix is not sure, it does not start; when it is no longer sure, it stops; and what it cannot know is refused, not guessed.

**The first version is deliberately small:** one site whose pages have been checked live, one shape of seeding rule, one torrent downloading at a time. Everything else is refused until it has its own check.

### What the owner sees

- **Web.** The Tracker accounts page shows each site's goal, progress, the torrents held and the space used (§8). A plan is a card in the Inbox with one tick per torrent, approved there.
- **Chat.** "Get my ratio there to 1.5" sets the goal and asks for a plan. "What are you seeding for my accounts?" reads the status. "Stop the strategy" is the kill switch. The assistant cannot approve a plan, switch the feature on, or resume it.
- **Telegram.** A notice that a plan is waiting, and the stop report, as urgent notices. **A plan is not approved from Telegram**: plugin proposals have no decision path there today (`answerInbox` in `packages/core/src/inbox.ts` refuses them), and this design adds none.

## 2. What exists today

| What | Where | What this design uses it for |
| --- | --- | --- |
| A signed-in browser profile per site, kept between visits | `plugins/sites/src/index.ts`, `ctx.browser` | Every page read below; no new sign-in path |
| The latest figures: upload, download, ratio, bonus, seeding count, H&R count, class, warned | `plugins/sites/src/stats.ts` (`parseStats`), the plugin's store under `site:<origin>` | The goal's progress; the tripwire of §5.3 |
| 30 days of daily upload, download, ratio, bonus and seeding count. **Class, warned and H&R are kept only as the latest reading.** | `Day` and `State` in `plugins/sites/src/index.ts` | The progress line |
| Engines `nexusphp` and `mteam`: sign-in, check-in, the figures page | `plugins/sites/src/engines.ts` | `nexusphp` gains the reads of §6 |
| Search rows with a promotion as `downloadFactor` and an H&R mark as `attrs.hnr` | `plugins/sites/src/search.ts` (`release`) | A first, coarse hint that a torrent is free |
| Fetching a `.torrent` inside the signed-in page, by `[origin, id]` | `fetchTorrent` and the indexer's `fetch(ref)` in `search.ts` | How a strategy torrent is fetched; the passkey stays in this path |
| Search pace: one per site per 10 s, 200 a UTC day | `INTERVAL`, `DAILY_LIMIT` in `search.ts` | The same counter covers the new page reads |
| The downloader seam: `add` with a mark and a folder, `list`, `get`, `stop`, `start`, `remove` | `packages/plugin/src/seams.ts`, `plugins/qbittorrent/src/index.ts` | Holding the torrents |
| A transfer's `ratio`, `seedingSeconds`, `etaSeconds`, `left`; a tracker's error, which the qBittorrent plugin adds in `get` only, not in `list` | `Transfer`; `get` in the qBittorrent plugin | Seeding time, the time rule of §5.2 |
| Reading a `.torrent`: its hash, files and sizes | `parseTorrent` in `packages/core/src/torrent.ts` | The real size, before anything is added |
| The check that a transfer landed in the folder asked for | `outsideDownloads` in `packages/core/src/downloads.ts` (#24) | The same check for the strategy folder |
| One question to the owner's model, no tools, under the plugin's budget | `ctx.model.complete` | Choosing among candidates; reading rule pages |

Five facts in the code decide the shape of this design:

1. **A plugin cannot reach the downloader.** `PluginContext` has none; a plugin runs core operations it lists in `uses.runs`. `download.add` records a library download and marks it `reelix`, which a strategy torrent must never be. Holding is therefore new core code.
2. **A `write` operation needs no approval.** The registry asks for an approval record only when a plugin runs a `destructive` operation (`runRegistered` in `packages/core/src/registry.ts`), and the assistant's `reelix` tool can call any operation by name (`packages/server/src/agent/tools.ts`). A plan step that is "a write operation the proposal happens to call" could be called without the plan. So the approved step lives in core and is used up there (§7).
3. **Reelix's own entry points would touch a strategy torrent.** `adoptScan` offers every transfer not in `downloads` and not marked `reelix`. `download.adopt` and `adoptApply` mark and register a transfer directly. `download.pause`, `download.resume` and `download.remove` accept a full hash that has no row (`resolveHash` in `packages/core/src/ops/media.ts`). All are fenced (§3).
4. **The seam does not say enough.** `freeSpace` is optional and is the free space at the downloader's default folder, with no capacity. `Transfer` has a ratio and no count of bytes uploaded or downloaded. There is no speed limit and no category.
5. **Nothing reads a promotion's end time or a per-torrent seeding record today.**

## 3. Kept apart from the owner's media

Strategy torrents are disposable data that Reelix chose. They are never media.

**One record decides.** The table `strategy_torrents`, keyed by downloader and info-hash, is written *before* the transfer is added (state `adding`). A hash in it is a strategy torrent everywhere in Reelix, whatever its tags say.

| Where | Rule |
| --- | --- |
| On disk | One folder, the setting `strategy.folder`: inside `media_root`, outside `downloads` and every library folder, or saving it is refused. Reelix puts a `.ignore` file in it, as `library.ts` does for the trash, so Jellyfin skips it. |
| In the downloader | The mark `reelix-strategy`, never `reelix`. In qBittorrent that is a tag. No category: a category brings its own save path, and Reelix switches Automatic Torrent Management off on every add for that reason (#24). |
| Reelix's records | Never a row in `downloads`: the completion watcher never files it and `download.status` never lists it. |
| Every entry point | `download.add`, `download.adopt`, `adoptScan`, `adoptApply` (also for plan items given by hand), `organise`, `download.file`, `download.pause`, `download.resume` and `download.remove` refuse a held hash, or a path under `strategy.folder`, with `held_by_strategy`. |
| Reelix's entry points, again | `download.pause`, `download.resume` and `download.remove` also read the transfer and refuse one that carries the strategy's mark or lies in `strategy.folder`, so a transfer whose record was lost is still not handled as a download. |
| A torrent the owner already has | Before adding, the downloader is asked for the hash. If it is there, the step ends as "already in the downloader" and **nothing about that transfer is changed**: no mark, no folder, no start. The same when `add` answers `duplicate`, and when the transfer that appears after the add does not carry the strategy's mark: then the owner added the same torrent in between, and it is theirs. |
| Claiming a transfer | After `add`, the transfer is read back. It is the strategy's own, to start or to delete, only when all four hold: its record, the mark `reelix-strategy`, stopped as it was asked to be added, and its folder inside `strategy.folder`. With the mark but elsewhere: removed **without** its files, the step fails; if that removal fails, the record is kept, its stop is wanted and the owner is told. With the mark but running: stopped, kept, never started, the step fails. |
| Files are deleted | Only for a transfer that is under its record, carries the mark and lies in `strategy.folder`, checked at that moment by a read taken just before the removal: after a claim when the step cannot go on (nothing has downloaded; the transfer must also still be stopped), in a release plan, and by the owner's hand. Never when the downloader could not be read, and never as a fallback after another removal failed. A claimed transfer that this last read shows changed or cannot show is kept, its stop wanted, the step failed. |
| An add whose outcome is not known | The downloader failed or did not answer during the add, or the transfer could not be read back. The `adding` record **stays**: it keeps the fence, its place in the budget and the one download slot, and the owner gets a notice. The tick then compares it with the downloader: a transfer with the mark is held, stopped and reported, never started; one without the mark is the owner's and the record is let go; no transfer for 15 minutes while the downloader answers, and the record is let go. The same after a restart in the middle of an add. |
| When the active downloader changes | The kill switch. The stop of a download in the old downloader is recorded and asked of that downloader, as long as its plugin runs; the record keeps its state and its downloader. Back under its own downloader it is stopped again if it runs. |
| A stopped download that runs again | A downloader restart or a resume by hand can start an unfinished transfer whose stop was confirmed. The tick then counts it as downloading again, clears the confirmation and asks for the stop until the downloader shows it. |
| A held transfer that is gone, outside the folder or without its mark | The kill switch, and a report. An unfinished one that was gone has its stop recorded first, so when it comes back it is stopped, not left running under a record that says "stopped". A transfer with the mark and no row is not Reelix's to touch: reported, left alone. |

## 4. Hard limits, in core

The plugin knows trackers. Core holds the torrents and enforces the limits, so no plan, model answer or plugin fault can pass them. Core trusts nothing it can measure itself.

**Settings** (`strategy.*`; owner only, by adding `strategy` to the owner's settings in `packages/core/src/config.ts`). The feature is off until all of the first three are set.

| Setting | Meaning |
| --- | --- |
| `strategy.folder` | Where the torrents are saved |
| `strategy.budget_gb` | Most space all strategy torrents may take, counted at full size from the moment a step is approved until its torrent is gone |
| `strategy.keep_free_gb` | Free space that must remain at that folder after a torrent's full size |
| `strategy.max_torrents` | Most held at once (default 10) |
| `strategy.upload_kib` | Most upload speed for all strategy torrents together; 0 is no limit |

- **Free space is measured by Reelix at `strategy.folder` itself** (`statfs`, as `freeSpace` in `downloads.ts` does for the download folder), not taken from the downloader. Unknown is a refusal.
- **Size comes from the `.torrent`**, read by core with `parseTorrent` after fetching it. It must not exceed the size the owner approved; else the step fails.
- **The budget is reserved in one transaction** when the owner approves, so two plans cannot both fit. The reservation is never let go in between: a step counts while approved, while it is being used (state `taking`, through the fetch of the `.torrent` and the add), and then as its torrent's record, which is written in the same transaction that ends the step.
- **One strategy torrent downloads at a time.** Fixed in code. The slot is claimed in the transaction that claims the step, before anything is awaited: a second step is refused while another is being used, added or downloading, or while an unfinished one's stop has not been seen to take effect, and keeps its approval.
- **A torrent removed earlier may be held again** on the same downloader by a new plan: its removed record gives way to a new one when the step is used.
- **The upload limit** needs one addition to `reelix:downloader@1`: `setUploadLimit(ids, bytesPerSecond)`, answering the limit now in force. In qBittorrent that is `torrents/setUploadLimit`, per torrent (to verify; the plugin's client does not call it today). Each held torrent gets `upload_kib` divided by the number held. A torrent is started only after its limit has been read back. A downloader without the method cannot hold strategy torrents while a limit is set.
- **Upload gained** is measured: `Transfer` gains `uploaded` in bytes (qBittorrent reports it). A ratio is not used for this.

**Core operations** (`packages/core/src/strategy.ts`). None is a typed tool of the assistant.

| Operation | Effect, and who | What it does |
| --- | --- | --- |
| `strategy.status` | read | Limits, space used, the stop flag and its reason, open plans, every held torrent with its site, size, state, free-until, seeded hours of required hours, bytes uploaded |
| `strategy.offer` | write; only `plugin:sites` | Stores a plan and its steps (§7.1), unchangeable from then on, and puts its card in the Inbox |
| `strategy.decide` | admin; **owner only, from the web app** | Approves the ticked steps of a plan, or declines it |
| `strategy.take` | write; only `plugin:sites` | Uses up one approved step (§7.1). Any other actor, an unapproved, expired or used step: refused |
| `strategy.remove` | admin; owner only | Removes held torrents by hand, with their files (§7.2); `early` for a finished one whose hours are not met, behind a confirmation naming the rule |
| `strategy.stop` | write; anyone, the assistant too | The kill switch (§7.3). `pause_seeding` only from an `owner:` actor |
| `strategy.resume` | admin; owner only | Clears the stop flag |
| `strategy.record` | write; only `plugin:sites` | What the plugin read on the site: a downloading torrent's page (not free, or unreadable: stop; an earlier end moves `free_until` nearer, never later), the site's own seeding record, a goal reached (offers a release plan). Added while building: core could not otherwise hear §5.2's page reads or §7.2's "site agrees" and "goal reached" |
| `strategy.site` | write; only `plugin:sites` | The site's switch, kept in core so `strategy.take` can check it. Switching on is refused unless the call chain started with an `owner:` actor, which is the case only when the owner ran `sites.strategy`. Added while building: a plugin cannot run an admin operation of core |

**Switching on is the owner's alone**: the settings above, each site's switch (`sites.strategy`, admin, owner only), the rule card's confirmation, and resuming. The assistant may set a goal and may stop.

The `.torrent` never passes through an operation's input: `strategy.take` gets a step id and asks the indexer provider for the bytes itself, as `download.add` does. The passkey stays out of the ledger.

## 5. "Free", exactly

### 5.1 Before it starts

1. **The list** gives candidates. A hint only: `release()` in `search.ts` reads the promotion from class names and titles in a row.
2. **The torrent's own page**, read when the plan is made and again immediately before the step is used. It must say: download counted as zero, until when, the size, and whether the torrent carries the H&R rule. A page not read with certainty is "not free".
3. **An end time is required, at least 24 hours away.** A promotion with no stated end is refused in this version.
4. **The site's own count of the account's downloading torrents** (the second number of NexusPHP's activity figure, which `parseStats` skips today) must be zero.

Only a download factor of 0 is free. 50%, 30% and "2× upload" alone are not.

### 5.2 While it downloads

- Every 5 minutes a core job (`strategy_tick`, no model) reads the downloading strategy torrent.
- After the first 10 minutes, and at every tick: no estimate from the downloader, or an estimate longer than **half** the free time left: **stop**.
- Still downloading **30 minutes before** the free time ends: stop.
- Every 30 minutes the plugin reads the torrent's page again. No longer free, or unreadable: stop.
- **A stop is a record, not a call.** The row is marked "stop wanted"; the tick repeats the stop until the downloader shows the transfer stopped, and reports while it cannot.
- A stopped torrent is **never started again** by Reelix. The owner is told once and decides: remove it, or leave it.
- A finished torrent is past this danger: from then on only seeding time matters.

What this cannot do, said plainly: a promotion can end between two reads, and a downloader that does not answer cannot be stopped. §9 counts both as risks that remain.

### 5.3 The tripwire

- Before a step is used, the account's `downloaded` figure is recorded.
- One hour after the torrent starts, and at each daily visit while it is held, the figure is read again. **Any** growth trips it.
- Then the site's strategy is switched off, its downloading torrent is stopped, and the owner gets an urgent notice with both figures. Nothing is removed. Only the owner switches the site back on.
- It also trips when the account becomes warned or its H&R count rises.

**The tripwire detects a loss after it may have happened; it prevents nothing.** The figure is the whole account's, so it cannot say which torrent was charged, and the owner's own download from that site trips it too. That is intended: while a site's strategy is on, an unexplained change stops it.

## 6. How far generic reading goes

Not far enough to be trusted alone. So the first version does not rely on it.

### 6.1 Verified sites

Strategy is offered only for a site on a short list **in code**: origins whose three reads below passed a live check with the owner, the way sites.md's check on BTSchool found two faults that tests had not. The first version has one entry, a `nexusphp` site: BTSchool (`https://pt.btschool.club`, decision 2). **To verify live:** its three reads below were built against the fake site of the tests (`plugins/sites/test/fake-sites.ts`), not yet checked on BTSchool with the owner (build order step 7).

| Read | `nexusphp` |
| --- | --- |
| The free list | The torrent list with its promotion filter: `torrents.php?spstate=2` (**to verify live**: the value for "free") |
| One torrent's state | `details.php?id=`, and only when the page is that id's: the promotion and its end are read from the torrent's own heading (`h1#top`: its mark's class or picture, and a time there as text or a `title`) and from nowhere else, so a legend, a site-wide banner or another torrent's row cannot make a regular torrent free; a page without exactly one such heading is not free. Size, seeders and leechers from the page's text; an H&R mark anywhere on the page counts, since a wrong one only refuses (**to verify live**: BTSchool's markup, and the time zone its times are written in; a time without a zone is read as the earliest it can be, UTC+14, so an end is never read later than it may be) |
| The account's own record | Its count of downloading torrents (the second number of "当前活动"); its seeding list with seeded time at `getusertorrentlistajax.php?userid=…&type=seeding` (**to verify live**: the address and the column of seeded time) |

A size on a page is rounded ("1.00 GB"). The step's size is the most the shown figure can be (below 1.005 GB), so the exact size in the `.torrent` is compared with a bound, not a rounded figure. The tripwire sees only growth the user bar can show (two decimals of a GB on the fake site).

A site of the same engine is not assumed to behave the same: themes and rules differ. Adding one is a live check and one line of code. `mteam` and other engines get no strategy (§10).

### 6.2 One rule shape

Rules are prose, and differ in substance. The first version understands exactly one shape and refuses the rest.

> A finished torrent must be seeded for at least **N hours** within **D days** of finishing. An unfinished download does not count.

| Field of the rule card | Used by |
| --- | --- |
| `min_seed_hours`, `within_days` | Each torrent's required hours and its deadline; removal (§7.2) |
| `applies`: every torrent, or marked ones | Whether the rule binds a torrent; an unmarked one is treated as bound anyway |
| `fits`: yes or no | **No refuses strategy for the site.** No when the rules also allow or demand anything else: a ratio on the single torrent, counting unfinished downloads, limits by user class, anything the reader could not place |
| `automation`: allowed, not stated, forbidden | §9; forbidden refuses |
| `note`, and the sentences each field was read from | Shown to the owner |

**The assistant drafts it; the owner confirms it.** `sites.rules_draft` opens the site's rules and FAQ pages in the site's profile and gives their text, as outside text, to one model call that fills the fields and quotes its sources. It is told to answer `fits: no` when in doubt. The owner reads the draft beside the quotes, corrects it and saves: `sites.rules_confirm` (admin, owner only). **No confirmed card, no strategy.** Each confirmation is a new version; a plan step names the version it was made under and is refused under another. A card older than 90 days is drafted again; a difference pauses new plans and is an Inbox notice.

Reelix's margin, fixed in code: required hours are `min_seed_hours` plus 25%, and at least 24 more. A torrent that could not reach them inside `within_days` is not offered.

## 7. Plans, removal and the kill switch

### 7.1 A plan

**When.** After a daily visit, when the site is verified and switched on, has a goal not yet reached, a confirmed card, no open plan, nothing downloading, and room in the limits. Or when the owner asks (`sites.plan`, also from chat). At most one a day per site.

**How.**

1. Code gathers candidates from the free list and drops what the limits and §5.1 rule out. At most 60.
2. **One model call** chooses. It gets the goal, the figures, the card, the room left, what earlier torrents there actually uploaded, and the candidates as a table (size, seeders, leechers, age, free until). It answers with candidate ids, a sentence of why for each, and an expected gain. Anything else is dropped. This is "For you" in [trends.md](trends.md) §2: the model judges and can only pick from what code offered.
3. The plugin reads each pick's page and calls `strategy.offer`.

Why a model: which free torrent others will download is a judgement over swarm, age and size; a formula would be the rule system Reelix avoids. Why code around it: limits and free checks are exact.

**A step is fixed when it is offered.** It holds the site, the torrent's id, the size and free-until read from its page, the H&R mark, the rule card's version, the required hours, and when the step expires (24 hours before free-until, and 12 hours from now at most). Nothing can edit it.

**The card** in the Inbox shows the goal and where the account stands; each step with name, size, free until, required hours and why; the space of the budget; the expected gain as a range marked "an estimate"; and what happens at the end. The owner unticks what they do not want and approves. `inbox.answer` refuses the item; only `strategy.decide` decides it.

**Using a step.** The plugin's job sees an approved step in `strategy.status` and checks again everything the plan was made under: the account's figures (the tripwire), the site's own count of the account's downloads (not zero, or not readable: the step waits, still approved), the rule card as it stands (stale after a redraft, older than 90 days, not fitting or forbidding automation: it reports no card version, and core refuses the step), and last the torrent's page. It calls `strategy.take` with what it saw. Core then, in order: checks the step is approved, unused and unexpired and that the download slot is free, and claims both (`taking`); checks the stop flag, the site's switch and the card's version; refuses if what was seen is less than what was approved (not free, an earlier end, a larger size, an H&R mark that was not there); fetches the `.torrent` and takes its hash and size; writes the `adding` row and ends the step in one transaction; asks the downloader whether it has the hash; adds it paused; claims the transfer (§3: mark, stopped, folder); sets and reads back the upload limit; **checks for a stop once more**; records it as downloading and starts it; **and checks for a stop again after the start**: a stop that arrived while the start was in flight, or a start whose outcome is not known, is followed by a stop at once, the step fails and the record is kept. A claimed step is used once, whatever the outcome; a failed one needs a new plan. A step refused because the slot is taken is not used up.

**Approval is per plan, in the web app.** Standing approvals ([standing-approvals.md](standing-approvals.md)) do not cover strategy torrents: no rule there can approve a plan, a step or a removal.

### 7.2 Removal

- A torrent is **releasable** when its seeding time in the downloader has reached its required hours and, where the site shows its own record, the site agrees.
- When the goal is reached, or a torrent has seeded 14 days past its hours and uploaded nothing in the last 7, core offers a **release plan**: the releasable torrents and the space freed. The owner approves it with `strategy.decide`; core removes them with their files.
- A torrent that is not releasable is never in a release plan. Early removal is `strategy.remove`, by the owner, by hand.
- **Removal by hand is judged on what the downloader shows at that moment**, not on the last tick: one read, taken just before the removal, decides both that the transfer is the strategy's own and whether the rule binds it. A download that has not finished is not counted by the rule (§6.2) and is removed on the ordinary confirmation. A finished torrent that is not releasable, also one that finished since the last tick or whose record still says "stopped", is removed only with `early`: the first answer removes nothing and names the rule (`needs_early`), and the web app then shows the confirmation with the rule and the hours. `early` is sent only from that dialog. When the downloader cannot be read, nothing is removed. A record still `adding` cannot be removed until the tick has settled it.
- A removal that fails leaves the record: the budget stays counted until the torrent is gone.
- While the budget is full and nothing is releasable, there are no new plans. The page says so.

### 7.3 The kill switch

`strategy.stop`: from the page, from chat, or tripped by code.

- At once: no new plans, open plans withdrawn, approved steps cancelled, the downloading torrent marked "stop wanted" (§5.2) and its stop asked of the downloader that has it.
- **A stop always wins over a start.** The stop is recorded before any state changes. A torrent being started is recorded as downloading before the start is sent, and the stop is asked again after the start returns (§7.1). Switching a site off stops its download at once, too.
- Finished torrents **keep seeding**, because stopping them is what causes H&R. The Stop dialog in Settings → Services → Improving accounts offers "also pause seeding" and names how many have not met their hours. That option is the owner's alone: `strategy.stop` refuses `pause_seeding` from the assistant, a plugin or any other actor, and the plugin page's Stop cannot send it.
- Nothing is deleted.
- **The report**, an urgent notice and on the page: why; each torrent with its state, hours of required hours, and whether its stop has taken effect; space held; what the owner can do.
- Code trips it for: the folder below `keep_free_gb`, the downloader unreachable for 15 minutes while a torrent is downloading, a held transfer missing or misplaced (§3), a change of the active downloader. The tripwire (§5.3) stops its own site.
- Only the owner resumes.

## 8. Screens

In words; mock-ups come later through Stitch.

- **Overview.** One line: "Improving 1 account · 6 torrents · 84 of 200 GB", with **Stop**. A site stopped by the tripwire moves to "Needs you" and counts in the navigation badge.
- **A site's page** gains "Improving this account", to read and to plan from: the goal and progress from the figure when it was set; the rule card with its quotes and its date; the site's switch as it stands; the open plan with a button to the Inbox; the torrents held (name, size, state, free until, hours of required hours, uploaded); space used of the budget; **Plan now**. A site that is not on the verified list says so and offers none of this. The page sets none of the owner's things: a plugin's page runs its operations as the plugin (`plugin:sites`), and the registry refuses a plugin every `admin` operation.
- **Settings → Services**, under the Tracker accounts card: "Improving accounts" with the folder (the folder picker), the three sizes and the upload limit; one Save; the risks of §9 in plain words under it. **Everything that is the owner's alone is here**, run by the web app as the owner (`owner:web`): for each verified site its goal (set, clear), its rule card (**Read the rules**, the draft beside its quotes, **Confirm**) and its switch; **Stop** with "also pause seeding"; **Resume**; and removing held torrents by hand (§7.2).
- **The plugin's new operations:** `sites.goal` (admin, the assistant may: sets or clears a goal, nothing else), `sites.strategy` (admin, owner only: the site's switch), `sites.plan` (write), `sites.rules_draft` (write), `sites.rules_confirm` (admin, owner only; it uses up the draft), and `sites.stop` (write: the page's Stop, which runs `strategy.stop` and cannot pause finished torrents). `sites.status` gains each site's goal, card and switch; held torrents come from `strategy.status`.

## 9. Risks, plainly

**To the account**

- **Some trackers forbid automation.** Browsing and downloading by program can be against the rules whatever the pace; the penalty is the account. The card's `automation` field is the owner's reading. "Forbidden" refuses. "Not stated" is allowed, with this sentence shown.
- **A download can be charged despite every check.** A promotion can end or change between reads; a page can be read wrongly; the downloader may not obey a stop in time. The tripwire tells the owner afterwards. It does not undo the loss.
- **Expected gain is a guess.** A free torrent nobody else downloads earns nothing and must still be seeded.
- **A misread rule.** The card is drafted by a model and confirmed by the owner; an error both miss becomes a wrong required time. The margin of §6.2 is the only cushion.
- **More traffic on the account.** List and page reads are added to the daily visit, inside the search counter.
- **Seeding stops when the NAS or the downloader is down.** Hours do not count; a rule's deadline (`within_days`) still runs. A long outage can cause an H&R. Reelix warns when a held torrent can no longer reach its hours in time.

**To the owner**

- **Disk**, up to the budget, for data the owner did not choose. `keep_free_gb` is checked when a torrent is added and at every tick; between ticks the owner's own downloads can still fill the disk.
- **Upload bandwidth**, for days. **What is seeded**: the owner's connection shares whatever the plan names, which is why each plan is approved.
- **Model spend**: one call per plan and per card draft, under the `sites` plugin's daily budget, and nothing when it is used up.
- **Removal deletes at once.** No trash; it was never the owner's media.

**Security and privacy.** No new secret. Torrent names and rule pages reach the model as outside text in a call without tools: text on a tracker can at worst make it pick another candidate inside the limits, or draft a wrong card the owner must still confirm. Every offer, decision, take, removal and stop is in the ledger with who ran it.

**Languages.** Every new string in en, zh, fr and ru: `plugins/sites/locales/*.json` (page, notices, card fields), `packages/core/locales/*.json` (plan cards, refusals, the stop report), the web app's `settings.json`. A card's quotes stay in the site's language.

## 10. Left out

- A second site, `mteam`, other engines; untimed promotions; any rule shape but §6.2's.
- Approval from Telegram or chat; standing approvals of any kind for strategy.
- More than one torrent downloading at once; starting a stopped download again.
- Partial promotions, bonus points, "free tokens"; goals in bonus points.
- Moving a strategy torrent into the library; a second downloader; cross-seeding the owner's media.
- Anything on a site besides reading and downloading.

## 11. Decisions

| # | Question | Decision |
| --- | --- | --- |
| 1 | Is this small first version right: one verified site, one rule shape, one download at a time, plans approved only in the web app? | **Yes.** Each widening is then one live check, not a redesign |
| 2 | Which site is the first? | **BTSchool**, if its rules fit §6.2; else the first of the owner's that does. Budget 20 GB, one torrent, watched |
| 3 | A site whose rules do not mention automation | **Allowed, with the warning and the owner's confirmation.** Only "forbidden" refuses |
| 4 | Removal: a release plan each time, or by itself? | **A plan each time** |
| 5 | Does the kill switch pause finished torrents? | **No by default**; offered in the dialog with the count it would endanger |
| 6 | Any growth of `downloaded` trips the site | **Accepted**, no tolerance |
| 7 | A tag only in qBittorrent, or a category too? | **Tag only** (`reelix-strategy`) |
| 8 | Goals: a ratio, or also "gain N GB of upload"? | **Both**; the same arithmetic |

## 12. Build order

Nothing can add a torrent before step 5.

1. **The fence.** `strategy.folder` and its checks; `strategy_torrents`; every entry point of §3 refuses a held hash. Tested with rows written by the test.
2. **Watching and stopping.** `strategy.status`, `strategy_tick` (the rules of §5.2, releasable), `strategy.stop` and `strategy.resume`, stop-wanted with confirmation, the report, the restart and downloader-change checks. Tested against the fake qBittorrent with transfers the test adds.
3. **The seam.** `setUploadLimit` and `uploaded`, in the qBittorrent plugin and the conformance suite; the measurements at the folder.
4. **Reading the site.** The three reads against the fake site (`plugins/sites/test/fake-sites.ts`), with promotions that end, change and lie; then the live check that puts the first site on the list. Rule cards: draft, confirm, versions.
5. **Plans.** `strategy.offer`, `strategy.decide`, `strategy.take`, the release plan, `strategy.remove`; then `sites.goal`, `sites.strategy`, `sites.plan`, the model call, the tripwire.
6. **The page and the Settings card**, after mock-ups in Stitch; four languages.
7. **The live run** on the owner's site: one small torrent, watched by the owner from plan to removal.
8. sites.md, plugin-pages.md §2.6, README, website and screenshots follow.

## Implementation status

Built on 2026-12-08, steps 1 to 6 of the build order, in that order; the page and the Settings card without Stitch mock-ups (the owner redesigns them in Stitch later).

**Core** (`packages/core/src/strategy.ts`, migration 22 in `db.ts`: `strategy_sites`, `strategy_plans`, `strategy_steps`, `strategy_torrents`; the stop flag is the store key `strategy.stopped`):
- **Settings** `strategy.folder`, `budget_gb`, `keep_free_gb`, `max_torrents` (10), `upload_kib` (0) in `config.ts`, all the owner's (`OWNER_SETTINGS`). Saving a folder outside the media folder, the media folder itself, or one that meets the download folder or a library folder is refused by name; where it is used, links are followed and checked again. The folder gets a `.ignore`.
- **The fence:** `heldHash`, `inStrategyFolder`, `assertNotStrategy`. A held hash (by the record, also by a 6-digit start) is refused in `resolveHash` (so `download.pause`, `download.resume`, `download.remove`, `download.file`, `organise` by hash), in `download.adopt`, in `addDownload` (by hash, and for a duplicate by the existing transfer's mark and folder), in `organise` (a `path` or plan item in the folder), in `adoptScan` (left out by record, mark or folder) and in `adoptApply` (rows and items given by hand); a standing approval's facts refuse it too.
- **Operations** as §4, plus `strategy.record` and `strategy.site` (see the table). `strategy.take` follows §7.1's order exactly: it claims the step and the download slot in one transaction (`taking`), writes the `adding` row before the add, leaves a torrent the downloader already has untouched, claims the transfer only by its mark, stopped state and folder (§3), removes a misplaced one without its files, keeps the record when an outcome is not known, splits and reads back the upload cap before the start, and checks for a stop before and after the start.
- **The tick** (`strategyTick`, every 5 minutes and 20 seconds after a start, in `packages/server/src/main.ts`): the comparison of §3 after a restart or an add of unknown outcome (15 minutes of grace), stops asked of whichever downloader has the torrent, steps left `taking` by a restart used up, §5.2's rules, stop-wanted repeated until the downloader shows the stop, `uploaded` and seeding time measured, the disk at the folder, 15 minutes unreachable while downloading, the deadline warning, idle release plans, marked transfers without a record reported and left alone.
- **Inbox:** a plan is a `plan` item with `payload.strategyPlan` and no options, so Telegram shows no buttons; `answerInbox` refuses it.

**The seam** (`packages/plugin/src/seams.ts`, `packages/core/src/seams.ts`): `Transfer.uploaded` and optional `setUploadLimit`, in the qBittorrent plugin (`torrents/setUploadLimit`, read back with `torrents/uploadLimit`; **to verify live** on a real qBittorrent 4.x and 5.x), its fake and recorded answers, and the conformance suite.

**The sites plugin** (`plugins/sites/src/strategy.ts`, wired in `index.ts`; `search.ts` gains `read`, a page read inside the search pace and daily count, and `fetchable`): the verified list, the three reads (the torrent's page read only from its own heading, `detailsPage`), the rule card (`sites.rules_draft` with one model call, `sites.rules_confirm` versions, redrafted after 90 days with a difference pausing plans), `sites.goal`, `sites.strategy`, `sites.plan`, `sites.stop`, the job `sites.strategy` (every 5 minutes: uses an approved step after reading its page and the account's figures; reads the downloading torrent's page every 30 minutes; the tripwire an hour after a start; on request a plan, a redraft or the seeding record), and after each daily visit the tripwire, the goal and a queued plan. The candidates' table sent to the model has no free-until column: reading 60 pages would spend the site's daily count; the picks' pages are read before the plan is offered, and anything not free with an end 24 hours away is dropped. `parseStats` gains `downloading`. The verified list is an argument of `sitesPlugin` (`plugins/sites/src/plugin.ts`), given where the plugin is constructed: the shipped entry `index.ts` gives the fixed `VERIFIED_SITES`, and no setting, stored value or environment variable reaches it. The whole-way test builds the plugin in a folder of its own whose entry constructs it with the fake site on the list.

**Screens:** the plugin page's overview line with Stop and a site's "Improving this account", read-only but for Plan now (`plugins/sites/screen/`); the Inbox card `packages/web/src/components/cards/StrategyPlanCard.tsx`; Settings → Services → Improving accounts with the owner's controls per site, Stop, Resume and removal, `packages/web/src/components/settings/TrackerStrategy.tsx`. All four languages.

**Tests:** `packages/core/test/strategy.test.ts` (the fence, settings, offers, decisions only from the web app, the budget in one transaction, every check of `take`, the tick's rules, stops that do not take, release and removal, the kill switch and its causes, restart and downloader change, the site's switch by call chain, the tripwire), `plugins/qbittorrent/test/qbittorrent.test.ts` (caps read back, `uploaded`), `plugins/sites/test/strategy.test.ts` (the reads as pure functions; and the whole way in Chromium against the fake site and the fake qBittorrent, the owner's actions posted to the web app's own routes: the page's route refused for goal, card and switch; goal, card, switch, plan, approval; a regular torrent under a page-wide free legend not offered; a step waiting while the account downloads, and refused under a stale card; the torrent started in its folder with its cap; the tripwire).

**Not built, and why:**
- **Step 7, the live run**, and the live checks marked "to verify live" above: they need the owner's BTSchool account and qBittorrent. Until then nothing starts: the strategy is off until the owner sets its folder, budget and free space, switches a site on and confirms its rule card, and each plan is approved in the web app.
- **Step 8** in part: sites.md (decision 22) and plugin-pages.md §2.6 point here; the README says what it does, that it is off until set up, and that its one site has not had its live check. The website and the screenshots do not show it: the screens are to be redesigned in Stitch first.

**Changed after the second code review (2026-12-09):**
- **Files are deleted only for a transfer proven the strategy's own** (§3). A failed removal is never retried with files; an unread placement is never followed by a removal.
- **An add of unknown outcome keeps its record** for the tick to settle (§3), instead of being released when the add failed.
- **A transfer is claimed by its mark, stopped state and folder** (§3); the qBittorrent plugin answers `duplicate` when the transfer that appears does not carry the mark it asked for. To verify live: that qBittorrent 4.x and 5.x show a torrent added stopped as stopped at once; if not, the step fails safely (stopped, kept, the owner told).
- **The budget and the download slot stay reserved** from approval until the torrent is gone (§4): the step state `taking`.
- **A stop wins over a start** (§7.1, §7.3), in the old downloader too; `pause_seeding` is the owner's alone.
- **Removal by hand is judged on fresh state** and early removal is an explicit second decision (§7.2).
- **The torrent's page is read from its own heading only**, and the account, the card and the page are checked again before a step is used (§6.1, §7.1).
- **The owner's controls moved from the plugin's page to Settings** (§8): the page could never run them.
- **`REELIX_TEST_TRACKER` is gone**; the verified list is fixed where the shipped plugin is constructed.

**Changed after the fourth code review (2026-12-12):**
- **One read decides a removal** (§7.2): whether the transfer is the strategy's own and whether the rule binds it come from the same read, just before the removal, so a torrent that finishes during a removal by hand is not deleted without `early`.
- **Files of a claimed transfer are deleted only on a fresh read** (§3): when a step cannot go on after its claim, the transfer is read again and must still carry the mark, be stopped and lie in the folder; otherwise it is kept, its stop wanted.
- **A confirmed stop is undone by a running transfer** (§3): an unfinished download running again counts as downloading and is stopped again; an unfinished one whose stop is not yet confirmed holds the download slot (§4).
- **A removed torrent can be held again** on the same downloader (§4).
