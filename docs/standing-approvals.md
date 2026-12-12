# Standing approvals

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [plugins.md](plugins.md) §10.3 (proposals; where this was reserved) and §11.2 (effects and approval), [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md) §6.2 (the ledger) and §9 (safety).

## 1. What it is

Today the owner's yes covers one run of one operation with one input, and is used up. A standing approval is a yes given in advance to a **kind** of action by **one plugin**: "the cleanup plugin may remove torrents that have seeded for 14 days, at most 20 a day". Reelix then runs such steps without a card, counts every one, and stops at the limits.

Why: the same proposal, approved the same way every week, teaches the owner to press Approve without reading. A narrow rule that the owner read once, with limits and a record, is safer than a habit.

The owner says the rule in plain words. The agent turns it into a precise structure. **Code, not the agent, writes the restatement the owner confirms, and code, not a model, decides whether an action matches.** The agent can never make a rule active or wider.

**The first version is deliberately small:** one operation (`download.remove`), asked for by a named plugin through a proposal. Its first user is the example plugin `finished-cleanup`, with the very rule plugins.md reserved. The agent, background jobs and everything else stay exactly as they are today (§7, §12).

### What the owner sees

- **Chat.** "From now on, let the cleanup remove anything that has seeded two weeks." The agent answers with a card: the rule restated by Reelix, what it would allow among what exists right now ("7 torrents, 41 GB", listed), its daily limits and its end date, and **Approve** / **Decline**.
- **Settings → Standing approvals.** Every rule: the restatement, the plugin, used today and in total, when it ends, **Pause**, **Revoke**, **Uses**.
- **Activity.** Every action a rule allowed says so: "allowed by your standing approval *Cleanup after two weeks*".
- **The morning summary** gets one line when rules were used: "Standing approvals: 6 torrents removed, 38 GB".
- **Telegram.** The card as text. The owner's yes there counts only if the channel "may approve" (`channel.allow_approval`), as for every approval today.

## 2. What exists today

### 2.1 The approval record

`packages/core/src/approvals.ts`, table `approvals`: `{ id, operation, input_hash, requested_by, approved_by, created_at, expires_at, used_at }`.

- `createApproval` refuses any `approvedBy` that does not start with `owner:`. That is a signed-in web session, the terminal, or a chat channel marked "may approve" (`channelActor` in `packages/core/src/channels.ts`).
- `consumeApproval` uses up one matching record.
- The question is asked by `ownerApproves`, a private function of the agent's tools (`packages/server/src/agent/tools.ts`): a choice in the conversation, or an Inbox question with `payload.approval`. Only a `job` session parks on it. `watchApprovals` makes the record when the owner answers with the offered "approve".
- `inbox.answer` refuses non-owners only on items something waits on (a job, an approval, an adoption, a registration, a plugin's question). Other items anyone may answer.

### 2.2 What needs a record today, and where it is used up

| Case | Asked by | Checked and used up in |
| --- | --- | --- |
| A plugin runs any `destructive` operation | A proposal (`ctx.propose`, `packages/core/src/proposals.ts`): the owner approves a card | `runRegistered` in `registry.ts`. `runStep` first checks that the step's preview target is unchanged, then makes a record keyed to the **input only**, good for 5 minutes, and drops it afterwards. |
| The agent or a job runs a **plugin's** `destructive` operation (today `sites.remove`) | `runAsTool` | `runRegistered`, keyed to the input **and the preview's target** (`destructiveApproval`) |
| `magpie.apply` of a plan at level `approve` | `runAsTool` | `packages/core/src/magpie.ts` |
| `download.add` with `allow_hidden` | `runAsTool` | `addDownload` in `packages/core/src/downloads.ts` |
| `config.set` on one of the owner's settings | `runAsTool` | `config.set` itself (`ops/media.ts`) |

`admin` operations are the owner's, with exceptions marked `agentMay` (`config.set`, `qbittorrent.set_prefs`, the `sites` plugin's add and change); a plugin never runs one.

### 2.3 What does not

Reelix's own destructive operations are `download.remove`, `library.remove` and `skills.delete`. **When the agent or a job runs one, no code asks for an approval.** In chat the owner's request is the authorisation. In a background job the system prompt (`packages/server/src/agent/prompt.ts`) tells the agent to post the step and park; the base design calls this "an instruction, not a lock" (§9, decision B), and a job keeps its shell either way. This document does not change that.

