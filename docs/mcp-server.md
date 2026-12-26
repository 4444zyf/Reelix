# Reelix as an MCP server

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [api.md](api.md), [2026-11-17-reelix-design.md](2026-11-17-reelix-design.md) §3.3 (operations), §4.5 (jobs), §9 (safety), [plugins.md](plugins.md) §11.2 (who may run what).

## 1. What it is

Other agents can ask Reelix to report, and later to find and fetch: Claude Code while the owner is coding, Claude Desktop, a home assistant ("is the new episode in?"). They speak the Model Context Protocol (MCP) to Reelix's own server and get a handful of tools.

Why: Reelix already holds the library, the skills and the judgement for this work. Another agent should not have to learn release names or Reelix's many operations.

It comes in **two stages**. Stage 1 is three exact read tools: cheap, no model, nothing changes. Stage 2 adds `reelix_ask`, which hands a request to Reelix's own assistant, and is switched on only after the controls of §5 exist. §9 puts that split to the owner.

**This is not the "MCP plugin runtime"** that the README roadmap and plugins.md §11.7 reserve. That runs the other way: Reelix *using* an MCP server as a plugin (`runtime: "mcp"`). It stays reserved and is not designed here.

### What the owner sees

- **Web.** Settings → Services gets a card "Other agents". The owner adds a client there, copies its configuration once, sees what each client asked, and can cut it off. In stage 2, anything a client wants removed appears in the Inbox as a question from that client, by name.
- **Chat.** The assistant can say which clients exist and what they did (`mcp.clients`). It cannot create one.
- **Telegram.** In stage 2 an approval question from a client arrives like any other. Answering there counts only on a channel the owner allowed to approve.

## 2. What Reelix had before MCP

| What | Where | What it means here |
| --- | --- | --- |
| One registry of operations with an effect and a JSON schema | `packages/core/src/registry.ts` | The exact tools are three operations, narrowed |
| The HTTP API behind the session cookie; requests with a foreign `Origin` refused | `packages/server/src/http.ts`, `originAllowed` in `packages/core/src/config.ts` | `/mcp` is a second door with its own check. **There are no API tokens today** |
| Tokens on the local sockets, in memory, naming an actor | `packages/server/src/socket-tokens.ts` | The same idea; these die with the process |
| `admin` operations: the owner, and the agent where an operation is marked `agentMay`; never a plugin | `checkActor` in `registry.ts` | A new actor, `mcp:<client>`, is treated as plugins are |
| An approval record is demanded **only** when a plugin runs a `destructive` operation, or the agent runs a plugin's | `runRegistered`, `destructiveApproval` | For the agent, Reelix's own `download.remove` and `library.remove` have no such gate (plugins.md, C2) |
| Approval records: one operation and input, made only from an answer by `owner:*`, used once, expiring | `packages/core/src/approvals.ts` | An outside agent cannot make one |
| `ownerApproves`: private to the agent's tools; it parks only `job` sessions, others are told to call again | `packages/server/src/agent/tools.ts` | Stage 2 extends it to the new session kind |
| `inbox.answer` refuses a non-owner only on items something waits on, and takes `channel:` answers as the owner's there | `answerInbox`, `answeredByOwner` in `packages/core/src/inbox.ts` | Stage 2 adds `mcp:` to the refusal |
| The agent's `reelix` tool runs any operation by name | `buildTools` in `agent/tools.ts` | Not given to an MCP session |
| Jobs: own session, parking, resuming, two at a time. A run at the spending cap is **queued for tomorrow**; `resume` runs a parked job at once, past the queue; "Continue in chat" turns a job into an ordinary chat | `packages/server/src/jobs.ts` | Each of the three must change for MCP runs (§5.4) |
| Redaction of known secret values and patterns, applied to an operation's `text`. **Its `output` is returned as it is** | `runRegistered` | MCP answers are built from named fields, then redacted |
| `title.find` saves what it finds in TMDB | `fetchTitle` in `packages/core/src/titles.ts` | "Read only" is not "writes nothing" (§4.2) |

Two facts shape the design:

