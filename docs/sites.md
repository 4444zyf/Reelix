# Tracker accounts

The plugin `sites` ("Tracker accounts") keeps the owner's private-tracker (PT) and BT site accounts alive. It visits each site, checks in, reads the account's figures and warns before something goes wrong. It was agreed in the owner's interview of 2026-11-27; the answers are recorded under "Decisions" at the end.

## What it does

Private trackers delete or punish accounts that are not looked after:

- **Activity**: an account that has not signed in for some weeks is disabled or deleted.
- **Check-in** (签到): a daily visit to a page earns bonus points.
- **Ratio and seeding time**: too little upload, or a Hit-and-Run (H&R), brings warnings and then a ban.
- **Warnings and site messages** that nobody reads.

Version 1 looks after the first, the second and the fourth: it visits, checks in, and watches the figures. **Downloading to raise the ratio is not part of this document**; it gets its own design. This one only records what that will need: each site's H&R count and the ratio it shows.

Searching these sites stays with Jackett (`reelix:indexer@1`). This plugin does not search.

## Sites

There is no built-in list of sites. The owner adds a site by its address. Reelix recognises its engine, and the owner can correct it:

| Engine | Sites | How Reelix reads it |
| --- | --- | --- |
| `nexusphp` | Most Chinese PT sites (HDSky, CHDBits, OurBits, …) | `login.php`, the user bar on `index.php`, check-in at `attendance.php` or a front-page check-in link (BTSchool's "每日签到") |
| `mteam` | M-Team | The `/login` page and the profile page; M-Team has no check-in |

Other engines (Unit3D, Gazelle) are not built; a site of another engine can still be added, and then only the assistant (below) can sign in, and no figures are read.

Every feature is switched on per site, and all are off when a site is added: **visit** (keep the account active) and **check in**. A site's rules may forbid automated visits or check-in. Reelix cannot know every site's rules; following them stays the owner's responsibility, and Settings says so next to the switches.

## Signing in

- **The owner's account.** Each site keeps a username and a password, and optionally the site's 2FA secret (the TOTP seed behind its QR code). They are secrets declared per site (`plugins.sites.sites.<n>.username`, `.password`, `.totp` in `secrets.yaml`): never shown to the model, never logged, saved together with the site's address.
- **A real browser.** Reelix signs in through the browser plugin's Chromium, in a **profile of its own for each site**, so the session stays between visits and the assistant's everyday browsing never sees these cookies.
- **Fixed steps first.** Each engine has its own steps: open the login page, fill the username and the password, answer a captcha or 2FA if asked, submit, check that the account is signed in.
- **The assistant takes over** when an engine's steps fail, or for a site of another engine. It gets one background turn with that site's profile, is told to stop after 25 browser steps, and has leave to type only that site's username and password, and only into pages on that site's own address. It may sign in and check in. It never downloads, never changes account settings, never sends messages on the site. Each takeover leaves a notice in the Inbox ("HDSky's login steps failed; the assistant signed in instead"), so that the steps get fixed.
- **When a site asks for 2FA or a captcha.**
  - With a TOTP seed, Reelix types the code itself.
  - Without one, Reelix asks the owner: an urgent Inbox question (so it reaches Telegram and the phone), with the captcha picture when there is one. The owner answers in the web Inbox or by replying in Telegram.
  - Reelix waits 30 minutes. With no answer it gives up for today, and tries again at the next day's visit.

## Visits

- **Once a day, at a random time.** Each site gets its next visit 20 to 28 hours after the last one, so visits never come in bursts and never at the same minute. A job runs every 15 minutes and visits the sites that are due, one after another.
- **Signing in only when needed.** A visit opens the site with its saved session. Reelix signs in only when the session has expired, so a 2FA question comes every few weeks at most, not daily.
- **A visit** checks the session (signs in if needed), checks in when that is switched on, reads the figures, and saves them.
- **"Visit now"** (Settings, or the assistant's `sites_visit`) does the same at once, whatever the switches say: it signs in, checks in when that is switched on, and reads the figures.

## What it records

Once a day, per site, whatever the site shows:

- upload, download and ratio;
- bonus points;
- the number of torrents seeding;
- the H&R count;
- the user class;
- unread site messages, and whether the account is warned;
- the last visit, the last sign-in and the last check-in.

Figures are kept for 30 days, so Settings can show the change. Each figure is optional: not every engine shows all of them.

**The inactivity limit** is a per-site field, "deletes inactive accounts after N days", filled in by the owner from the site's rules. Without it, the daily visit is still made; with it, Reelix also warns before the limit (below).

## Warnings

| Finding | Where it goes |
| --- | --- |
| The session expired and signing in failed (wrong password, steps broken, no 2FA answer) | Doctor, the card, and an urgent Inbox notice |
| A check-in failed | The card; tried again at the next visit |
| The ratio is below 0.5 (the usual NexusPHP warning level), or a new H&R, or the account is warned | Doctor, the card, and an urgent notice |
| Unread site messages | The card, and an Inbox notice (not urgent) |
| No successful visit for longer than the inactivity limit less 7 days | An urgent notice, repeated each day until a visit succeeds |
| A visit and check-in that worked | Nothing: they stay silent |

"Urgent" sends the notice to Telegram and the phone (docs/plugins.md §7.3). The rest stay in the Inbox.

## The owner's side

- **Settings → Services → Tracker accounts.** The sites in one form, each entry with its address, engine, username, password, 2FA secret, the two switches and the inactivity days, and one Save for the card (docs/settings.md, "Forms and saving"). Under the form, each site: its latest figures with the change over 30 days, its last visit and sign-in, what is wrong if anything, and **Visit now**.
- **Attention.** A site that needs the owner shows in Settings → Status through its Doctor line, and in the Inbox. (The agreed design said "a card on Home"; Reelix has no Home screen, and Status is where Settings collects what needs the owner.)
- **The assistant.** Two typed tools: `sites_status` ("how is my ratio on HDSky?", "is anything at risk?") and `sites_visit` (visit and check in now).

## What Reelix gains for it

The plugin needs three things Reelix did not have. They are general, and documented in docs/plugins.md:

1. **A browser for plugins** (`ctx.browser`, the seam `reelix:browser@1`, §7.12). A plugin opens a page in one of its own profiles, goes to an address, reads the page, clicks, fills a field (also from one of its own secrets, refused unless the page is on the address the plugin names), presses keys, waits and takes screenshots.
2. **Questions from plugins** (`ctx.inbox.add` with `ask`, §6). A plugin can ask the owner for a typed answer or a choice, attach a picture and mark it urgent, and wait on the answer by its id. Only the owner can answer it.
3. **The assistant's full control of the browser, and secrets it cannot read** (§10.4, §10.5).
   - Besides reading a page as structured text with numbered elements, it can work from screenshots: click, double-click, drag, scroll and type by position, press keys, manage tabs, upload a file.
   - A background turn a plugin starts can be given a browser profile and secrets: the assistant names one in `browser_type` and Reelix types it, only into pages on the address it is tied to; the model never sees it.
   - The browser plugin can also use **a browser the owner already runs**, by its remote-debugging address (CDP). Settings then warns that the browser's own logins are used, and that sites' profiles cannot be kept apart in it.

## Tests

- Automated tests run against small fake sites: a NexusPHP site and an M-Team site with login, a captcha, 2FA, check-in, the user bar and an expired session; and against Reelix's own pieces (plugin questions, the browser seam, typing a secret, the origin lock).
- A live check runs on a test site the owner gives, the same way as the Telegram check (docs/settings.md): the owner enters the login in the page, results are read locally, and nothing about the account is printed or committed.
- Both browsers are tried: the bundled Chromium, and an external Chromium reached over CDP.

## Decisions (2026-11-27)

The owner's interview, 26 questions; the owner took the recommendation for all but three.

| # | Question | Answer |
| --- | --- | --- |
| 1 | What "maintain" covers | Activity, check-in, ratio, monitoring; version 1 without the downloading for ratio |
| 2 | Sites first | NexusPHP and M-Team |
| 3 | How Reelix signs in | **The owner's choice:** the agent signs in with the owner's account in a browser; a 2FA question is sent through the Inbox |
| 4 | Site rules | Per-site switches, all off; human pace; the owner's responsibility |
| 5 | The assistant | Status and check-in are tools |
| 6 | Alerts | All findings; urgent when the owner must act; successes silent |
| 7 | Passwords | Stored per site as secrets, never shown to the model |
| 8 | Who drives the browser | Fixed steps per engine, the assistant as fallback |
| 9 | How often it signs in | Only when the session expired; one visit a day |
| 10 | No answer to a question | Wait 30 minutes, retry tomorrow, urgent near the inactivity limit |
| 11 | Searching | Stays with Jackett |
| 12 | Site list | None built in; added by address, engine detected |
| 13 | Plugin questions | Yes: typed answer, picture, urgency, an id to wait on |
| 14 | Browser profiles | One per site, the plugin's alone |
| 15 | Browser for plugins | **The owner:** yes, with everything the browser can do |
| 16 | Typing a secret | By name, tied to the site's address |
| 17 | Assistant takeover | Login and check-in only, with a step limit and an Inbox note |
| 18 | Figures | All, daily, 30 days kept |
| 19 | Inactivity limit | A per-site field |
| 20 | Settings | One form per site with its figures and Visit now |
| 21 | 2FA secret | Optional per site |
| 22 | Downloading for ratio | A later document |
| 23 | Names | `sites`, "Tracker accounts", this document |
| 24 | Browser control | **The owner:** "everything you can do to manipulate the browser" (Playwright, ego lite, agent-browser): one engine, Playwright, with structured and screenshot control; agent-browser would be a second engine doing the same; ego lite runs only on macOS |
| 25 | Live test | On a site the owner gives |
| 26 | Which browsers | The bundled Chromium and an external one over CDP; "just try on each machine" |

## Implementation status (2026-11-27)

Built as agreed, with these differences:

- **One Save for the card, not one per site.** The sites are a list in the plugin's settings form, like Jackett's servers, and the form saves the list in one go with each site's login (docs/settings.md, "Forms and saving": one Save per card). Each site's figures and Visit now are listed under the form.
- **The assistant's 25 steps are an instruction**, not a count Reelix enforces.
- **A question nobody answered stays open** in the Inbox after the 30 minutes; the next question for the same site replaces it.
- **Attention** shows in Settings → Status through Doctor and in the Inbox (no Home screen exists).

Verified:
- `npm run typecheck`, the web typecheck and build, the locale check, the plugin reference, and `npm test`.
- `plugins/sites/test/sites.test.ts` against fake NexusPHP and M-Team sites: detection, a check-in that is a front-page link, one sign-in kept across visits and repeated when the session expired, check-in, figures; a captcha and a 2FA code asked of the owner (urgent, with the picture; the assistant may not answer); the TOTP secret answering by itself; a wrong password (an urgent notice, Doctor failed, no assistant turn); steps that do not fit, with the assistant signing in in the site's profile and a secret refused on another site; the round, the inactivity warning, Visit now.
- `plugins/browser`: the conformance suite of `reelix:browser@1` (profiles kept apart, the origin lock, screenshots), and an external Chromium over CDP (pages in the owner's browser, closed when the plugin stops, the browser left running). A full visit also ran through an external Chromium over CDP.
- A demo server in headless Chromium: the card in Settings → Services, a site added with its login and saved, Visit now, the captcha question answered in the Inbox, the account's figures and check-in shown on the card.

- **The live check (decision 25), 2026-11-28, on BTSchool (NexusPHP), the site the owner gave.** In a local Reelix the site was added in Settings with the owner's login and Visit now pressed. The captcha reached the Inbox as an urgent question with its picture and was answered there; Reelix signed in, and the card's figures matched the site's user bar (upload, download, ratio 2.529, bonus, H&R 0, one new message, which became a notice). The check found two faults, both fixed with tests: BTSchool has no `attendance.php`, its check-in is the front-page link "每日签到" (`index.php?action=addbonus`), which the steps now follow; and its "当前活动: 15 1" (seeding, then downloading) was not read. A second visit used the saved session (no captcha), checked in (the bonus rose by the day's reward) and read 15 seeding. The login was kept only for the check and deleted with the demo's data; the owner was asked to change the password, which had been pasted into the conversation.
