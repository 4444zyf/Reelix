# Plugin pages

Date: 2026-12-06
Status: **agreed 2026-12-06, built 2026-12-06**

The owner requested a plugin page framework and chose Tracker accounts as the first page. The design decisions are at the end of this document.

Related: [plugins.md](plugins.md) §11 (trust) and §16 phase 8 (screens), [plugin-guide.md](plugin-guide.md) §5.27 (a screen today), [sites.md](sites.md) (Tracker accounts), [ui-themes.md](ui-themes.md).

## Implementation status

- Plugin screens have breadcrumbs, subpages, header actions, a component kit, badges, and live refresh. Tracker accounts is a native screen in the main list (§1.5 and §2.1), with an overview and one page per tracker.
- Tracker operations add, edit, and remove sites in chat. The browser keeps tracker sessions in separate profiles. The tracker indexer searches and fetches torrents alongside Jackett.
- Tests cover the screen bridge, settings recovery, chat credentials, restart timing, browser profiles, search completion, and daily history. The bridge validates and forwards `open: "inbox"`, and the web client opens its own Inbox for such a button.
- Since 2026-12-15 the sites are added, edited and removed on the Tracker accounts page itself, in a form Reelix draws around the frame (§2.7). The list of sites is gone from Settings. Chat adds and changes sites as before (§2.5).

## What existed before this change

A plugin could ship one screen: one HTML document in a sandboxed frame, listed under Plugins in the sidebar, which runs the plugin's own operations through `window.reelix` and gets the language and the theme's colours. The example `finished-cleanup` was its only user.

The earlier bridge supported a single list. It had these limitations.

| Missing | Effect today |
| --- | --- |
| Pages under a screen, each with an address | One view only; no link to "HDSky", no Back |
| A header and a breadcrumb drawn by Reelix | The frame starts under a bare title |
| Components that look like Reelix | Every author writes buttons, cards and tables again, and each looks different |
| The plugin's own translations in the screen | Strings are written into the screen's script, apart from the plugin's locale files |
| An icon and a count in the navigation | A puzzle piece and a title; nothing says "two sites need you" |
| Word from the plugin that something changed | The screen shows old figures until the owner presses a button |

This document adds these six things, and nothing else. It keeps the frame, the Content-Security-Policy and the rule that a screen reaches only its own plugin's operations.

## 1. The framework

### 1.1 Manifest

```json
"screen": {
  "entry": "./screen/index.html",
  "title": "Tracker accounts",
  "icon": "shield-check",
  "kit": 1
}
```