1. **The assistant's limits are soft, and its reach is wide.** A chat session has a shell, file tools and every operation, and "wait for the owner" is an instruction in the prompt. That was the owner's choice for the owner's own conversations. For a caller that is not the owner, every limit must be a lock, and the list of what it can reach must be written down, short.
2. **`reelix chat` cannot be the way in.** `packages/server/src/terminal.ts` refuses while the server runs.

## 3. The protocol, as checked

Read on modelcontextprotocol.io on 2026-12-07:

- **The current revision is 2026-07-28.** It is stateless: no `initialize` handshake, no sessions. Every request carries its version and the client's name in `_meta`. A server must answer `server/discover`. State across calls uses "explicit, server-minted handles passed as ordinary tool arguments".
- **Streamable HTTP there:** one endpoint that accepts POST; each request gets one JSON object or a stream scoped to it. The headers `MCP-Protocol-Version`, `Mcp-Method` and, for a tool call, `Mcp-Name` must match the body, else 400 with error −32020. A server **must** validate `Origin` (403 when invalid) and **should** authenticate every connection.
- **The revision before, 2025-11-25,** uses the handshake; a session id is optional there.
- **Authorization is optional.** A server that implements it over HTTP "SHOULD" follow the OAuth 2.1 flow. A fixed bearer token is not that flow; the specification neither offers nor forbids it. A token goes in the `Authorization` header, never in the address.
- **Tasks** (durable requests with polling) are an optional extension, no longer core.
- **Claude Code** (code.claude.com/docs/en/mcp): a remote server is `"type": "http"` with `url` and `headers`; `${VAR}` is expanded in headers; its newer runtime speaks 2026-07-28 and falls back to the handshake. An HTTP tool call left without an answer for five minutes times out; a call running two minutes may be moved to the background, with exceptions by session.

Not checked: the 2026-07-28 authorization page itself; how Claude Desktop reaches a server on a home network (§7.2); the official TypeScript SDK's current release (§10, step 1).

## 4. Stage 1: three exact reads

### 4.1 The shape

| | Shape | For | Against |
| --- | --- | --- | --- |
| a | Many operations as tools | Exact, no model | The caller must learn the loop and chooses releases without Reelix's skills; every operation is an exposure decision |
| b | One `ask` tool | Reelix's judgement is the product | A model call for "is it there?"; and an assistant session is the largest thing Reelix could expose |
| c | **A few exact reads; `ask` added later** | The common questions are answered exactly and safely at once; judgement arrives when its locks do | Stage 1 cannot fetch anything |

**Recommended: c.** Reading is exact. Finding and fetching need judgement, so they go through `ask` and never through exact tools that change things. But `ask` needs §5 first.

### 4.2 The tools

**Deny by default.** There is one list, in code, of the operations MCP can reach and of the fields of each answer. Anything not on it does not exist for a client. There is no tool that names an operation.

| Tool | Operation | Input | Fields returned |
| --- | --- | --- | --- |
| `reelix_library` | `library.list` | `query` (optional, a name) | Per title: id, kind, name, original name, year, how many files |
| `reelix_title` | `title.find` | `query`, `year` (optional) | The match or candidates: id, kind, name, original name, year, overview; whether it is in the library; seasons with episode counts held |
| `reelix_downloads` | `download.status` (all titles, or one `hash`) | `hash` (optional) | Hash, name, title name, state, progress, size, estimate |
| `reelix_collections` | `collections.list` | `query` (optional) | Per collection: id, name, notes, locked, item/owned/missing counts, updated_at |
| `reelix_collection` | `collections.get` | `id`, `limit?`, `offset?` | Collection metadata + paginated ordered items (position, title_id, kind, media_class, name, original_name, year, in_library, file_count, note); no exclusions, paths, or provenance |

- **Disclosure note for collections:** connected MCP clients can read collection names, notes, and item notes (parallel to `notes/preferences.md` in `reelix_ask`). Every string goes through `redactDeep()` (`app.redact()`), which scrubs configured secrets — not arbitrary personal prose. `mcpSystemPrompt()` omits the automatic collection summary; inside `reelix_ask`, `collections_list` and `collections_get` are read-only tools. All mutating `collections.*` operations are denied for `mcp:*`.

