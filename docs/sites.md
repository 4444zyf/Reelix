# Tracker accounts

Open **Tracker accounts** in the main navigation for visit status, figures, and the retained daily history for each site. The navigation badge counts sites that need your attention. **Visit all now** runs `sites.visit_all`, which queues the sites with **Visit** switched on. The jobs visit them one at a time. `sites.status` returns each site’s route-safe `id`, `history` for the last 30 UTC days, and `question` for an open tracker sign-in question.

The plugin `sites` ("Tracker accounts") keeps the owner's private-tracker (PT) and BT site accounts alive. It visits each site, checks in, reads the account's figures and warns before something goes wrong. It was agreed in the owner's interview of 2026-11-27; the answers are recorded under "Decisions" at the end.

## What it does

Private trackers delete or punish accounts that are not looked after:

- **Activity**: an account that has not signed in for some weeks is disabled or deleted.
- **Check-in** (签到): a daily visit to a page earns bonus points.
- **Ratio and seeding time**: too little upload, or a Hit-and-Run (H&R), brings warnings and then a ban.
- **Warnings and site messages** that nobody reads.

Version 1 looks after the first, the second and the fourth: it visits, checks in, and watches the figures. **Downloading to raise the ratio is not part of this document**; it gets its own design. This one only records what that will need: each site's H&R count and the ratio it shows.

Since 2026-12-06 the plugin can also **search these sites and download from them** with the owner's own account, next to Jackett ("Searching and downloading", below).

## Sites