- `icon` (optional): a name from a fixed list of Reelix's icons (the reference lists them). An unknown name is refused at install. Without it the screen keeps the puzzle piece.
- `kit` (optional): the version of the page kit (§1.4) the screen is written for. Without it the screen gets no kit, as today.
- `title` and its translations are unchanged (`screen.title` in the plugin's locales).

### 1.2 Pages and addresses

A screen is still one document. It may show several pages, and the address says which:

- `/plugins/<id>` is the screen's first page; `/plugins/<id>/<path>` is a page under it. The path is the plugin's own (`/plugins/sites/<site-id>`).
- Reelix gives the frame the path when it starts (`reelix.path`) and whenever it changes (`reelix.onPath(fn)`): the owner pressed Back, opened a link, or swiped back on an iPhone.
- The screen moves with `reelix.go(path, { title })`. Reelix changes the address and the breadcrumb and records one step of history. The frame is not loaded again.
- `reelix.go` to the page already shown, with a title, only names it: a page opened from its address (a reload, a link) gets its title this way.
- A path is at most 200 characters of letters, digits, `.`, `-`, `_`, `~` and `/`. Anything else is refused, so a screen cannot write a link to another place into the address bar.
- The scroll position of each page is kept and restored like any other screen's.

Pages are not declared in the manifest: only the screen knows which exist (one per tracker site, say). A path the screen does not know shows the screen's own "not found" from the kit.

### 1.3 The header and the breadcrumb

Reelix draws the top of the page, outside the frame, with its own components:

```
Tracker accounts  ›  hdsky.me                 [ Visit now ]
```

- **The breadcrumb.** "Plugins" opens Settings → Plugins; a screen in the main list (§1.5) has no "Plugins" crumb and starts at its own title, like Reelix's own screens. The plugin's title opens the screen's first page. Each further crumb is a page the screen named with `reelix.go(path, { title })`, at most three deep. On a phone only the last crumb shows, with a Back arrow.
- **Up to two buttons** appear on the right. The screen sets them with `reelix.actions([{ id, label, primary?, busy?, open? }])`. The screen handles ordinary button IDs with `reelix.onAction(fn)`. The bridge accepts only `"inbox"` as an explicit `open` destination.
- **A link to the plugin's settings** (a gear) is always there. It opens the plugin's card in Settings; the screen cannot change where it leads.
- **Set-up.** `reelix.setup(entry?, part?)` asks Reelix to open the plugin's set-up: the form with its settings and secrets, which a screen can never draw itself (§1.7). `entry` names one entry of it and `part` one part of that entry's form; both are the plugin's own words, at most 80 letters, digits, `.`, `-`, `_` and `~`. For a plugin whose set-up Reelix draws on the page (Tracker accounts, §2.7) the form opens over the page; for every other plugin Reelix opens the plugin's card in Settings, as the gear does. The screen learns nothing from it: no answer comes back, and what was saved reaches it as `onChanged` like any other change.

Titles and labels are plain text. Reelix shows them as text, never as HTML.

### 1.4 The page kit

A style sheet and a few functions that Reelix puts into the frame before the screen's own code, when the manifest asks for `kit`. They are Reelix's files, the same for every plugin, and do not count towards the screen's 1 MB.

It is a kit of classes on ordinary HTML, not a description of the page that Reelix renders: plugins.md §17 keeps "UI described as a tree of framework components" out on purpose, and this stays out with it. A screen is still free to write any HTML it likes.

| Class | What it is |
| --- | --- |
| `rx-page`, `rx-section`, `rx-grid` | The page's width and padding, a titled part, and a grid of cards that goes from one column on a phone to as many as fit |
| `rx-card`, `rx-card-head`, `rx-card-foot` | The theme's card surface (`surface-card`) |
| `rx-stat`, `rx-stat-label`, `rx-stat-change` | A figure with its label and its change (up, down, none) |
| `rx-badge` with `ok`, `warn`, `bad`, `quiet` | A state in a word, in the theme's success, warning and destructive colours |
| `rx-button` with `primary`, `quiet`, `danger`; `rx-field` | Buttons and text fields at the app's sizes, 16px on a phone |
| `rx-table` | A table that scrolls sideways when it is too wide |
| `rx-list`, `rx-row` | Rows with a title, a line under it and something on the right |
| `rx-empty`, `rx-error`, `rx-spinner` | "Nothing here", "this failed" with a Retry, and waiting |
| `rx-spark` | A small line of up to 60 numbers, drawn by `reelix.spark(el, numbers)` |
| `display` | The theme's title face, as in the app |

Functions, all under `window.reelix`:

- `reelix.t(key, values?)`: a string from the plugin's own locale files, under `screen.*`, in the owner's language. This replaces strings written into the screen's script. `finished-cleanup` moves its strings there in the same change.
- `reelix.format.bytes(n)`, `.number(n)`, `.ratio(n)`, `.ago(iso)`, `.date(iso)`: the owner's language and the app's own wording ("3 h ago").
- `reelix.spark(el, numbers)`.

The kit follows the theme and the scheme by itself. A screen written with it needs no colours of its own.

**Fonts and Chinese text.** The frame lets no request out, so the app's webfonts (Inter, the title faces, Noto Sans and Serif SC; [ui-themes.md](ui-themes.md)) do not load in it, and embedding the Chinese ones would take megabytes. A screen therefore draws text with the device's fonts, and Reelix makes the device choose as the app would: the frame's `<html lang>` is the app's own tag (`zh-CN` for Chinese, set in the document and again on every language change, while `reelix.lang` stays `zh`), and in the font variables the frame receives (`--ui-font`, `--display-font`), wherever the theme names the app's Chinese webfont, installed Simplified Chinese fonts are added after the device's Latin fonts and before the last generic family: the same face if it is installed (Noto Sans SC, Noto Sans CJK SC, Source Han Sans SC), then PingFang SC (macOS, iOS) and Microsoft YaHei (Windows); for the serif faces Noto Serif SC, Noto Serif CJK SC, Source Han Serif SC, Songti SC and SimSun (`packages/web/src/lib/screen-fonts.ts`). A stack that does not name the Chinese webfont (the monospace one, or a theme of its own) is passed as it is. Latin and Cyrillic text in a screen is in the system's font, not Inter.

The kit's version is a whole number; a change that would alter how an existing screen looks or behaves is a new number, and Reelix keeps serving the number a screen asked for until no installed plugin asks for it.

### 1.5 The navigation

- **Where.** A plugin's screen stays under Plugins in the sidebar and under More on a phone. It does not enter the main list, and the owner cannot pin it there (decision 2).
- **Native screens.** Tracker accounts appears in the main list. A plugin that ships with Reelix (a built-in, in the repository's `plugins/` folder) may declare `"place": "main"` in its `screen`: its screen is then listed in the main list with Reelix's own screens, after Downloads, and has no "Plugins" crumb (decision 9). An installed plugin that declares it is refused at install; the place is Reelix's to give, not a plugin's to take. While the plugin is off, the entry is gone. On a phone the bottom bar keeps its four items and the screen is in More, first, above the Plugins heading.
- **The icon** from the manifest.
- **A count.** `ctx.screen.badge(n)` in the plugin sets a number beside the screen's name: things that need the owner. 0 removes it. It is shown like the Inbox's count and is included in the More button's dot on a phone. It is not a notification: nothing is sent anywhere.

### 1.6 Fresh figures

- `ctx.screen.changed()` in the plugin tells an open screen that its data changed. The screen gets `reelix.onChanged(fn)` and reads again. A live connection reconnect also tells each open screen to read again. Reelix sends this over the live connection the web app already has; it carries no data, so nothing new can leak through it.
- `onChanged` is also called when the owner comes back to the tab or the app after more than a minute away.
- Calls are gathered: at most one a second reaches a screen.

### 1.7 What does not change

- The frame is sandboxed to scripts only. No origin, no cookies, no call to `/api`, no forms, no pop-ups, no request to anywhere.
- `reelix.run` runs only the plugin's own operations, as `plugin:<id>`. A destructive one still goes through a proposal.
- A plugin's route never answers with a page.
- The approval screen says that the plugin has a screen, as now. The icon, the kit and the count are shown there too; none of them gives the plugin more reach.
- Everything a screen passes to Reelix (path, crumb titles, button labels) is checked for kind and length and shown as text.

### 1.8 Kept out

- A plugin's tab or panel inside one of Reelix's own screens (a title's page, Downloads). It needs its own design: those pages have their own layout rules.
- Pages described as data that Reelix renders.
- Scripts, fonts or pictures from the internet.
- More than one screen per plugin: pages under one screen cover it.

## 2. The first page: Tracker accounts

The plugin `sites` gets a screen. Today its figures are a list under the settings form in Settings → Services, which is a place to set things up, not a place to look at every day.

### 2.1 In the navigation

"Tracker accounts" is a native screen (`"place": "main"`): in the main list after Downloads, with a shield icon and a count: the sites that need the owner (signing in failed, a low ratio, a new H&R, a warning, the inactivity limit near). Unread site messages and a failed check-in do not count; they are not urgent in sites.md either.

### 2.2 The overview: one small card per site

One line above the cards: "6 sites · 1 needs you · next visit in about 3 h". The header has **Visit all now**, and **Open the question** while any site's Inbox question is open; it opens the Inbox.

The page has two parts (decision 1; mock-ups C and A in §3):

- **Needs you (N)**, on top: one wide card per site that needs the owner or carries a warning. It has the host, the state, the problem written out as a sentence, the figures that matter for it (ratio, H&R, days before the inactivity limit or the last visit) and its buttons: **Visit now** and a link to the site’s page. A site whose Inbox question is open says so on its card. The site’s detail header declares **Open the question** when its Inbox question is open. With no such site the part is one quiet line, "Everything is looked after".
- **Looked after (N)**, under it: the other sites as small tiles, as in the table below.

A tile is small enough that six fit on a laptop screen without scrolling and two fit on a phone's:

| On the card | From | When absent |
| --- | --- | --- |
| The site's host and its engine | settings | |
| **State**, as a badge: OK, Needs you, Warning, Visiting…, Not visited yet, Off | the problem, the running job, the switches | |
| **Ratio**, the large figure, with its change over 30 days | figures | "—" |
| Upload and download | figures | "—" |
| Bonus points, torrents seeding, H&R | figures | left out |
| Checked in today (a tick), or "check-in off" | last check-in, the switch | |
| Last visit ("3 h ago") | last visit | "never" |
| Days left before the inactivity limit, when under 30 | the site's field | left out |
| Unread site messages, as a small count | figures | left out |
| The problem, in one line, when there is one | the problem | left out |

- **Order** in each part: sites that need the owner first, then warnings, then by name.
- **Colour:** the ratio turns to the warning colour under 1.0 and to the destructive colour under 0.5, the level that sites.md warns at. H&R above 0 is in the destructive colour. Nothing is told by colour alone: the badge says it in a word.
- **A click** on a card opens the site's page. **Visit now** is on each card.
- **No site set up:** the kit's empty state, with the button **Add a site** (§2.7). The header then has **Add site** as its main button and no **Visit all now**.
- **A refused visit** (Visit now, Visit all now) is a card on top, "The visit could not start" with the reason, until the owner dismisses it or starts another visit. It is kept apart from reading the status, so the refresh that follows does not hide it and the buttons come back.
- Passwords, 2FA secrets and anything of the account besides these figures are never sent to the screen.

### 2.3 A site's page

`/plugins/sites/<site-id>` uses the route-safe `id` from `sites.status`. The breadcrumb shows the host, including an explicit port. The header has **Visit now** and declares **Open the question** while an Inbox question is open.

- The same figures, larger, each with its line over the 30 days kept (ratio, upload, download, bonus, seeding).
- User class; last visit, last sign-in, last check-in; the three switches ("visit", "check in", "search") as they are set, with **Edit** beside the heading (§2.7; they are also changed in chat), and whether the last search worked.
- What is wrong, in full, and what to do about it: "Signing in failed: the site asked for a 2FA code and nobody answered. Open the question in the Inbox."
- The last 30 days as a table: date, visited, checked in, ratio.

### 2.4 What the plugin needs for it

- `sites.status` already gives every figure on the card. It gains the 30 days of each site (`history`), which the plugin keeps but does not return today.
- `sites.visit` is unchanged. A new `sites.visit_all` queues every site that has "visit" switched on.
- `ctx.screen.badge` after each visit; `ctx.screen.changed()` when a visit starts and when it ends, so "Visiting…" turns into fresh figures by itself.
- The list of figures under the settings form goes: the page replaces it, and the card keeps the form and a link to the page.
- The plugin's four locale files gain the screen's strings.

### 2.5 Changing the sites from chat

Asked by the owner on 2026-12-06: "make sure that the sites maintaining could be updated and edited by chat". Today the assistant can only read the figures (`sites_status`) and visit (`sites_visit`); the list of sites is the owner's form in Settings, because everything under `plugins` decides where Reelix connects (plugins.md §11.2). This adds a narrow way in, through the plugin's own operations, so the rule for every other plugin's settings stays as it is.

| Operation | Effect | What it does |
| --- | --- | --- |
| `sites.add` | admin, `agentMay` | Adds a site by its HTTP or HTTPS origin, with optional engine, visit, check-in and inactivity days. Search starts off. It has no login yet. |
| `sites.change` | admin, `agentMay` | Changes a site's engine, its switches ("visit", "check in", "search") or its inactivity days. **Never its address.** |
| `sites.remove` | destructive | Removes the site and its login, then cleans up its figures and browser profile. The plugin retries failed cleanup when it starts. The assistant asks the owner first. |

- **Logins never enter the conversation.** After `sites.add`, the assistant asks for the username, the password and, if the owner wants, the 2FA secret with `ask kind=secret` under the site's own names (the origin-bound keys returned by `sites.add` for username, password and TOTP). The owner types them into the secret field; the model never sees them. A site with no login is listed as "Needs you: no login yet".
- **The address cannot be changed from chat**, because the stored password goes wherever the address points. To move a site, the assistant removes it and adds the new address, and the owner enters the login again. An origin change in Settings clears the saved login. Enter the login for the new origin in the secret fields. A generic config write clears credentials at any index whose origin changes. Settings remaps keep credentials only for the same origin.
- **Where they run.** The three operations are reached through the generic `reelix` tool, not as typed tools, so the plugin's typed tools stay `status` and `visit`. The frame of the Tracker accounts page cannot run them (the registry refuses a plugin every `admin` operation). Since 2026-12-15 Reelix's own form on that page does the same work as the owner (§2.7), so a site can be added, changed and removed in chat and on the page, and no longer in Settings.
- **What Reelix gains for it.** A plugin cannot change its own settings today. It gets `ctx.settings.update(fn)`: the plugin is handed a copy of its settings, returns the new ones, and Reelix checks them against the schema, keeps each list entry's secrets by the entry's former index (the web form submits `origins` with the settings revision it loaded), saves settings and remapped secrets through a private recovery file, records the change in the ledger under the actor who ran the operation, and gives in-flight operations up to 10 seconds to settle before aborting and disposing of the old activation. The active replacement notifies open screens. Only the plugin's own settings; never another plugin's, never a secret.
- **Recovery.** Reelix journals a combined settings and credential write in a file readable only by Reelix’s user. At startup it finishes any pending write before loading either file. Credentials retain their numbered names in `secrets.yaml`.
- **Every change is in Activity** as the operation that made it, with who asked (the owner in chat, in Telegram, or at the terminal).
- **Skill.** The plugin's tools description and the `setup-and-doctor` skill say how: add, then ask for the login with the secret field, then "Visit now" to check it works.

### 2.6 Improving accounts

Downloading to raise the ratio, choosing free torrents and managing seeding time against H&R are designed in [tracker-strategy.md](tracker-strategy.md). On this page: the overview's line "Improving N accounts · M torrents · used of budget" with **Stop**, and a site's section "Improving this account" (the goal, the rule card with its quotes and the switch as they stand, Plan now, the open plan as a button to the Inbox, the torrents held). A site the tripwire stopped is among "Needs you". Setting the goal, reading and confirming the rule card, the site's switch, the limits, Stop with "also pause seeding", Resume and removal by hand are in Settings → Services → Improving accounts: a page runs its plugin's operations as the plugin, and the registry refuses a plugin every `admin` operation, so the owner's controls are in the web app itself, which runs them as the owner.

### 2.7 Adding, editing and removing sites on the page

Asked by the owner on 2026-12-15: "Tracker account add sites shall be moved from settings to the tracker account page", and, of chat, "I need it could be added by chat" (that stays as §2.5 has it). The interface was designed by Gemini 4 Neon at the owner's wish, instead of Stitch, and agreed the same day; the decisions are rows 10 to 14 at the end.

**Who draws it.** The page is a frame that a password must never enter (§1.7). So the form, the confirmations and the banner below are Reelix's own, drawn around the frame by the web app and run as the owner. The screen only asks for them, with `reelix.setup` (§1.3). Nothing typed into the form reaches the frame or the model.

**Ways in.**

| To | Where | Control |
| --- | --- | --- |
| Add a site | The overview's header | **Add site**; the main button while there is no site, beside **Visit all now** after that |
| Add a site | The empty state, in the frame | **Add a site** |
| Edit a site | Its page's header, and the heading "Account" on its page | **Edit** |
| Fix a login | A site's card and its "What is wrong" card, when signing in was refused or it has no login yet | **Edit login**, which opens the form at the login |
| Remove a site | The **⋯** menu in its page's header, and the end of the Edit form | **Remove site…** |

**The form** is a side sheet: it slides in from the right on a laptop, so the site's card stays in view beside it, and fills the screen on a phone. One form, one Save, with Discard, at the foot of the sheet (docs/settings.md, "Forms and saving").

| Field | Notes |
| --- | --- |
| Site address | Needed. `https://hdsky.me`: the site's own address with no path, no query and no login in it; a lone `/` at the end is dropped, and an address typed without `https://` gets it. Refused with a sentence under the field when it is not an address, when it carries more than the address, or when a site with this address exists already (with **Open** to that site's page). |
| Username, password | Under "Login". Not needed to save: a site without them is listed as "Needs you: no login yet". The username shows while it is typed. Once saved, neither is shown again: "Saved", with Replace and Remove. |
| Visit daily, Check in daily, Search this site | Under "What Reelix may do", all off for a new site, below the line that the site's rules are the owner's to follow. |
| 2FA secret, site software, "deletes inactive accounts after (days)" | Under **More options**, closed for a new site; open in Edit when any of them is set, or when one of them was refused. The site software says what Reelix found ("Found: NexusPHP") once a visit has found it. |

- **Save** sends the site, its login and where each entry was before in one `plugin.configure`, with the revision the form was opened at; the plugin starts again once. When the settings changed meanwhile, the sheet says so and offers **Reload**.
- **In Edit, an address that names another site** shows the login as unset at once, says that the saved login goes on Save, and drops whatever was typed for the old address. Changing it back before Save restores "Saved". The server drops the saved login on such a change whatever the page does (§2.5).
- **Leaving with unsaved changes** (the cross, Escape, a click beside the sheet) asks "Discard unsaved changes?" first. The form's own Discard does not ask twice.

**After a new site is saved** the sheet closes, the site's page opens, and a banner of Reelix's own stands above the frame on that site's page until the owner dismisses it. It is still there after a trip to the Inbox, and is forgotten when the app is loaded again:

| The site | The banner says | Buttons |
| --- | --- | --- |
| Has no login yet | It was added; it needs its username and password before a visit | **Edit login**, Later |
| Has a login, not visited | It was added; visit once now to check the login and read the figures | **Visit now**, Later |
| Is being visited | Signing in, which can take a minute; a captcha or 2FA question would come to the Inbox | |
| Asked a question | The site asks for a captcha or a 2FA code; answer in the Inbox within 30 minutes | **Open the question** |
| Refused the visit | Could not sign in, with the plugin's sentence for why | **Edit login**, Try again |
| Was visited | Signed in, the figures are below; and, while all three switches are off, that nothing is done daily yet | **Edit** (only then), Dismiss |

Reelix never visits a new site by itself: the first visit is the owner's press (decision 11), and it is the same `sites.visit` as every **Visit now**.

**Removing** asks first, in a dialog that names what goes: the saved login and 2FA secret, the figures and the 30 days kept, and the site's browser profile with its cookies; and that the account on the site itself is untouched. It runs `sites.remove` as the owner, then opens the overview. A row that repeats another row's address (left by a hand edit of `config.yaml`) is taken out by saving the list without it instead: `sites.remove` cannot tell the two apart, and the dialog then says that only this entry and its login go, while the other keeps the figures and the profile. `sites.status` gives each site's place in the list (`n`) for this and for Edit.

**What is left in Settings.** The setting `sites` is marked `SETTINGS.onPage` (`x-reelix-on-page`, docs/plugins.md §12.2): every generated form, in Settings → Services and in Settings → Plugins, shows in its place one line with a button to the plugin's page, and "needs setup" leads there too. The card Tracker accounts in Services keeps its state, that line, **Test connection** and how the plugin runs; it has no field and no Save. **Improving accounts** stays in Settings (§2.6), and so does the plugin's switch.

**Built 2026-12-15, with these differences from the design.** The password field has no show-and-hide eye (Reelix's secret field has none; the username shows while typed). The Settings card does not count the sites. "Needed" marks a missing username or password in Edit only, since a new site may be saved without them. Removal is refused by the plugin while any tracker visit is running, and the dialog then shows the plugin's sentence.

**Verified.** `npm run typecheck`, the web check with the locale check (12 namespaces), and `npm test`. Tests: the address rules, what Save sends, the repeated row and the banner's phases (`packages/web/test/tracker-site.test.ts`); `reelix.setup` in the bridge (`packages/server/test/plugin-screen.test.ts`); the screen's own buttons and its two header buttons (`plugins/sites/test/screen.test.ts`). In a browser, on a demo with two fake NexusPHP sites: a site added from the empty state and from the header; a word, a path and a repeated address refused; a wrong password ending in "Could not sign in" with Edit login, then the right one and the figures; a captcha question, to the Inbox and back with the banner still there; the switches and More options edited; the saved login shown as unset while the address named another site, and as saved again after; leaving with unsaved changes; a site removed from its Edit form; a hand-made repeated row removed; the Settings card and the plugin's panel with the button and no field; 360 px wide in English and Russian with nothing cut off.

**Mock-ups** (made-up sites and figures): [the overview](mocks/tracker-sites/marquee-laptop-overview.png), [the form](mocks/tracker-sites/marquee-laptop-add-empty.png), [an address refused](mocks/tracker-sites/marquee-laptop-add-error.png), [just saved](mocks/tracker-sites/paper-laptop-first-visit.png), [a site's page](mocks/tracker-sites/paper-laptop-site-page.png), [removing](mocks/tracker-sites/marquee-laptop-remove-confirm.png), and on a phone [adding](mocks/tracker-sites/marquee-phone-add-empty.png) and [editing](mocks/tracker-sites/paper-phone-edit-saved.png). Not copied from them: the large owner picture in the sidebar, the oversized arrow in the breadcrumb, a show-and-hide eye in the password field (Reelix's secret field has none), and the count of sites on the Settings card.

## 3. Mock-ups

Three layouts of the overview, each in Marquee and in Paper at laptop width, made in Stitch on 2026-12-06 (project Reelix, six screens named "Tracker accounts") from made-up sites and figures. **Chosen: C on top of A** — C's "Needs you" part, then A's tiles for the sites that are looked after. B is not built. The page is built with the kit; Stitch's HTML is not used.

| | Name | The idea | Good when |
| --- | --- | --- | --- |
| A | **Tiles** | A grid of equal cards. The ratio is the large figure; upload, download, bonus and H&R are small figures under it; the state badge is in the corner; a thin 30-day line of the ratio runs along the bottom. | Few sites (up to about 8); the owner wants to see the numbers |
| B | **Ledger** | One slim row per site, like a table: a state dot, the host, ratio, upload, download, bonus, H&R, check-in tick, last visit, Visit now. On a phone each row folds into two lines. | Many sites; comparing them |
| C | **Attention first** | Two parts. On top, "Needs you": a wide card per site with a problem, the problem in words and its button (Open the question, Visit now). Under it, "All good": very small cards with only the host, the ratio and a tick. With no problems the top part is one quiet line, "Everything is looked after". | The owner opens the page to learn "is anything wrong?", not to read figures |

| | Marquee | Paper |
| --- | --- | --- |
| A | [a-tiles-marquee.png](mocks/plugin-pages/a-tiles-marquee.png) | [a-tiles-paper.png](mocks/plugin-pages/a-tiles-paper.png) |
| B | [b-ledger-marquee.png](mocks/plugin-pages/b-ledger-marquee.png) | [b-ledger-paper.png](mocks/plugin-pages/b-ledger-paper.png) |
| C | [c-attention-first-marquee.png](mocks/plugin-pages/c-attention-first-marquee.png) | [c-attention-first-paper.png](mocks/plugin-pages/c-attention-first-paper.png) |

What the pictures get wrong, so it is not copied: the sidebar's wordmark, "Media Copilot" and the version line are Stitch's own; Stitch's Paper is pinker than the real theme; B's Marquee picture is cut on the left by its phone preview; the breadcrumb is drawn as the page's title in A and C, where §1.3 has a small breadcrumb above a title.

The built overview combines C’s attention section with A’s tiles. Each site has its own detail page (§2.3).

## 4. Original delivery plan

1. The framework (§1) in Reelix, the guide and the reference, with `finished-cleanup` moved to the kit as its test and reference.
2. `sites`: the screen, `history`, `visit_all`, the count; the list under the settings form removed.
3. README, the website's feature table (four languages) and a screenshot of the new page.

The verification plan calls for bridge, kit, badge, and refresh checks. It also calls for checking the Tracker accounts layout in both themes and at phone width. The implementation status lists the checks covered in this review.

## Decisions (2026-12-06)

The owner took the recommendation for each.

| # | Question | Answer |
| --- | --- | --- |
| 1 | Which layout of the overview: Tiles, Ledger or Attention first | **C on top of A**: the sites that need the owner first, as wide cards with the problem and its button; then tiles for the rest |
| 2 | May the owner pin a plugin's screen into the main navigation | **No.** The count under Plugins draws the eye; a pin is easy to add later and hard to take away |
| 3 | A kit of classes, or ready elements (`<rx-card>`) as well | **Classes only.** Less to keep compatible; any HTML works with it |
| 4 | Remove the figures from the settings card once the page exists | **Yes**: one place for figures, one for set-up |
| 5 | Does a count in the navigation need the owner's approval at install | **No**: it is a number, shown only in the app, and is listed on the approval screen |
| 6 | "Visit all now" | **Yes**, limited to sites with "visit" switched on, one after another as the daily round does |
| 7 | A plugin's tab inside Reelix's own screens | **Later**, in its own document |
| 8 | Can the sites be changed from chat (asked by the owner, 2026-12-06) | **Yes**, through `sites.add`, `sites.change` and `sites.remove` (§2.5); logins only through the secret field; the address never from chat |
| 9 | May a plugin's screen sit in the main list (asked by the owner, 2026-12-06: "a native plugin, so the bar shows in the formal breadcrumb, not under Plugins") | **Yes for built-in plugins only**, by `"place": "main"`; first user Tracker accounts. Installed plugins still cannot; the owner still cannot pin |
| 10 | Where a tracker site is added, edited and removed (asked by the owner, 2026-12-15) | **On the Tracker accounts page**, in Reelix's own form around the frame, and in chat; not in Settings (§2.7) |
| 11 | The form's container: a side sheet, a centred dialog or a page of its own | **A side sheet**, full-screen on a phone |
| 12 | After a new site is saved: visit at once, or wait | **Wait**: a banner offers Visit now; nothing opens the tracker until the owner presses it |
| 13 | What stays in Settings → Services | **A small card**: state, the way to the page, Test connection; no site, no login, no Save |
| 14 | May a site be saved on the page without its login | **Yes** (the owner's choice, against the designer's advice to require both): it shows as "Needs you: no login yet" |