- **Never returned:** paths, the owner's notes on a title, reasons and notes of downloads, ratings sources, settings, anything of a plugin. Fields are copied by name into a new object; that object is then redacted through every string in it, since an operation's `output` is not redacted today.
- **What "read only" means.** `reelix_title` may save TMDB's facts about a title, as every search in Reelix does. That is a cache of public data. Nothing is downloaded, filed, followed or removed, and no setting changes.
- No resources, no prompts. Descriptions are in English, for a model.

### 4.3 Transport and sign-in

**HTTP on the existing server**, at `POST /mcp`. A stdio command on the NAS would mean SSH or Docker in the client's configuration; it is not built.

- **Encrypted, or local.** `/mcp` answers a connection from the same machine. From anywhere else it answers only when the request came through something the owner listed in the setting `mcp.allow_from`: the address of an HTTPS reverse proxy, which must say `X-Forwarded-Proto: https`, or the network of an encrypted tunnel (a VPN). List a reverse proxy even if it connects over loopback. Configure it to replace `X-Forwarded-Proto` with the incoming scheme and append the connecting address to `X-Forwarded-For`. The list starts empty. Reelix relies on the owner to list only networks that are encrypted.
- **What counts as the same machine.** A connection from a loopback address that carries no forwarding header and whose `Host` header names the machine by a loopback name (`localhost`, `127.0.0.1`, `[::1]`). Something on the machine that relays connections from elsewhere (a reverse proxy, a TCP forwarder, a forwarded SSH port open to the network) also connects from loopback; it passes on the name its caller used, or says it forwards, and is refused with 403 until it is listed as a proxy. So a client on the machine connects to `http://localhost:<port>/mcp`, not to the machine's network name. **The limit of this check:** a relay that rewrites `Host` to a loopback name and adds no forwarding header cannot be told from a local client. Do not put one in front of `/mcp` on plain HTTP; list an HTTPS proxy instead.
- Outside `/api/*`. It never accepts the session cookie.
- **Any request with an `Origin` header other than Reelix's own: 403.** Agents send none.
- `Authorization: Bearer <token>` on every request; without a valid one, 401 with `WWW-Authenticate: Bearer`. Wrong tokens are counted per connecting address (not per `X-Forwarded-For`, except from a listed proxy) and limited as sign-in attempts are: five, then 15 minutes of waiting. `/mcp` keeps this count for itself. The web sign-in has its own, so wrong passwords there, whatever address they claim in `X-Forwarded-For`, never make a client wait.
- Revision 2026-07-28, and the 2025-11-25 handshake without a session id. GET and DELETE: 405. One JSON object per request; no streams.
- **Built on the official TypeScript SDK**, `@modelcontextprotocol/server` 2.4.0. Both revisions use its HTTP handlers.

**Tokens, one per client.** Made in Settings by the owner (`mcp.client_add` is `admin`, not `agentMay`). 32 random bytes, shown **once**, kept only as a SHA-256, kept out of the ledger (`recordOutput`). Not OAuth: an authorization server and discovery documents are a great deal of surface for one owner. The cost: hosted connectors cannot connect.

### 4.4 Data, operations, limits

| Kept | Where | For |
| --- | --- | --- |
| Clients: id, name, token hash, limits, created, last used, revoked | `mcp_clients` | Until removed |
| Calls: client, tool, time, duration, outcome, the input's words (redacted, 2,000 characters at most) | `mcp_calls` | 30 days |

| Operation | Effect |
| --- | --- |
| `mcp.clients` | read: each client, today's calls, its last calls; never a token |
| `mcp.client_add`, `mcp.client_change`, `mcp.client_revoke` | admin, owner only |

Limits: 60 calls a minute per client, then 429. No model is used in stage 1. A revoked token gets 401 on its next request.

## 5. Stage 2: `ask`

Not enabled until everything in this section is built and tested. Until then the tool is not listed.

### 5.1 The tools

