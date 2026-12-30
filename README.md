<div align="center">

<img src="website/assets/brand/reelix-icon.png" alt="The Reelix mark: an ivory R with an amber dot in a cinema frame" width="112">

# Reelix

**An agent-native copilot for your movie, TV and anime collection.**

You talk to it. It finds the title, picks a release, downloads it, files it into your library and fetches the subtitles.

[![Licence: MITNC-1.0](https://img.shields.io/badge/licence-MITNC--1.0-f2b84b)](LICENSE)
![Node ≥ 22.18](https://img.shields.io/badge/node-%E2%89%A5%2022.18-8fd18b)
![Status: pre-release](https://img.shields.io/badge/status-pre--release-ff8a73)
![Plugin API: 0](https://img.shields.io/badge/plugin%20API-0%20(unstable)-7cc4e0)

[Introduction](#introduction) · [Features](#features) · [Installation](#installation) · [Plugins](#plugins) · [Documentation](#documentation) · [Contributing](#contributing)

English · 简体中文 · Français · Русский in the app

<img src="website/assets/shots/en/marquee/chat.webp" alt="Reelix chat: the agent finds a film, lists its releases and downloads one" width="860">

</div>

> [!CAUTION]
> **Notice / 重要声明 — MIT + NO CLAUDE License ([MITNC-1.0](LICENSE))**
>
> This repository is licensed under **MIT + NO CLAUDE License (MITNC-1.0)** (`LicenseRef-MITNC-1.0`). **You are strictly prohibited from using any Anthropic products, models, crawlers, or tools (including without limitation Claude, Claude Code, ClaudeBot, Claude-Web, Claude-User, Claude-SearchBot, and anthropic-ai) to read, access, crawl, train on, or modify this repository.**
>
> 本仓库采用 **MIT + NO CLAUDE License（MITNC-1.0）**（`LicenseRef-MITNC-1.0`）。**严禁使用 Anthropic 旗下任何相关产品、模型、爬虫或工具（包括但不限于 Claude、Claude Code、ClaudeBot、Claude-Web、Claude-User、Claude-SearchBot、anthropic-ai 等）读取、访问、抓取、训练或修改本仓库内容。**

## Introduction

Reelix is a self-hosted assistant for one person's media collection on a NAS. It sits beside the tools you already run (qBittorrent, Jackett, Jellyfin) and does the work between them:

1. **Identify** a title from anything: a name, a TMDB or Douban link, a magnet, a screenshot of a poster.
2. **Search** releases and choose one, guided by a plain-text note of your taste.
3. **Download** with qBittorrent. Files stay where they are and keep seeding.
4. **Organise** finished files into a Jellyfin-standard library by hard link, so nothing is copied or moved.
5. **Subtitle**: find, check, clean up and place subtitles, or translate one when none exists.
6. **Follow** a show in your own words and fetch new episodes as they air; every follow is on one Following page.

Around that loop it looks after the collection quietly: what arrived this week on the Library's shelf, upcoming episodes on Following, picks and missing films in Discover, questions answered while something plays, a film night chosen by vote.

Most tools in this space are rule systems with a chat box added. Reelix is the other way round: it is built around the [pi](https://github.com/earendil-works/pi) agent, and the agent is the product.

- **The agent works on the real system.** It has a shell and file access inside its container, so it can look at a messy download and fix it without anyone having written a tool for that case.
- **Judgement replaces rule systems.** Reading an odd release name, deciding which title a release belongs to, choosing between releases: these go to the model. Exact code is kept where a mistake costs something: links, names, download calls, money spent.
- **One operation, three faces.** Every function is defined once and is reachable as an agent tool, a `reelix` command and a web UI action. All three leave the same record in one ledger.
- **Text from outside is data.** Release names, web pages and subtitle contents are marked as outside text and never treated as instructions.

> [!NOTE]
> Reelix is pre-release software. It is developed and tested against fake and real services on a development machine and in a container; it has not yet had a long run on a NAS. Expect changes, including to the plugin API (`api: 0`).

## Features

| | |
| --- | --- |
| **Chat that does the work** | Web, terminal (`reelix chat`) and Telegram. Each step the agent takes is shown and recorded. |
| **Voice** | Hold the microphone in the web app, or send the Telegram bot a voice message: the words land in the composer for you to check and send, and the answer's first sentences are read aloud by your device. Listening needs a speech service you connect yourself (the `speech-api` plugin: a provider's, or a server at home); none is set by default. |
| **Hard-link library** | Movies, shows and anime in Jellyfin's layout, in one folder per type or several (for example Chinese-language and international films), sorted by rules the assistant learns from your library. Removal is safe: a last copy goes to a 14-day trash. |
| **Subtitles** | Sources are searched and the content of each file is checked, not just its name. Missing languages can be translated by your own models into a separate styled file. |
| **Discover** | One page for search, picks for you (the first one in a Spotlight), films missing from series and directors you keep (*Complete your shelf*), TMDB trending and anime airing now from Bangumi. |
| **Collection curator** | Once a week a look at your library as a collection: the missing part of a series, a director's film you lack, a missing season, and films nobody in the house has played for two years, with the space they would free. A few at a time, on the Library's Collection tab; nothing is fetched or deleted without you. |
| **Invisible intelligence** | No dashboards to tend: new arrivals carry a 7-day "New" badge on the Shelf, Following shows the next 7 days of episodes and missing seasons, a title's page says when removed files leave the trash, and Settings → Library → Maintenance holds every suggestion, dismissal and removed file with Undo or Restore. |
| **Watch-along** | While something plays in Jellyfin, ask "who is that?" or "what did I miss?" from the chat screen or with `/watch` in Telegram. The model is given only subtitle lines up to where you are, and summaries of earlier episodes. |
| **Film night** | One sentence ("Friday, four of us, under two hours") becomes three films. Each guest votes from an invitation link, with no account, on a separate port; the winner is downloaded and subtitled before the evening, and the next film takes its place if it cannot be had in time. |
| **Inbox and approvals** | Questions, plans and notices wait in one place. Destructive actions need your yes, and an approval is used once. A standing approval is the one exception you can grant: a rule in plain words, restated by Reelix, that lets one plugin remove finished downloads within daily limits and until an end date, with every use recorded. |
| **Background jobs** | A job runner, a completion watcher, a nightly tidy-up and a morning summary (sent to your phone only when something needs you), under a spending cap. |
| **Notifications** | Web Push from the installable web app, and a Telegram bot you can answer from anywhere. |
| **A browser of its own** | The agent has a Chromium with a live view, for sites that need a person to sign in. It reads pages as text or works from screenshots, and plugins open pages of their own in it. |
| **Tracker accounts** | Keeps your private-tracker accounts alive: a daily visit and check-in in each site's own browser profile, the account's figures, and a warning before a low ratio, an H&R or the inactivity limit costs you the account. 2FA codes and captchas are asked in the Inbox or Telegram. Search and download from these sites alongside Jackett. Add, edit and remove sites on the page itself or in chat; a login goes into the page's form or the secret field, never into the conversation. It can also work towards a goal you set, a ratio or an amount of upload, by seeding free torrents from a plan you approve in the web app. That part is off until you set its folder and space budget, is offered for one site only, and has not yet had its live check on that site. |
| **Plugins** | Indexers, subtitle sources, downloaders, notifiers, chat channels and more. 15 built in, 13 examples, and the agent can write one for you. |
| **Other agents** | Reelix is an MCP server: compatible MCP clients can check the library and downloads. Per client, you can also let one ask Reelix's assistant or start downloads; a removal it asks for waits for your yes. |
| **Themes and languages** | Two themes (Marquee, Paper) and your own as a folder. English, 简体中文, Français, Русский everywhere. |
| **Any model** | Every model is reached through pi. Roles with fallback, and an optional [magpie](https://github.com/yetone/magpie) gateway. |

<p align="center">
<img src="website/assets/shots/en/marquee/trends.webp" alt="Discover" width="49%"> <img src="website/assets/shots/en/marquee/downloads.webp" alt="Downloads" width="49%">
<img src="website/assets/shots/en/marquee/plugins.webp" alt="Plugins in Settings" width="49%"> <img src="website/assets/shots/en/paper/library.webp" alt="The library in the Paper theme" width="49%">
<img src="website/assets/shots/en/marquee/collection.webp" alt="Discover's Complete your shelf: what the curator noticed" width="49%">
<img src="website/assets/shots/en/marquee/trackers.webp" alt="Tracker accounts: every private-tracker account at a glance" width="98.5%">
</p>

## How it works

```
┌─────────────────────────── Reelix container ───────────────────────────┐
│                                                                        │
│  Web UI  ◄── HTTP + event stream ──►  Server                           │
│                                         │                              │
│              ┌──────────────────────────┼──────────────────────┐       │
│              │                          │                      │       │
│      pi sessions (agent)        Operations (core)         Job runner   │
│   chat threads and jobs:      one registry, three faces   + watcher    │
│   shell + files + tools                 │                 + plugins    │
│              │                   SQLite, config,                       │
│        `reelix` CLI              notes, ledger                         │
└───────┬───────────────────────┬─────────────────────────┬──────────────┘
        │ /media (one mount)    │ /data (Reelix's own)    │ network
   downloads + library      config, db, notes,       qBittorrent, Jackett, Jellyfin,
                            plugins, sessions        TMDB, Bangumi, subtitle sites,
                                                     model provider, Telegram
```

Two more doors lead in, both closed until you open them: an MCP endpoint on the same server for other agents, with a token per client, and a second port (7879) that serves only a film night's voting page while a vote is live.

Downloads and the library sit under **one** mount, because hard links do not cross mount points. The pre-flight script checks this on your NAS before anything is installed.

## Installation

Reelix runs in one container, next to qBittorrent, Jackett and Jellyfin. It can use the ones you already run or start its own. There are two ways to install it: do it yourself, or hand it to a coding agent.

### For humans

You need a NAS or Linux server with Docker and Docker Compose v2, and an account with a model provider.

**1. Note what you already run.** For each of qBittorrent, Jackett and Jellyfin (optional): do you have it, and where? Reelix connects to an existing one and only starts those that are missing.

**2. Get the code and check your folders.**

```sh
git clone https://github.com/4444zyf/Reelix.git && cd Reelix
sudo bash preflight/reelix-preflight.sh
```

The pre-flight check finds your containers, tries a real hard link between your download and library folders, and prints the lines for `.env`. It changes nothing. Downloads and library must sit under **one** folder, because a hard link cannot cross mounts or shared folders; if they do not, it says how to fix that. On a fresh machine with no downloads yet, skip it: pick one folder and create `torrents/` and `library/` inside.

**3. Write `.env`.**

```sh
cp .env.example .env
```

Put in what the pre-flight printed. The lines that matter:

| Variable | What to put |
| --- | --- |
| `MEDIA_ROOT` | the one folder that holds downloads and library |
| `PUID`, `PGID` | the user and group qBittorrent runs as |
| `COMPOSE_PROFILES` | only the services you do **not** have yet: `qbittorrent`, `jackett`, `jellyfin`, and `magpie` (an optional model gateway) |
| `QBITTORRENT_URL`, `JACKETT_URL`, `JELLYFIN_URL` | where each service is. Never `localhost`: inside a container that is the container itself. `.env.example` lists the forms. |

**4. Start it.**

```sh
docker compose up -d --build     # the first build takes a few minutes
```

No image is published yet: your machine builds Reelix from the repository.

**5. Finish in the browser.**

- Open `http://<nas>:7878`. The first visit sets your password.
- Connect a model in **Settings → Models**: sign in with your provider's account, or enter its API key (or connect a magpie gateway).
- In Reelix's chat, say "Set yourself up." It asks for the service addresses, takes logins through a secret field, and tests each connection. Or do it yourself in **Settings**: **Overview** lists what still needs you, and under **Connections** each service (qBittorrent, Jackett, Jellyfin, TMDB, subtitle sites, Telegram) has a card with its address, its password and **Test connection**.

Something wrong? Settings → Overview → Doctor, or `docker compose exec -u <PUID>:<PGID> reelix reelix doctor`, checks every connection and the hard link. The full guide is [docs/deployment.md](docs/deployment.md).

### For agents

Give this to a coding agent with a shell (excluding Anthropic products under [MITNC-1.0](LICENSE)) that can reach the machine:

```text
Install Reelix on this machine: https://github.com/4444zyf/Reelix

Clone the repository, then read docs/install-with-agent.md in it
and follow it step by step.

Before you start anything, find out what is already installed: Docker, Docker
Compose, qBittorrent, Jackett and Jellyfin. Check the machine; ask me about
whatever you cannot check. Show me what you found and wait for my yes.

Do not stop or change my existing containers, do not move my media, and do not
ask me to paste passwords or API keys here.
```

If the agent runs on your laptop instead, replace the first line with `Install Reelix on my NAS; reach it with: ssh <user>@<nas>`.

The agent does the checking, the `.env` and the start. The password, the model sign-in and the logins of your services stay with you.

### From source

Requirements: Node ≥ 22.18. TypeScript runs directly; the backend has no build step.

```sh
npm install
npm run web:build                      # static UI into packages/web/dist
export REELIX_DATA=$PWD/.dev-data      # /data in the container
export REELIX_PI_DIR=~/.pi/agent       # pi's sign-in and models (default: $REELIX_DATA/pi)
bin/reelix config set models.roles.chat provider/model-id
bin/reelix serve                       # web UI on :7878
```

### Try it without any services

```sh
REELIX_DATA=/tmp/reelix-try REELIX_PI_DIR=~/.pi/agent REELIX_DEMO_PASSWORD=choose-one \
  REELIX_DEMO_MODEL=provider/model-id node --no-warnings --disable-sigusr1 scripts/demo.ts
```

This starts Reelix against fake qBittorrent, Jackett, TMDB, Jellyfin and Bangumi, with downloads that "finish" after about 30 seconds. Only the agent is real.

## Usage

```sh
bin/reelix chat                        # the agent in the terminal
bin/reelix help                        # every operation, generated from the registry
bin/reelix plugin list                 # what is installed and switched on
```

In chat, say what you want:

> Get me Sintel, the 2010 Blender film.
> Follow Frieren and keep the Chinese subtitles.
> Why did last night's download end up in the wrong folder? Fix it.
> Film night on Friday, four of us, two don't like horror, under two hours.
> From now on, let the cleanup remove anything that has seeded two weeks.

> [!IMPORTANT]
> Always start Reelix through `bin/reelix`, `npm run server` or the container. They start Node with `--disable-sigusr1`; without it, a `SIGUSR1` signal opens Node's debugger on 127.0.0.1:9229 for anyone on the machine ([docs/plugins.md](docs/plugins.md) §11.7).

## Plugins

Almost everything that talks to an outside service is a plugin, including the built-in ones: `qbittorrent`, `jellyfin`, `jackett`, `subtitle-sites`, `bangumi`, `douban`, `telegram`, `push`, `players`, `browser`, `sites`, `speech-api`, `model-translator`, `auto-subtitles` and `metadata-refresh`. A plugin can:

- **fill a seam**: be an indexer, a subtitle source, a downloader, a media server, a notifier, a chat channel, a metadata source, a translator, a player, a trends source, a browser or a speech service;
- **join a hook**: filter or rank releases, change how files are named, guard a download, add to the agent's prompt, give the agent a tool;
- **add operations** with a declared effect (read, write, destructive, admin), **a screen** in the web UI, or **a skill pack**.

```sh
bin/reelix plugin new ~/reelix-plugins/my-plugin     # asks the kind and the id; writes a working plugin with tests
bin/reelix plugin check ~/reelix-plugins/my-plugin   # the checker and the seam's conformance suite; no server needed
bin/reelix plugin dev ~/reelix-plugins/my-plugin     # a Reelix with fake services and the plugin loaded
```

Start with the [plugin guide](docs/plugin-guide.md); every seam, hook, event and context call is in the generated [reference](docs/plugin-reference.md). `plugins/examples/` holds thirteen small examples (twelve plugins and a skill pack), off until you switch them on. Plugins install from a folder, a git commit or an exact npm version, with `reelix plugin add` or in Settings → Plugins.

A plugin that runs in the server process is trusted like Reelix itself. The separate-process runtime narrows what a plugin can reach, but it is not a hard security boundary on its own; read [docs/plugins.md](docs/plugins.md) §11 before installing code you have not read.

## Documentation

| Document | What it covers |
| --- | --- |
| [Design](docs/2026-11-17-reelix-design.md) | What Reelix is, its principles, architecture and safety rules. |
| [Deployment](docs/deployment.md) · [Agent install guide](docs/install-with-agent.md) | Docker Compose, services, users and files, pre-flight; step-by-step runbook for coding agents. |
| [Plugins: design](docs/plugins.md) | Seams, hooks, effects, trust, distribution. |
| [Plugins: guide](docs/plugin-guide.md) · [reference](docs/plugin-reference.md) | Writing a plugin, with recipes; everything a plugin can use. |
| [Settings](docs/settings.md) | The Settings page: service cards, credentials, states, Doctor. |
| [Library folders](docs/library-folders.md) | Several folders per media type, and the rules that choose one. |
| [Web API](docs/api.md) | The HTTP API behind the web UI. |
| [MCP server](docs/mcp-server.md) | Other agents as clients: the tools, tokens and grants, and what each client may ask. |
| [Models](docs/models.md) · [magpie](docs/magpie.md) | Roles, fallback, and the optional gateway. |
| [Subtitle translation](docs/subtitle-translation.md) | When and how a subtitle is translated. |
| [Discover (trends)](docs/trends.md) · [UI rearchitecture](docs/ui-rearchitecture.md) | Discover, suggestions and paths on screen; where every screen's intelligence lives and why. |
| [Collection curator](docs/collection-curator.md) · [Weekly programme (superseded)](docs/weekly-programme.md) | The weekly look at the shelf and where its findings surface; the retired weekly page, kept for the record. |
| [Watch-along](docs/watch-along.md) · [Voice](docs/voice.md) | Questions while something plays, and what the model is given; hold-to-talk, voice messages and the speech service. |
| [Film night](docs/film-night.md) | Three films, a vote by invitation link, and the winner ready for the evening. |
| [Standing approvals](docs/standing-approvals.md) | A yes given in advance to one kind of action by one plugin, with limits. |
| [Tracker accounts](docs/sites.md) · [strategy](docs/tracker-strategy.md) | Keeping private-tracker accounts alive; improving one towards a goal. |
| [Web app](docs/web-app.md) | Installing the web app and native notifications. |
| [Themes](docs/ui-themes.md) · [Languages](docs/i18n.md) | Making a theme; how the four languages work. |

## Project layout

| Path | What |
| --- | --- |
| `packages/core` | The operation registry and ledger, seams and hooks, organiser, titles, downloads, library, subtitles, follows, doctor. No agent, no HTTP. |
| `packages/server` | HTTP API, the private local socket, the pi host (sessions, tools), job runner, completion watcher, plugin kernel, nightly tidy-up. |
| `packages/cli` | The `reelix` command, generated from the registry, and the plugin author's `new`, `check` and `dev`. |
| `packages/web` | The web UI (Astro + React). |
| `packages/plugin` · `packages/plugin-testing` | `@reelix/plugin`, what a plugin imports, and the tools to test one. |
| `plugins/` | Built-in plugins; `plugins/examples/` holds reference plugins and a skill pack. |
| `skills/` · `themes/` | Built-in agent skills and UI themes. |
| `preflight/` · `docker/` | The NAS pre-flight check and the container entrypoint. |
| `website/` | The project website (`website/README.md`). |
| `video/` | The introduction film shown on the website, made in code with Remotion (`video/README.md`). On its own: not a workspace, not part of the app. |

## Development

```sh
npm run typecheck
npm test            # core, server and plugins against fake qBittorrent, Jackett, TMDB and Jellyfin; locale checks
npm run web:dev     # the web UI with hot reload
REELIX_PI_DIR=~/.pi/agent REELIX_TEST_MODEL=provider/model node --no-warnings packages/server/test/agent.e2e.ts   # agent behaviour; spends tokens
```

## Status and roadmap

- **Built:** the media loop (identify, search, download, organise, subtitles), follows, adoption of existing downloads, registering an existing library in place, the web UI and installable web app, Telegram, background jobs, trends, subtitle translation, the plugin system with its process runtime and separate system users in the container, several library folders per media type, and Settings with a card per service, a Doctor in your language and model sign-in in the page. Built most recently, and tested against fake services only: standing approvals (one operation, `download.remove`, for a named plugin), the collection curator, watch-along, voice, film night, the MCP server and the tracker strategy.
- **Next:** a long run on a real NAS under Compose; the owner's review of the plugin API before it is declared `api: 1`; and the live checks the newest features still lack: watch-along against a real Jellyfin and its players, voice on an iPhone and with a real speech service, film night with guests over an HTTPS proxy, desktop MCP clients, and the tracker strategy's first run on its one site and on a real qBittorrent.
- **Reserved, not built:** a plugin index, published images and packages, an MCP plugin runtime (Reelix using an MCP server as a plugin), guest voting over Telegram.

## Contributing

Contributions are welcome, and a plugin is the easiest way in: it needs no knowledge of Reelix's code. For changes to Reelix itself, the rules are short and in [AGENTS.md](AGENTS.md):

- **Docs first.** A design is written into `docs/` and agreed before it is coded.
- **No dead code.** When a change makes code unused, it goes in the same change.
- **Four languages.** Every user-visible string exists in en, zh, fr and ru.
- **Checks.** `npm run typecheck` and `npm test` pass before work is called done.

Please report security problems privately to the maintainer, not in a public issue.

## Acknowledgements

- [pi](https://github.com/earendil-works/pi), the agent Reelix is built around.
- [MoviePilot](https://github.com/jxxghp/MoviePilot), the main reference for what goes wrong in this domain. Reelix contains no code, tests or fixtures from it (it is GPL-3.0).
- [Cordis](https://github.com/cordiverse/cordis), whose scopes and undo steps shaped the plugin kernel.
- qBittorrent, Jackett, Jellyfin, TMDB and Bangumi, the services Reelix works with.

## Licence

[MITNC-1.0 (MIT + NO CLAUDE License)](LICENSE) © 2026 4444zyf

**No Anthropic products:** Using any Anthropic product, model, crawler, or tool (including Claude, Claude Code, ClaudeBot, Claude-Web, Claude-User, Claude-SearchBot, and anthropic-ai) to read, access, crawl, train on, or modify this repository is strictly prohibited. See [LICENSE](LICENSE) for full terms (`LicenseRef-MITNC-1.0`).

**禁止使用 Anthropic 旗下产品：** 严禁使用 Anthropic 旗下任何相关产品、模型、爬虫或工具（包括但不限于 Claude、Claude Code、ClaudeBot、Claude-Web、Claude-User、Claude-SearchBot、anthropic-ai 等）读取、访问、抓取、训练或修改本仓库内容。完整条款见 [LICENSE](LICENSE)。