`download.remove` has a `preview`; `library.remove` and `skills.delete` have none.

### 2.4 What was reserved

plugins.md §10.3: "Reserved: standing approvals ('remove torrents seeded for 14 days, at most 20 a day'), which need their own design." It is also named in §16 (phase 3 "prepares"; the list of reserved names) and §21, and in the README. Only the name and that example exist. This document designs exactly that example.

### 2.5 Things that sound like standing approvals and are not

- **Episodes of followed shows.** `download.add` is `write` and needs no approval; a follow already takes matching releases by code through `quick_accept` (`packages/core/src/follows.ts`). "Auto-approve episodes of shows I follow" is what a follow already is.
- **Standing translation wishes** (`subtitle.translate_standing`): a wish to do work, not a permission to destroy.

## 3. A rule

One row in a new table `standing_approvals`, written only by `packages/core/src/standing.ts`:

| Field | Meaning |
| --- | --- |
| `id` | `sa_…` |
| `plugin` | The one plugin whose proposals may use it. Never "any plugin", never the agent. |
| `operation` | `download.remove`: the only value the first version accepts |
| `where` | Conditions on the operation's **facts** (§4), all of which must hold |
| `per_day` | The most uses in a local day. Required. 1 to 50 (a proposal's own limit of steps). |
| `bytes_per_day` | The most bytes of torrents removed in a local day. Required. |
| `days`, `expires_at` | Required. At most 365 days; 90 by default. `days` is drafted; `expires_at` is set when the owner approves, `days` after. |
| `state` | `draft`, `active`, `paused`, `revoked`, `expired` |
| `words` | The owner's sentence, kept as a label. It decides nothing. |
| `plugin_hash` | The hash of the plugin's code when the owner approved: the approved hash of an installed plugin; for one shipped with Reelix or named at start, the hash of its folder as it was loaded (§6.3). A rule with none covers nothing. |
| `drafted_by`, `approved_by`, `approved_at`, `created_at`, `why` | Who and when; `approved_by` always starts with `owner:`. `why`: why it was paused or ended (`owner`, `assistant`, `failures`, `plugin_changed`, `uninstalled`, `declined`) |

Nothing that is matched is free text. There is no pattern, no "or", and no field a model reads when deciding. At most 5 rules are active.

## 4. Facts: what a rule can speak about

`download.remove` gets, beside its `preview`, a function that computes a fixed list of facts **from the real state at the moment of running**: the downloader and the disk (`removalFacts` in `packages/core/src/standing.ts`, next to the rules, since it is the only operation a rule can name). Only the hash and `delete_data` are taken from the caller, and the hash must be a download's whole hash.

| Fact | Kind | From |
| --- | --- | --- |
| `delete_data` | yes/no | The input. It is the mode of the action, so **every rule must state it**. |
| `bytes` | number | The whole torrent's size as the downloader reports it, never a part of it |
| `seeding_days` | number | The downloader's `seedingSeconds`, in whole days |
| `ratio` | number | The downloader |
| `filed` | yes/no | Yes only if the download is one Reelix recorded as filed **and** every library file made from it still exists as a hard link to it (same device and inode as the torrent's file; a file Reelix copied rather than linked, such as a subtitle, only has to exist). A disc folder is checked from the download's side, which is what a removal deletes: every file in the download's disc folder (the same files the organiser links) must have its link in the library, so a file whose library link was removed makes the whole disc not filed. Checked on disk, file by file. |

- **A fact that cannot be read is a refusal.** A downloader that gives no `seedingSeconds`, a missing file, a torrent Reelix does not know: the rule does not match, and the step goes to a card as today.
- A condition is `{ fact, is, value }` with `is` one of `=`, `≤`, `≥` (`<=` and `>=` are read as `≤` and `≥`). A yes/no fact takes only `=`; a number is at least 0; the same fact and comparison may not appear twice.
- **A number is accepted only if the restatement can show it exactly as it is enforced.** `seeding_days` and `bytes` are whole numbers; `ratio` has at most 3 decimals. Anything else is refused, never rounded.
- **A rule with `delete_data = yes` must also carry `filed = yes`.** A draft without it is refused. So what the rule deletes is still in the library through its hard links. What a torrent holds beyond the filed files (samples, extras) is deleted with it, and the restatement says so.

The reserved example as a rule:

| The owner says | `plugin` | `where` | Limits |
| --- | --- | --- | --- |
| "Let the cleanup remove torrents that have seeded two weeks, with their files, 20 a day at most" | `finished-cleanup` | `delete_data = yes`, `filed = yes`, `seeding_days ≥ 14` | 20 a day, 200 GB a day, 90 days |

When the owner's words have no fact behind them ("delete the bad ones"), the agent says a standing approval cannot express that.

## 5. Making a rule

1. **The owner says it**, in chat or Telegram.
2. **The agent drafts it**: `standing.draft { plugin, where, per_day, bytes_per_day, days, words }` (tool `standing_draft`, effect `write`). A draft allows nothing. Reelix refuses one that names an unknown fact, lacks `delete_data`, breaks a bound of §3 or the rule of §4.
3. **Reelix restates it, by code**, from fixed sentences in the owner's language, one per fact and comparison, and a different opening for each mode:
   > The plugin **finished-cleanup** may **remove a torrent and delete its files** when all of this is true: it has seeded for **14 days or more**; everything Reelix filed from it **is still in the library**. Other files of the torrent (samples, extras) are deleted with it. At most **20 torrents a day** and **200 GB a day**. Until **7 March 2027**.

   Sizes are never rounded in it: a number of bytes is written in the largest unit that says it in at most three decimals ("200 GB", "1.5 GB"), and to the byte otherwise ("215,274,498,294 B"). The same holds for the limit named in the daily-limit notice.

   With `delete_data = no` the opening is "may **remove a torrent from the downloader; its files stay on disk**". The agent's own summary is not shown on the card. If the agent misread the owner, the restatement shows it, because it is made from what will be enforced.
4. **Reelix shows what it means today**: the facts of every torrent now in the downloader, the ones the rule would allow with totals, and an empty list said plainly. When the downloader cannot be read, the draft is still made and the card says what it would allow is not known now. `standing.show { id }` gives the same for any rule.
5. **The owner approves**: `standing.approve { id }`, effect `admin` with no `agentMay`, so neither the agent nor a plugin can run it. The owner presses Approve on the card (`owner:web`), in chat or under Settings → Standing approvals, where drafts wait, or answers on a channel that may approve: there `standing_draft` asks the question with the restatement and today's totals, and the yes runs `standing.approve` as `owner:<channel>`. On a channel that may not approve the agent is told to send the owner to the web app. **Decline** revokes the draft. Reelix posts one Inbox notice with the restatement, so there is a record outside the conversation.

**A rule is never edited.** To change what it allows, the owner approves a new one and revokes the old. The only changes to a live rule are narrower ones: pause, revoke, expire.

## 6. Using a rule

### 6.1 Where the check runs

A plugin still calls `ctx.propose`, and nothing else: it cannot ask which rules exist, and cannot run `download.remove` directly, as today. For each step of a new proposal, and again in `runRegistered` where a plugin's destructive call is checked today:

1. A one-time approval record matches: it is used, as today.
2. Otherwise, if the actor is exactly `plugin:<id>`, the operation is `download.remove` and the call is a step of that plugin's new proposal: take the removal lock (§6.2); compute the facts; then, with nothing awaited in between, read the rules again (reading the downloader takes time, in which a rule may have been revoked, paused or ended, or the plugin's code replaced), find an `active`, unexpired rule of that plugin, approved for the code that runs now, whose every condition holds; check today's count and bytes; write the use; run. `runRegistered` asks this through a gate (`StandingGate`) that only `createProposal` passes, so `ctx.reelix.run` never reaches a rule.
3. Otherwise `approval_required`, and the step stays on the proposal card.

**Who set the proposal off.** Reelix keeps the actors behind what runs now (`callerChain` in `registry.ts`, outermost first, carried into a plugin's own process with the calls Reelix makes to it). A proposal's steps are tried against rules only when that chain **exists** and every actor in it is `owner:*` or the proposing `plugin:<id>` itself. Anything else, the agent, `job:<run>`, a channel, `mcp:<client>` or an actor not known yet, means the proposal is a card as today, even when it runs the plugin's own operation.

The chain is the host's word and nobody else's, and a missing one covers nothing:

- **It starts only where Reelix names an origin**: the plugin's own job (`plugin:<id>`, whoever queued it), an agent's turn (the session's actor: a conversation, a job, an outside agent), or an operation run by someone other than a plugin (the owner pressing the button of the plugin's card runs `plugin.press` as `owner:web`).
- **Everything an operation calls back is its caller's doing**, not only its `run`: its preview, the text of its result, what the ledger keeps of its input and output, its title. A plugin that proposes from one of these while the agent runs its operation proposes for the agent.
- **A plugin that acts where Reelix named nobody is unattributed, and stays so**: what it started while it was loaded (a timer, a listener), a call of its process that answers no call of Reelix's, a route, a screen's request (the page runs the plugin's operation as the plugin; no owner is named), an event or a hook raised outside any operation. Running one of its own operations from there does not make it its own job.

So what a rule covers in practice is a proposal made in the plugin's own job or in an operation the owner ran. A plugin has no timers of its own in Reelix: a repeating job is how it works on a schedule.

Steps a rule covers run at once under the plugin's name, before the proposal is stored; the rest of the proposal becomes the card as today, and the Inbox item says how many steps were already done. Its summary and the approve button count only the steps left. When every step was covered, the proposal is closed at once as approved (`decided_by: "standing"`) and there is no Inbox item. The plugin learns the outcome per step, as now.

### 6.2 One at a time, and counted before it runs

- **Removals under a rule run one after another**, under one lock in Reelix, and the facts are computed inside it. Two removals can therefore never each count on a copy the other is about to delete.
- **The use is written, and charged to both limits, before the downloader is called.** A use whose ledger row is `pending` or `unknown` keeps counting until it is reconciled; only a `failed` one is given back.
- **A removal fails only when Reelix has seen the torrent still there.** When the downloader's `remove` ends in an error, `download.remove` reads the torrent again before settling: gone means the removal happened and the answer was lost (`succeeded`); still there after a refusal or a broken connection is `failed`; still there after no answer in time (the downloader may yet act), or a downloader that cannot be read, is `outcome_unknown`. The ledger row is then `unknown` and the use stays charged until the row is reconciled. This holds for every caller of `download.remove`, not only under a rule.
- A day is the local date, as for spending (`spendDay`).
- At a limit the step is not run and not queued: it goes to the proposal card. One Inbox notice a day says a limit was reached.

### 6.3 When a rule stops by itself

| What happened | The rule becomes |
| --- | --- |
| `expires_at` passed | `expired`. The owner makes a new one if they still want it. |
| Two uses in a row ended `failed` or `unknown` | `paused`, with a notice |
| The plugin's code is not the code the rule was approved for: an installed plugin has a new approved hash (plugins.md §13); one shipped with Reelix or named at start was loaded from a folder whose hash differs (after an upgrade of Reelix, or an edit of a local plugin) | `paused`: the code the owner trusted is not the code running. Resuming is the owner's, and binds the rule to the code that runs then. |
| The plugin was uninstalled | `revoked` |

A rule can be approved only while its plugin's code is loaded, so there is always a hash to bind it to. The hash of a plugin without an install record is taken over its whole folder when its code is loaded (`PluginManager.codeHash`), so a file changed on disk counts from the next load, which is when it could run.

### 6.4 The record

- Table `standing_uses`: `{ rule, action (the ledger row), at, facts, bytes }`.
- The ledger row keeps its actor (`plugin:finished-cleanup`). Activity shows the rule's name on it; `/activity?standing=<id>` lists one rule's uses. The proposal's card shows the rule's name on each step it ran.
- The first use of a new rule posts one notice. After that there is none per use: the point is not to be asked. The morning summary (`packages/server/src/nightly.ts`) carries one line with the day's count and bytes per rule.

## 7. What a standing approval can never cover

Fixed in code, not settings:

- **Any operation but `download.remove`.** In particular every `admin` operation, `config.set`, `magpie.apply`, `download.add` with `allow_hidden`, approving a plugin, `standing.*` itself, `library.remove`, `skills.delete`, and the `sites` plugin's own `sites.remove`.
- **Any proposal nobody is known to stand behind** (§6.1): no chain, or an unattributed one.
- **Any actor but `plugin:<id>` running its own proposal.** Not the agent in chat, not a background job (`job:<run>`), not a plugin's own agent turn (`ctx.agent.run` runs as a job, so it is not the plugin), not a chat channel, and not an outside agent's session ([mcp-server.md](mcp-server.md): `mcp:<client>` actors, and any job started for one).
- **Any torrent Reelix did not record and file.** That excludes untracked torrents, and the torrents of [tracker-strategy.md](tracker-strategy.md): they carry the mark `reelix-strategy`, are never in `downloads`, and have rules of their own for when they may go. The facts function refuses a transfer with that mark outright.
- **Data that is not in the library**: `delete_data = yes` requires `filed = yes` (§4).
- A rule without `delete_data`, without limits, or without an end date.
- The agent's shell is outside this, as it is outside every gate (plugins.md §11.3). A standing approval neither covers nor restrains it.

## 8. Seeing, pausing, revoking

### 8.1 Operations

| Operation | Effect | Who | What |
| --- | --- | --- | --- |
| `standing.draft` (tool `standing_draft`) | write | owner, agent | §5; returns the restatement and today's matches |
| `standing.approve` | admin | owner | Makes a draft active |
| `standing.show` | read | owner, agent | One rule and what it would allow today (§5.4); the card reads it |
| `standing.list` (tool `standing_list`) | read | owner, agent | Rules with restatement, state, today's and total uses |
| `standing.pause` | write | owner, agent | Stops a rule. The agent may pull the brake; it only narrows. |
| `standing.resume`, `standing.revoke` | admin | owner | |

A plugin can run none of them, `standing.list` included: `uses.runs` never accepts a `standing.*` name (the manifest is refused), and each operation refuses a `plugin:` actor besides. The agent can draft, read and pause, and nothing more.

### 8.2 Settings → Standing approvals

A section of its own in Settings, found by the page's search.

- One card per rule: its name (the owner's words), the restatement, the plugin, a meter "6 of 20 today · 38 of 200 GB", total uses, last used, "ends in 61 days".
- **Pause** is a switch on the card and takes effect at once; **Revoke** asks once; **Uses** opens Activity filtered to the rule. There are no fields to edit, so there is no Save.
- Drafts waiting for the owner come first, each as the chat card with **Approve** and **Decline**.
- Paused and expired rules stay listed under the active ones with the reason. Revoked rules move to a folded "Past" list.
- Empty: one paragraph on what a standing approval is, and "Tell the assistant what a plugin may do without asking."

## 9. Film night

[film-night.md](film-night.md) does not use standing approvals. Its one decision that needs the owner, opening invitations to guests, is made by the owner in the web app each time, and `film_night.open` is not an operation a rule can name (§7). Film night removes nothing, so it has nothing else to approve.

## 10. Languages

- The restatement is built from sentences in `packages/core/locales/<lang>.json`: one per fact and comparison, one per mode, one per limit, in en, zh, fr and ru, with plural forms. It is rendered when shown, in the owner's current language.
- Web: a `standing` part of the `settings` namespace; notices and the summary line in the core locales.
- The owner's own words (`words`) are kept as written and never translated.

## 11. Security and privacy

- **What is guaranteed, per operation:** a covered `download.remove` removes exactly one torrent Reelix filed; with its data only when every filed file still has its library link at that moment; within the day's count and bytes; under a rule an `owner:` actor approved for that plugin and that code, in force at the moment the use is charged. A rule revoked after that moment no longer stops the one removal already charged. Nothing is guaranteed about what the plugin proposes or why: a buggy or steered plugin can spend the rule's daily limits on torrents the owner would have kept seeding. That is the worst case, it is listed in Activity, and it is why limits and an end date are required.
- Text from outside cannot widen a rule: nothing matched is text. It can at most steer the agent into drafting one, which the owner then reads in Reelix's words with today's matches.
- The table lives in Reelix's database, which the agent's shell cannot open in the image (plugins.md §11.3, D2). Outside the image it can, the same accepted risk as for the approvals table today.
- Nothing new leaves the NAS and no model call is added.

## 12. Deliberately left out

- **Rules for the agent's background jobs** ("always allow deleting duplicates under 2 GB"). Three things must come first, in a design of their own: a gate in code for jobs' destructive operations, which revises decision B of the base design (§9) in the same change; rules bound to a named job, with the actor that started it kept through delegation, so a plugin's or an outside agent's job cannot borrow them; and honest words about the shell, which no gate reaches.
- **`library.remove`.** Its footprint is larger than its selection: asked for one episode at level `torrent` or `data`, it removes every torrent that episode's files came from, a whole season pack included, and its last-copy check counts hard links before those torrents are removed (`removeFromLibrary`, `packages/core/src/library.ts`). It needs a `preview` over the full footprint before any rule can speak about it.
- The agent suggesting a rule after repeated approvals; one-tap renewal; a ceiling across all rules; rules for other plugins' own destructive operations. Each is added with its first real use.
- Conditions joined by "or", patterns on names, time windows, rules per title or tracker.
- Editing or making a rule in a form.
- Undo: a removed torrent's data is gone, which is why `filed = yes` is required.

## 13. Decisions

Agreed on 2026-12-08, each with the recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | One plugin rule on `download.remove` only; rules for the agent's jobs later? | Yes. Job rules need a code gate that changes decision B and get their own design. |
| 2 | May a rule be approved from Telegram? | Only on a channel that "may approve", as for every approval. No new switch. |
| 3 | May a rule delete data that is not in the library? | Never: `delete_data = yes` always needs `filed = yes`. |
| 4 | Defaults: 90 days, at most 365; at most 50 torrents a day; a byte limit always required. | Yes. |
| 5 | A plugin update pauses its rules until the owner resumes them. | Yes. |
| 6 | A notification for each use? | No: the first use, limits reached, pauses and the morning line only. |
| 7 | May the agent pause a rule? | Yes; resuming is the owner's. |
| 8 | Where do the rules live in the web app? | Settings → Standing approvals, with uses in Activity. |

## 14. Build order

1. The facts function for `download.remove`, read over the whole torrent and failing closed. Tests against a fake downloader: no `seedingSeconds`; a missing library link; an unknown torrent; one marked `reelix-strategy`.
2. The table, `standing.draft`, the restatement in four languages for both modes, today's matches. Nothing is enforced yet.
3. `standing.approve`, `list`, `pause`, `resume`, `revoke`; the check in `runRegistered` and in proposals, with the lock, the counts charged before running, and expiry; `standing_uses`. Tests: only an owner approves; a job, a plugin's agent turn and another plugin get nothing from the rule; limits hold under concurrent proposals; an `unknown` use keeps counting.
4. `finished-cleanup` with the reserved rule as the end-to-end test: covered steps run, the rest stay a card.
5. Stopping by itself (§6.3).
6. Mock-ups through Stitch, then Settings → Standing approvals, the rule's name on Activity rows, the notices and the morning line.
7. plugins.md §10.3, §11.2, §16 and §21, api.md, the plugin guide and reference, and the README's roadmap line changed to match.

## 15. Changed after review (2026-12-07)

| Was | Now | Why |
| --- | --- | --- |
| Rules for a plugin or for all background jobs; a code gate for jobs | One plugin, through its proposals only | `jobs` would have covered jobs a plugin or an outside agent started; the gate changes decision B and is its own decision |
| `download.remove` and `library.remove`; a "duplicates" example | `download.remove` only | `library.remove` removes whole torrents behind a selected episode |
| `delete_data` and `level` optional in a rule | `delete_data` required; the restatement differs by mode | The example said "delete its files" without the rule saying so |
| Facts read once, uses counted after | A lock, facts inside it, limits charged before the run and kept while the outcome is unknown | Two removals could each rely on the other's copy |
| A rule for `film_night.open`; suggestions; renewal; "stale" rules; a global ceiling | Left out | Nothing uses them yet |
| §2 described approvals loosely | Where each record is asked for and used up, the proposal record's key, `agentMay`, who `inbox.answer` refuses | Corrections from the review, checked against the code |

## 16. Changed after the code review (2026-12-08)

| Was | Now | Why |
| --- | --- | --- |
| A disc folder checked by walking the library's copy | Walked from the download's side | A file whose library link was removed was absent from the check, and the rule could delete its last copy |
| Rules read once, before the downloader | Read again after it, with nothing awaited before the charge; the rule must be bound to the code that runs | A revoke, a pause, an end or a new plugin version during the read still allowed the removal |
| A broken connection or a provider's timeout during `remove` was `failed`, and given back | `download.remove` looks at the downloader first; what it cannot see is `unknown` and stays charged | A removal applied before the answer was lost gave back the day's allowance |
| An empty chain of actors qualified; previews and result texts ran outside the chain | Coverage needs a chain the host started; every callback runs in its caller's chain; a plugin acting where nobody was named is unattributed | A plugin proposing from a preview or a result text during the agent's request, or from a call of its process answering nothing, was covered |
| Sizes rounded in the restatement; any number accepted in a condition | Exact sizes; whole days and bytes; a ratio of at most 3 decimals | "200 GB" stood for 200.49 GB, and "1" for 0.9996 |
| No hash for a plugin shipped with Reelix or named at start | The hash of its folder when loaded | Its code could change under the same id with the rule still active |

## Implementation status

Built on 2026-12-08, the first version as agreed.

**Built.**

- `packages/core/src/standing.ts`: the facts of `download.remove` (`removalFacts`: the downloader's transfer and file list and the disk, refusing an unknown torrent, one gone from the downloader, one marked `reelix-strategy` (`MARK_STRATEGY` in `downloader.ts`), a missing `seedingSeconds` or ratio, no metadata, an unreadable downloader); checking and storing drafts; the restatement from the core locales in four languages (`standing.say.*`, plural forms, the date in the owner's language); today's matches; `standing.draft` (tool `standing_draft`), `standing.show`, `standing.list` (tool `standing_list`), `standing.approve`, `standing.pause`, `standing.resume`, `standing.revoke`; the gate with the removal lock, the use charged before the downloader is called and counted while its ledger row is pending, succeeded or unknown; the limit notice once a day, the first-use notice, the approval notice; stopping by itself (expiry, a changed approved hash, two failed or unknown uses in a row, an uninstall); the morning line.
- Migration 16 in `packages/core/src/db.ts`: `standing_approvals` and `standing_uses`.
- `packages/core/src/registry.ts`: `callerChain`, `originatedBy`, `unattributed` and the `StandingGate` asked in `runRegistered`. `packages/core/src/proposals.ts`: covered steps run before the proposal is stored; the card, summary, decision, expiry and replacement leave them as they ran; each step names the rule it ran under. `activity` takes `standing` and returns `standing_id` and `standing_words`.
- Server: `PluginManager.codeHash` and revoking a plugin's rules on uninstall; the origins Reelix names (a plugin's job in `plugins/context.ts`, an agent's turn in `agent/host.ts`, loading a plugin in `plugins/manager.ts`, unprompted calls of a plugin's process in `plugins/channel.ts`); the manifest refuses `standing.*` in `uses.runs`; a fully covered proposal resolves `ctx.propose` at once; `standing_draft` on a channel asks for approval there (`agent/tools.ts`); the chat card kind `standing` (`agent/host.ts`); the morning summary line (`nightly.ts`).
- Web: `components/settings/StandingApprovals.tsx` (the section in Settings → Plugins, drafts, rule cards with the meter, the Pause switch, Revoke and Uses, the folded Past list, the empty text with a button that asks the assistant), the chat card in `ChatCard.tsx`, the rule's name on Activity rows and the `?standing=` filter, covered steps on the proposal card. Strings in en, zh, fr and ru.
- Tests: `packages/core/test/standing.test.ts` (facts against a fake downloader, drafting, restatement, approval, limits, concurrency, unknown and failed uses, pausing, expiry, plugin change, uninstall, proposals and every excluded actor), `packages/server/test/standing-tools.test.ts` (approval on a channel, the manifest refusal), and the reserved rule end to end in `plugins/examples/finished-cleanup/test/finished-cleanup.test.ts`, inside Reelix and in a process of its own. The tests that roll a database back to an old version by hand drop the two new tables too.

**Not built, and why.**

- Step 6's mock-ups in Stitch: Stitch work waits for the owner. Settings → Standing approvals, its chat card and the Activity filter are built with the existing components and theme tokens; the owner may redesign them in Stitch later.
- The MCP server and the tracker strategy are not built. Their exclusions hold for the names those designs use: an `mcp:<client>` actor anywhere in the chain that set a proposal off, and a transfer marked `reelix-strategy`, are tested.
- No live check against the owner's qBittorrent and library: the tests use a fake downloader and the fake qBittorrent with real hard links in a temporary folder.