| Tool | Input | Answer |
| --- | --- | --- |
| `reelix_ask` | `request` (words), `request_id` (the caller's own, required), `wait_seconds` (at most 45) | `{ handle, state, answer?, waiting?, downloads? }` |
| `reelix_status` | `handle`, `wait_seconds` (optional, at most 45) | The same, as it is now |

Every client can check a handle it owns. Only clients with **May ask the assistant** can start a request.

`state` is `working`, `waiting_for_owner` (with what was asked, in words; **nothing the caller can do approves it**), `done`, `failed` or `stopped` (with the reason). `downloads` lists `{ hash, name }` from the ledger entries of this run, not from the assistant's prose. `handle` is the run's id and belongs to its client. The tasks extension is not used.

**The same `request_id` from the same client always answers with the same handle**, working or finished, for 7 days. A reply lost on the way cannot start a second run.

### 5.2 The session

An `ask` is a job run of a new kind, in a session of a new kind, `mcp`. Its actor is `mcp:<client>:<run>`.

**Its tools are a list, not the assistant's tools minus some:**

| Tool | Narrowed how |
| --- | --- |
| `title_find`, `title_trending`, `library_list`, `download_status` | The field lists of §4.2 |
| `release_search`, `release_files` | As today; handles, never links |
| `download_add` | Requires a release handle and title ID. Accepts optional episode, file selection, and reason fields. Forbids raw magnets and hidden or RAR overrides. |
| `download_remove` | Behind the owner's approval (§5.3) |

Not in the session: the shell, file tools, the browser, the `reelix` tool, `notify`, `ask`, `show`, every plugin's typed tool, plugins' extensions and prompt sections, and every other operation: no follows, no subtitles, no organising, no settings, no notes. A follow is left out on purpose: it would later start ordinary agent jobs, with a shell, outside this client's limits and revocation.

**A download an ask started stays outside ordinary agent jobs too.** The watcher follows it like any download and files it by code when that is routine. When code cannot file it, or it stalls, no agent job is started for it: the filing job has a shell and the stalled job may add a replacement and remove the transfer, both outside the client's grant. The owner gets one Inbox notice naming the client instead, and decides in chat. Which downloads these are is read from the ledger (a `download.add` by an `mcp:` actor), so it holds after the client is revoked.

**The registry enforces the same operation list.** It refuses `admin` operations and verifies that ask operations belong to an active run for the client.

**What the model is given.** Reelix's rules and the request. The request is named as coming from a program the owner connected, which is not the owner. The library note and per-title notes are not given. Whether the **preferences note** is given is question 4: it is what makes Reelix's choice of release the owner's choice, and a client that may ask could draw its contents out.

**Skills.** The session's `read` tool opens only the built-in `acquire/SKILL.md` and `choosing-releases/SKILL.md` files. Each read counts toward the tool limit.

A caller's words can steer whatever the session can reach. That is why the list is this short.

### 5.3 Approval

The only destructive operation on the list is `download_remove`, because it has a preview today.

- The registry refuses an `mcp:` actor's destructive call without an approval record: the plugin rule in `runRegistered`, extended. The record is bound to the preview's target as well as the input, as it is for the agent's calls to a plugin's destructive operation.
- `ownerApproves` is extended to park an `mcp` run. The Inbox question says who asks: "Claude Code (another agent) asks to remove …", with the preview.
- The caller gets `waiting_for_owner`. Approved: the run resumes, calls again, the record is used up. Declined, or unanswered for 24 hours: the run ends.
- **A client can never approve.** A record is made only from an answer by `owner:*`; no MCP tool answers the Inbox; `inbox.answer` and `proposal.decide` refuse `mcp:` actors; the session has no other door.
- Standing approvals ([standing-approvals.md](standing-approvals.md)) do not cover MCP sessions: no rule there matches an `mcp:` actor.

### 5.4 Revocation, limits and deadlines

Jobs do not behave this way today; these are changes to `packages/server/src/jobs.ts` for this kind of run only.

| Control | Rule |
| --- | --- |
| The grant is checked again | Before a run starts or resumes, before each model request, and in the registry before each operation. A resumed turn loads the client's current tool grant. |
| Revocation | Queued and parked runs of the client are cancelled, the running one is aborted, its open Inbox questions are dismissed and their unused approval records dropped |
| The spending cap | A run that meets a cap ends `stopped`. It is **not** queued for tomorrow |
| Resuming | Through the queue and the checks above, not straight into execution |
| "Continue in chat" | Not offered. It would give the conversation a shell |
| A run's deadline | 10 minutes of work; then `stopped`. Time parked does not count |
| Per run | 30 tool calls; 3 downloads started |
| Per client per day | 50 asks; 10 downloads started; a token count and a cost, each 0 for none |
| At once | One run per client; a second ask is refused with the first's handle |

If Reelix restarts during active work, the run ends as `stopped`. Queued and parked requests keep their handles. A parked run whose question was already answered or dismissed when Reelix stopped is taken up on start, and every five minutes after: approved, it goes back into the queue; otherwise it ends. An approval record that was not written before the stop is not made up: the run asks the owner again.

Spend is counted under `mcp:<client>` and under `background`, whose caps also apply. The count of asks is the limit that always works, since subscription plans report a cost of zero.

A client is added **without** `ask`. "May ask the assistant" and "May start downloads" are separate switches on the client, both off at first.

## 6. Security and privacy, together

- **Stage 1, a client can read:** titles in the library, download states, TMDB's public facts. Nothing else.
- **Stage 2, a client that may ask can also cause:** searches, and downloads up to its counts and within `download.add`'s own free-space refusals. It can learn what the assistant says, which includes whatever the model was given (§5.2).
- **Never:** removal without the owner; any setting, plugin, follow, note or approval; a shell, in its own session or in a job started later for a download it added (§5.2).
- **A leaked token** gives exactly its client's grant until revoked; it cannot be read off the home network, because `/mcp` does not answer there in the clear.
- **Recorded:** every call in `mcp_calls`; everything a run changed in the ledger under its actor. Activity and the Inbox show the client's name.

## 7. Connecting a client

### 7.1 Claude Code

The panel after Create shows a block for `.mcp.json`:

```json
{
  "mcpServers": {
    "reelix": {
      "type": "http",
      "url": "https://reelix.example.net/mcp",
      "headers": { "Authorization": "Bearer ${REELIX_MCP_TOKEN}" }
    }
  }
}
```

and the token on its own, to be stored as `REELIX_MCP_TOKEN` in the environment Claude Code runs with. **The token is never placed in a command.** The panel offers no `claude mcp add … --header` line: it would leave the token in the shell's history and the process list. Inject the variable into the environment that starts Claude Code. For a settings file, use the `env` block in your private user settings at `~/.claude/settings.json`. See [Claude Code's MCP configuration reference](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcp-json).