There is no built-in list of sites. Add a site by its address on the Tracker accounts page (**Add site**, [plugin-pages.md §2.7](plugin-pages.md#27-adding-editing-and-removing-sites-on-the-page)) or in chat. In chat, the assistant uses `sites.add`, asks for your login in the secret field using keys tied to the site’s origin, and runs **Visit now** to check it. It uses `sites.change` for the switches or engine and asks for your approval before `sites.remove`. See [Changing the sites from chat](plugin-pages.md#25-changing-the-sites-from-chat). Reelix can recognise these engines:

| Engine | Sites | How Reelix reads it |
| --- | --- | --- |
| `nexusphp` | Most Chinese PT sites (HDSky, CHDBits, OurBits, …) | `login.php`, the user bar on `index.php`, check-in at `attendance.php` or a front-page check-in link (BTSchool's "每日签到") |
| `mteam` | M-Team | The `/login` page and the profile page; M-Team has no check-in |

Other engines (Unit3D, Gazelle) are not built; a site of another engine can still be added, and then only the assistant (below) can sign in, and no figures are read.

Each site starts with **Visit**, **Check in**, and **Search** switched off. Check the site's rules before enabling any of them.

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
- **"Visit now"** (the page, or the assistant's `sites_visit`) does the same at once, whatever the switches say: it signs in, checks in when that is switched on, and reads the figures.
- If tracker removal blocks a queued visit, Reelix clears the queue status so you can select **Visit now** again.

## What it records

Once a day, per site, whatever the site shows:

- upload, download and ratio;
- bonus points;
- the number of torrents seeding;
- the H&R count;
- the user class;
- unread site messages, and whether the account is warned;
- the last visit, the last sign-in and the last check-in.

History covers the current UTC day and the preceding 29 days. Each visit updates its day’s record, including its result and check-in, even when Reelix reads no figures. The detail page shows the changes from the figures available in that window.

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

- **The Tracker accounts page.** It shows the figures, the history and **Visit now**, and since 2026-12-15 it is also where a site is added, edited and removed: **Add site** in the header, **Edit** and **Remove site…** on a site's page, each in a form Reelix draws itself, with the address, username, password, the three switches and, under More options, the 2FA secret, the site software and the inactivity days, and one Save (plugin-pages.md §2.7). **Sign in in browser** (`sites.browser_login`) opens the site's own profile inside the built-in browser handoff modal and verifies the session via the site engine (`steps.signedIn()`; engines without `signedIn`, such as `other`, report that automatic verification is not supported). Settings → Services keeps a small Tracker accounts card with the state, a button to the page and **Test connection**, and no list of sites.
- **One row per origin.** The page and chat reject new duplicates. If duplicate rows already exist, remove an extra one on its page before using that tracker. Logins are tied to their origin. On upgrade, Reelix binds older logins to the origins in the saved settings. If a hand edit changes a bound origin, the Inbox asks you to enter the login again. If you change a site's address in Edit, enter the login for the new origin. As soon as the address names another origin than when the form opened, its login fields show as unset with a note to enter the login for the new address, and Save drops the saved login. A login typed before the change is cleared, so it is never saved for the other site. Changing the address back to the origin the form opened with shows the saved login again. If settings changed while the form was open, the form says so and offers Reload.
- **Attention.** A site that needs the owner shows in Settings → Status through its Doctor line, and in the Inbox. (The agreed design said "a card on Home"; Reelix has no Home screen, and Status is where Settings collects what needs the owner.)
- **The assistant.** Two typed tools: `sites_status` ("how is my ratio on HDSky?", "is anything at risk?") and `sites_visit` (visit and check in now).

## What Reelix gains for it

The plugin needs three things Reelix did not have. They are general, and documented in docs/plugins.md:

1. **A browser for plugins** (`ctx.browser`, the seam `reelix:browser@1`, §7.12). A plugin opens a page in one of its own profiles, goes to an address, reads the page, clicks, fills a field (also from one of its own secrets, refused unless the page is on the address the plugin names), presses keys, waits and takes screenshots.
2. **Questions from plugins** (`ctx.inbox.add` with `ask`, §6). A plugin can ask the owner for a typed answer or a choice, attach a picture and mark it urgent, and wait on the answer by its id. Only the owner can answer it.
3. **The assistant's full control of the browser, and secrets it cannot read** (§10.4, §10.5).
   - Besides reading a page as structured text with numbered elements, it can work from screenshots: click, double-click, drag, scroll and type by position, press keys, manage tabs, upload a file.
   - A background turn a plugin starts can be given a browser profile and secrets: the assistant names one in `browser_type` and Reelix types it, only into pages on the address it is tied to; the model never sees it.
   - The browser plugin can also use **a browser the owner already runs**, by its remote-debugging address (CDP). CDP applies to ordinary browsing and uses that browser’s own logins. Tracker accounts use local Chromium with a persistent profile per origin. Existing HTTPS sites with ordinary hostnames keep their profiles. Reelix cleans up a legacy HTTP or port-based profile when only one configured row owns its old name and that name is unused by any current profile. Those sites sign in again in their origin-specific profile. Removing a site queues cleanup of its figures and browser profiles, including any unshared legacy profile. Reelix retries failed cleanup when the plugin starts and adds an Inbox notice if the retry fails.

## Searching and downloading

Asked by the owner on 2026-12-06: "when I use this plugin, we could download things from Jackett and also these sites". The plugin becomes a second provider of `reelix:indexer@1`, next to Jackett. Jackett results need a download link or a magnet to appear in search.

When you specify a season in a TV or free-text search, Reelix filters out results that clearly belong to another season or episode before removing duplicates. Within each provider, hits with the same download reference count as one. Reelix keeps the best-seeded hit and uses its metadata when comparing it with other results. Results can also match by info hash or by torrent ID on the same tracker origin. For hits without hashes, Reelix compares titles ignoring case and requires both results to report the same exact, positive byte count. Sizes read from tracker display text, such as `10.00 GB`, are approximate. Those hits can still match by info hash or torrent ID. Reelix checks each merge for conflicting hashes or different torrent IDs from the same origin. When there is a choice between compatible matches, provider IDs and download references determine the merge order. Reelix shows the best-seeded copy of a match. Its download handle stays tied to that copy's provider and download reference across searches.

- **A third switch per site, "search"**, off when a site is added, beside "visit" and "check in". Only sites with it on, a working sign-in and an engine Reelix can read are searched. A site's rules may forbid automated searching; as with the other switches, that is the owner's responsibility, and the form says so.
- **Signed in as the owner, in the site's own profile.** A search opens the site's search page in the site's browser profile (`ctx.browser`), the same session the daily visit keeps. Each search uses the first non-empty query name. If the session has expired, the search does not sign in: that site answers `needs_auth` for this search, the other sites and Jackett carry on, and the next visit signs in again.
- **What is read per engine.**
  - `nexusphp`: `torrents.php?search=<query>`; each row's title and subtitle, size, seeders, leechers, the time it was added, and the promotion (free, 2× up, 50%, …) as `downloadFactor` and `uploadFactor`, and an H&R mark as `attrs.hnr`. The handle is the torrent's id on that site.
  - `mteam`: its browse page and search field. Reelix reads the submitted query’s search API response, or the results page when the search navigates to a new address. An empty response returns zero hits. Without confirmation Reelix reports a timeout. Fetch opens the detail page and uses its download control.
  - Other engines are not searched.
- **Downloading.** `fetch(ref)` asks the site for the `.torrent` file (`download.php?id=…` on NexusPHP) from inside the signed-in page and hands the bytes to Reelix, which adds them to the downloader as it adds a Jackett `.torrent`. The file carries the owner's passkey for the tracker, as any download from the site does; Reelix never shows it, the link or the cookies to the model, and the handle the model sees is opaque, as for Jackett.
- **Results are named by site** (`hdsky.me`), so the owner and the assistant can see where each came from.
- To search one tracker account, use its full origin as the indexer ID. For example, `https://hdsky.me` selects the HTTPS account even if an HTTP account uses the same host.
- Edit tracker addresses only after the first start following the update, because Reelix ties each saved login to the address in its row at that start.
- **Pace.** At most one search per site every 10 seconds and 200 per UTC day per site; past that the site answers `rate_limited` until the time it names. Searches happen only when Reelix searches anyway: the owner or the assistant looking for a release, and the nightly follow checks. Nothing browses a site on its own.
- **The same site in Jackett and here.** Both are asked. Matching results appear once. The owner can switch the site's search off here or remove it from Jackett.
- **Promotions help the choice.** A free or 2× up release is preferred among otherwise equal ones, through the existing ranking of `downloadFactor` (choosing-releases skill), so downloading from a site does not cost the ratio when it does not have to. Raising the ratio on purpose stays outside this document.
- **Doctor and the page.** Each site's line says whether search is on and whether the last search worked; a site whose searches fail shows it on its card. The plugin's indexer check runs one search on each site with search on, at most once a day.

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
| 11 | Searching | Stays with Jackett. **Changed by the owner on 2026-12-06:** the plugin also searches and downloads from the sites, next to Jackett ("Searching and downloading") |
| 12 | Site list | None built in; added by address, engine detected |
| 13 | Plugin questions | Yes: typed answer, picture, urgency, an id to wait on |
| 14 | Browser profiles | One per site, the plugin's alone |
| 15 | Browser for plugins | **The owner:** yes, with everything the browser can do |
| 16 | Typing a secret | By name, tied to the site's address |
| 17 | Assistant takeover | Login and check-in only, with a step limit and an Inbox note |
| 18 | Figures | All, daily, 30 days kept |
| 19 | Inactivity limit | A per-site field |
| 20 | Settings | One form per site with its figures and Visit now. **Changed by the owner on 2026-12-15:** the sites are set up on the Tracker accounts page, not in Settings (plugin-pages.md §2.7) |
| 21 | 2FA secret | Optional per site |
| 22 | Downloading for ratio | [tracker-strategy.md](tracker-strategy.md) (agreed and built 2026-12-08) |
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
- `plugins/browser`: the conformance suite of `reelix:browser@1` (profiles kept apart, the origin lock, screenshots), and an external Chromium over CDP (pages in the owner's browser, closed when the plugin stops, the browser left running). Tracker profiles use local Chromium even when ordinary browsing connects over CDP.
- A demo server in headless Chromium: the card in Settings → Services, a site added with its login and saved, Visit now, the captcha question answered in the Inbox, the account's figures and check-in shown on the card.

- **The live check (decision 25), 2026-11-28, on BTSchool (NexusPHP), the site the owner gave.** In a local Reelix the site was added in Settings with the owner's login and Visit now pressed. The captcha reached the Inbox as an urgent question with its picture and was answered there; Reelix signed in, and the card's figures matched the site's user bar (upload, download, ratio 2.529, bonus, H&R 0, one new message, which became a notice). The check found two faults, both fixed with tests: BTSchool has no `attendance.php`, its check-in is the front-page link "每日签到" (`index.php?action=addbonus`), which the steps now follow; and its "当前活动: 15 1" (seeding, then downloading) was not read. A second visit used the saved session (no captcha), checked in (the bonus rose by the day's reward) and read 15 seeding. The login was kept only for the check and deleted with the demo's data; the owner was asked to change the password, which had been pasted into the conversation.

## Set-up moved to the page (2026-12-15)

Asked by the owner: "Tracker account add sites shall be moved from settings to the tracker account page." The list of sites and their logins left Settings → Services; they are added, edited and removed on the Tracker accounts page, in Reelix's own side sheet around the plugin's frame, and in chat as before. The design, its mock-ups and the owner's five decisions are in [plugin-pages.md §2.7](plugin-pages.md#27-adding-editing-and-removing-sites-on-the-page).