### 7.2 Claude Desktop

Not verified, so a plan to check. Believed: its remote connectors expect OAuth and are reached from Anthropic's side, which cannot see a home NAS; and it installs local servers from a one-file bundle with a form for settings. If so, the panel offers a bundle holding a small stdio program that forwards to `/mcp`; Desktop asks for the address and the token and keeps the token in the system's keychain. Otherwise Desktop waits.

### 7.3 Anything else

The address, the token, and: "send it as `Authorization: Bearer …` on every request; Streamable HTTP; revisions 2026-07-28 and 2025-11-25".

### 7.4 The card

In words; mock-ups come later through Stitch. **Settings → Services → Other agents**: where agents may connect from (`mcp.allow_from`, with the sentence about encryption); the clients, one row each with name, what it may do, last used, today's use, and a menu (Change, Revoke); a row opens to its last 20 calls. **Add a client**: a name and a kind; one button. Then the one-time panel. One form, one Save; no command on the NAS.

**Languages.** The card: `packages/web/src/locales/{en,zh,fr,ru}/settings.json`. The approval question, limit notices and the client's name in Activity: `packages/core/locales/*.json`. Tool descriptions stay English. The assistant answers a request in the request's language.

## 8. Left out

- Reelix using MCP servers as plugins.
- OAuth; hosted connectors; plain HTTP on the home network.
- A tool that runs an operation by name; plugins' tools; follows, subtitles, organising, library removal, `notify`.
- Conversations of several turns; streams; progress; the tasks extension; resources, prompts, sampling, elicitation.
- A client approving by any route; a "trusted" client; standing approvals for clients.
- Handing an MCP run over to chat.
- Handwritten protocol code.

## 9. Decisions

Agreed on 2026-12-08; each question was answered with its recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | Two stages: the three reads first, `ask` second? | **Yes**; both stages are built, `ask` only behind the controls of §5 |
| 2 | `/mcp` only over HTTPS, a listed tunnel, or the same machine? | **Yes** |
| 3 | May a client start downloads without the owner? | **Per client, off at first**; 3 a request, 10 a day |
| 4 | Is the preferences note given to an `ask`? | **Yes, and the card says so** |
| 5 | Follows through `ask` | **Not in this version** |
| 6 | Fixed tokens instead of OAuth | **Yes**; hosted connectors cannot connect |
| 7 | Keep each call's words for 30 days | **Yes** |
| 8 | Claude Desktop | **After Claude Code**, once §7.2 is checked |
| 9 | Approving a client's removal on Telegram | **As every approval:** only on a channel allowed to approve |

## 10. Build order

**Stage 1**

1. **The SDK check.** One pinned version of the official TypeScript SDK; a test that it serves 2026-07-28 and the 2025-11-25 handshake from a Hono route, with Claude Code as a client. Nothing else starts before this passes.
2. **Clients and tokens.** `mcp_clients`, the four operations, the hash, revocation.
3. **The door.** `/mcp`: `mcp.allow_from`, the origin and token checks, the attempt limit, the rate limit, `mcp_calls`.
4. **The list and the three tools.** The allowlist with its field lists, redaction through every string, tests that an unlisted field or operation cannot come out.
5. **The card and the Claude Code panel**, after mock-ups in Stitch; four languages. api.md, README, website follow.

**Stage 2**, after the owner's answer to question 1

6. **Locks.** The `mcp:` actor in `checkActor` and `runRegistered`; the registry-side list; `inbox.answer` and `proposal.decide` refuse it.
7. **The run's controls** (§5.4): idempotency, the deadline, the counts, the cap that stops, resume through the queue, revocation that cancels. Tested with a job that calls no model.
8. **Approval** (§5.3): parking for this kind, the target-bound record, the question naming the client; the test that no client path makes a record.
9. **The session**: its tool list, its prompt, the skills question; tests that every tool not listed is absent.
10. **`reelix_ask` requires the client's ask grant.** `reelix_status` checks handle ownership. Both grant switches are available in Settings.
11. **Claude Desktop**, once §7.2 is checked.

## Implementation status

- **Stage 1.** Migration 20 in `packages/core/src/db.ts` adds clients, calls, and ask records. `packages/core/src/mcp.ts` manages hashed tokens, grants, field selection, and call history. `packages/server/src/mcp.ts` serves the three read tools and status through the pinned SDK. It checks the connecting address, origin, bearer token, and rate before dispatch.
- **Stage 2.** `packages/server/src/mcp-ask.ts` and `packages/server/src/jobs.ts` handle idempotency, queueing and resumption, deadlines, spend, and revocation. The MCP session in `packages/server/src/agent/host.ts` and `agent/mcp-tools.ts` checks spend before each model request. The registry checks the grant and operation limits again. Removal requires a target-bound owner approval.
- **Web.** The localized **Other agents** card in `packages/web/src/components/settings/OtherAgents.tsx` shows grants and recent calls, and issues the token and a separate copyable configuration once. The Inbox and Activity name the client. The browser check exercised client creation, copying, token dismissal, and revocation at 375 px in Marquee and Paper.
- **Verification.** `packages/server/test/mcp.test.ts` exercises both SDK revisions and the Hono endpoint, grants, filtered answers, approval, and job limits. Claude Code 2.1.337 connected on loopback with `.mcp.json` and an environment variable. Its health check used `server/discover` and `tools/list` over revision 2026-07-28. A scripted Pi session over HTTP added a release through fake Jackett and qBittorrent, parked a removal, and completed it after approval through the owner API.
- **After review (2026-12-08).** `packages/server/src/watcher.ts` leaves a download an ask started to the owner instead of starting an agent job (§5.2). `mcpDoor` in `packages/server/src/mcp.ts` also checks the `Host` header of a loopback connection, and `/mcp` counts wrong tokens apart from the web sign-in (`AttemptLimit` in `packages/server/src/auth.ts`; §4.3). `McpAsks` settles parked runs whose question was answered before a restart (§5.4). The revocation and deadline tests now check that the running turn receives the abort signal and that the work budget is kept across a real park and resume.
- **Pending live checks.** Claude Desktop needs a device check before choosing a connection method. The removal-approval path uses the existing Telegram channel permission. Delivery to the owner's Telegram account and runs against their live downloader and model were outside the local verification.
