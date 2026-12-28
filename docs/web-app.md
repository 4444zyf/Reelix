# The installable web app and native notifications

Date: 2026-11-18
Status: asked for by the owner on 2026-11-18 ("implement the web app, use the native notification capability").

## Film Night

Start a plan from Discover (*Plan film night*) or ask in chat. Review the three films in the chat card, open voting, and copy one invitation per guest. The card and Inbox notices link to `/film-night/<id>` for ballots, download progress and the Activity record. Guests vote on a separate page with its own language picker.

See [Film Night](film-night.md).

## What it is

Reelix's existing web UI, installable on a phone or computer (on iOS: Share → Add to Home Screen). It opens full-screen with its own icon and can show the operating system's own notifications through standard Web Push. There is no separate app and no App Store.

## What needs a notification

One rule for every notifier, applied by Reelix's dispatcher (`docs/plugins.md` §7.3): anything that needs the owner (questions, plans, verification, urgent notices, a morning summary with a problem or something waiting) Routine notices and quiet morning summaries stay in the Inbox ([weekly-programme.md](weekly-programme.md) §5; the weekly programme itself was retired on 2026-12-26). The `telegram` and `push` plugins are independent; either, both or neither can be on.

A tracker strategy plan ([tracker-strategy.md](tracker-strategy.md) §7.1) is a card in the Inbox with one tick per torrent (name, size, free until, required hours, the model's reason), the goal, the expected gain marked as an estimate and the space of the budget; **Approve (n)** runs `strategy.decide` from the web app, which is the only place it can be decided: Telegram and chat cannot, and the card has no answer buttons. A release plan is the same card with **Remove (n)**.

A notification shows the Inbox item's title and a short body. Tapping it opens that item in the Inbox, where it is answered. Old weekly-programme notifications open `/programme/<id>`, which now redirects to the Library. iOS web notifications have no answer buttons and no pictures, so Telegram remains the way to answer without opening anything.

Every picture Reelix shows the owner (a QR code, a screenshot, a captcha, in the Inbox or in chat) has a **Save image** button. Where the browser can share files (iOS, Android) it opens the share sheet, whose *Save Image* puts it in Photos; elsewhere it downloads the file. This is how a QR code shown on the phone is scanned with that same phone: an app that scans from the photo album, or the Photos app itself, reads it from there.

The icon's badge is the number of open Inbox items. It is set by each notification and corrected whenever the app is open. Notifications for items already handled are removed when the app next opens: iOS does not allow a silent push to remove them earlier.

## How it works

- **Each device turns it on itself**, in Settings → Notifications, by a tap (iOS only asks for permission after one).
- **Keys.** Reelix makes one VAPID key pair on first use. The private key is in `secrets.yaml` (`push.vapid_private`), the public key goes to browsers. No Apple or Google account is needed.
- **Sending.** The NAS connects outward to the browser maker's push service (Apple, Google, Mozilla, Microsoft). Nothing on the NAS has to be reachable for delivery. The `push` entry of the proxy settings applies.
- **Privacy.** Every message is end-to-end encrypted for the device (RFC 8291), so the push service sees only its size and timing. The text is put through the same secret filter as other output.
- **Format.** Messages use WebKit's Declarative Web Push format, so iOS 18.4 and later show them without running any page code. A small service worker reads the same message on older iOS and on other browsers.
- **Only known push services.** A subscription's address must be HTTPS on a known push service, so the sign-up route cannot be used to make Reelix call arbitrary addresses.
- **Dead devices.** When the service says a subscription is gone (404, 410), it is deleted. Busy or failed sends are retried once after 30 seconds, and the last error is shown in Settings.

## What the owner needs

**HTTPS with a certificate the phone trusts.** Browsers offer neither service workers nor push on plain HTTP, except on `localhost`. Options, best first:

1. **Tailscale** on the NAS and the phone: `tailscale serve --bg 7878` gives `https://<nas>.<tailnet>.ts.net` and opens nothing to the internet.
2. A reverse proxy the owner already runs, with a real certificate.

Settings explains which step is missing on the device in use: HTTPS, installing to the Home Screen, or permission.

The same HTTPS is what the microphone needs ([voice.md](voice.md)): on plain HTTP there is no microphone button, and Settings → Notifications → Voice says so.

An installed iOS app keeps its own sign-in, separate from Safari, so the owner signs in once more inside it.

## The icon

The app's icons are made from one master, `website/assets/brand/reelix-icon.png` (1024 px, the Marquee mark: an ivory **R**, an amber dot and two bronze frame corners on warm near-black, #26): `packages/web/public/icons/` holds the 180 px Apple touch icon, the 192 and 512 px manifest icons and a 512 px maskable one (the artwork scaled to 92 % so all of it stays inside the safe circle, the background bleeding to the edge), and `favicon.png` is a tighter crop so the **R.** reads at tab size. The manifest's `id` and `start_url` never change, so a new icon keeps the installed app the same app. iOS takes the Home Screen icon when the app is added; if an iPhone keeps showing the old one after an upgrade, removing the app from the Home Screen and adding it again shows the new one (sign in and turn notifications on again on that device).

## Touch and the Home Screen app

The app is used with a finger as much as a mouse, and on iOS from the Home Screen, where Safari's own gestures are gone. Rules every screen follows (#25):

- **Menus open on the tap, not on the touch.** A menu (More in the bottom bar, Play's player choice, a conversation's ⋯) opens on a finger's *tap*, as a button does; a mouse still opens it on press. Menus do not lock the rest of the page while open, so a dialog opened from one cannot leave the page unresponsive when both close.
- **Text fields are at least 16px on touch screens.** iOS zooms the whole app into a smaller field when it takes focus and stays zoomed. Pinch zoom is never turned off.
- **Taps are answered at once.** Double-tap-to-zoom is off for the app (`touch-action: manipulation`), so a tap does not wait to see whether a second one follows; pinch zoom still works.
- **The status bar is part of the page.** In the installed iOS app a dark theme draws the page under the status bar (`black-translucent`), so Marquee's ambient background runs to the top edge with the time and battery in white; a light theme keeps iOS's own bar, painted in the theme's colour with dark text. Titles and controls stay below the safe-area inset. iOS reads the bar's style only at launch: after switching from a dark theme to a light one, a dark strip stays behind the white status text until the app is next opened (#27).
- **The bottom bar stays at the bottom.** The shell is one column, its bottom bar part of it rather than fixed over the page, and its height has one source: in the installed iOS app with a dark theme, where the app fills the whole screen, the screen's height (iOS reports a viewport shorter by the status bar after a cold launch, which left the bar floating, #28); elsewhere the dynamic viewport height. While the on-screen keyboard is open the bottom bar is hidden, so the composer sits directly above the keyboard; when the keyboard closes, any scroll iOS added to the page to show the field is undone.
- **Swipe back.** In the installed iOS app a swipe right from the screen's left edge goes back, as Safari's does: only when there is an in-app page to go back to, never while a dialog, sheet or menu is open, and only from the edge, so carousels and scrolling work as usual. The visible Back buttons stay.
- **Going back restores the page.** Each screen remembers its scroll position per history entry, and the Library keeps its tab and filter in the address, so going back (by swipe or Back button) returns to the same place.

## Plugin pages

A plugin's screen ([plugin-pages.md](plugin-pages.md)) is listed under Plugins in the sidebar and under More on a phone, with the icon its manifest names and its count of things that need the owner (shown like the Inbox's; on a phone it lights the dot on More). A built-in plugin's native screen (`"place": "main"`, such as Tracker accounts) is listed instead in the main list after Downloads, looking like Reelix's own entries, and first in More on a phone; its breadcrumb starts at its own title, with no Plugins crumb. Its address is `/plugins/<id>/<path>`: the screen moves between its pages with `reelix.go`, which changes the address and the breadcrumb without loading the frame again, and Back or a swipe back tells the frame the new path. Reelix draws the header above the frame: the breadcrumb (Plugins › the screen › its pages, at most three; on a phone only the page's title with a Back arrow), up to two buttons the screen sets, and a gear to the plugin's card in Settings. Path, titles and labels from the frame are checked for kind and length and shown as text. The frame is told to read again when the plugin says its data changed and when the owner comes back after more than a minute away, at most once a second. With the page kit, each page of the screen keeps its own scroll position inside the frame. The frame cannot load the app's webfonts, so its text is in the device's fonts; its `<html lang>` and font stacks are set so that Chinese is drawn in a Simplified Chinese face there too ([plugin-pages.md](plugin-pages.md) §1.4).

## Playing: one tap into Infuse, Swiftfin, Jellyfin or NetEase Popcorn

Asked for by the owner on 2026-11-18: jump to the specific video, in one click from the library or from chat ("I want to watch…"). The entries come from the players (`reelix:player@1`, [plugins.md](plugins.md) §7.9); the built-in plugin `players` has the three URL-link players below, and the optional plugin `baomihua` triggers direct playback on a desktop NetEase Popcorn (网易爆米花 / Filmly) client via its official `bmh` CLI (since NetEase Popcorn's macOS/Android builds expose no playback URL scheme). They are offered in the order of the setting `players` (Settings → Library → Playback), and a player not in that list comes after.

| App | Link / Action | What it does |
| --- | --- | --- |
| Infuse | `infuse://movie/{tmdb}?play`, `infuse://series/{tmdb}-{season}-{episode}?play` | Finds the title in the Infuse library by TMDB ID and starts playing |
| Swiftfin | `swiftfin://{server}/{user}/item/{item}` | Opens that film or episode's page (Swiftfin has no link that starts playback) |
| Jellyfin web | `{public address}/web/#/details?id={item}&serverId={server}` | Opens the page in the browser |
| NetEase Popcorn (`baomihua`) | `title.play_on` (`bmh play …`) | Runs the desktop client's official `bmh` CLI (locally or over SSH) to start playback by TMDB ID or configured source item ID |

- **Importing Jellyfin into NetEase Popcorn:** Settings → Library → Playback also generates the official `https://bmh.163.com/la/?import=jellyfin&…` deep link (RFC 3986 encoded, no password or API key) alongside an offline SVG QR code for iOS/Android.

- **Where:** a play button on each library poster and on the title page, one on each episode, and a play card in chat. For "I want to watch…" the agent shows the card; the owner taps it.
- **Which episode:** the one asked for, else the media server's Next Up for the history user (the `jellyfin` plugin's `watch_users`), else the first episode in the library. Swiftfin and Jellyfin web get the server's ids for the item from the active media server (`reelix:media.server@1`), never from the `jellyfin` plugin directly.
- **One tap:** the first tap asks which player, per device; after that the button opens that player directly, and the others stay in its menu. The choice is remembered by the player's id (`infuse`, `swiftfin`, `jellyfin`). A link to a web address opens in a new tab.
- **No secrets leave the NAS.** Links hold only IDs. Each app plays through its own sign-in, so no Jellyfin key or stream address reaches the phone.
- **Needs:** Infuse must have the same library added. Swiftfin must be signed in as the same Jellyfin user and needs a recent version. Jellyfin web needs the `jellyfin` plugin's `public_url` when Reelix reaches Jellyfin by a Docker name.

## While watching: the watch panel

[watch-along.md](watch-along.md). When the chat (screen or dock) opens or comes to the front and something plays for the people whose playback counts, a slim line above the composer says "Watching *Dune* · 1:12:40"; it reads Jellyfin then and never polls. A tap opens the watch panel, a sheet: the title and the position with an "Earlier" control (30 seconds back) and an editable time, the confirmation "The player last reported … Still there?" when the report is 30 seconds old or older, three quick questions and a field, the answer with the position it was cut at, a speaker button (the device's own voice) and the faces it names, the earlier episodes it could not cover with a "Summarise them" button, and "Show the full cast (may give things away)". Panel answers go straight to `watch.ask`, never through the chat agent, and are kept nowhere. The title page of a library title has "Ask while watching": the same panel with the season, episode and position given by hand, and for a show "Previously on".

## Talking instead of typing

[voice.md](voice.md). With a speech service chosen (Settings → Models, "Listening") and HTTPS, the composer's Send button is a microphone while the draft is empty. Hold it: a level meter and the time replace the text field, the last ten seconds counted down, at most 60 seconds. Let go: the words appear in the composer, after any draft, for the owner to check and send. Slide off before letting go, or hold less than a second: nothing is heard. While a question waits for its buttons the microphone is disabled ("answer it with a tap"), and a dictated draft is not sent while one waits. The button has no text selection or long-press menu and holding it does not scroll the page, as the touch rules above say. The microphone is asked for on the first press and released when the recording ends; pressed without permission, the page says where to allow it on that system. The watch panel's question field has the same microphone.

When the message sent came from the microphone, the first paragraph of the answer that ends the turn (and a question the agent asks meanwhile) is read with the device's own voice, unless Settings → Notifications → Voice is off on that device. The tap on Send is the touch iPhone needs before a page may speak. A speaker button under every answer reads its first paragraph; tapping it while it speaks stops it.

## Connecting other agents

Open **Settings → Connections → Services → Other agents** to add an MCP client. Copy the configuration and one-time token, then choose whether the client may ask the assistant or start downloads. Expand the client row to see its last 20 recorded calls. Use **Revoke** to cut off the token and end its requests. Removal requests go to the Inbox for your decision. See [Reelix as an MCP server](mcp-server.md).

## Not included

- No offline mode: Reelix is a live connection to the NAS, and a cached copy could show stale state.
- No answer buttons on notifications, because iOS does not support them for web apps.

## Implementation status (2026-11-18)

Built: the manifest, icons and service worker (`packages/web/public`); the `push` plugin in `plugins/push` (keys, devices, encryption, signing, sending) with its operations `push.devices`, `push.subscribe`, `push.unsubscribe` and `push.test`; Settings → Notifications; Inbox items opened from a notification; badge and stale-notification upkeep; `packages/core/src/playback.ts`, `title.play`, `library.play_links`, the `show` tool's `kind=play`, and play buttons on posters, the title page, episodes and chat.

Verified:
- `plugins/push/test/push.test.ts` and `packages/core/test/playback.test.ts`.
- **A real delivery through Mozilla's push service**: it accepted the signed message and the test receiver decrypted the exact text.
- In real Chromium: manifest and icons served, worker registered, a pushed message shown as a system notification, tapping it opens and highlights the Inbox item, the notification is cleared, the right message appears on plain HTTP and in iPhone Safari, poster, title-page and chat play links are correct, and the player choice is remembered. In chat the real model answered "I want to watch Sintel" with the play card.
- Link formats were taken from Infuse's API page, Swiftfin's `DeepLink.swift` and jellyfin-web's router.

Not verified:
- **On a real iPhone**: installing, the permission prompt, delivery through Apple, and the badge. This needs HTTPS. Apple was only reached with a made-up device address, which it refused (`BadWebPushToken`), so its acceptance of a real subscription is unproven.
- Subscribing in the test Chromium fails because it has no Google push keys, so the Settings flow used a stand-in subscription.
- Opening Infuse or Swiftfin themselves, and the requests against a real Jellyfin server.

## Navigation and screens (2026-12-26)

See [ui-rearchitecture.md](ui-rearchitecture.md) and [ui-redesign-opus.md](ui-redesign-opus.md).

- **Sidebar** in three labelled groups — Workspace (Chat, Inbox), Media (Library, Following, Discover), System (Downloads, main plugin screens, Activity, Browser, Settings) — plus Plugins. The nav scrolls on short windows so plugins never push Conversations off; collapsed, the group labels become hairlines.
- **Phone bar:** Chat · Inbox · Library · Discover · More. More holds Following, Downloads (with "n need you · n active"), plugin screens, Activity, Browser, Settings and Sign out. Its dot comes from `/api/status` `downloads: { active, attention }` and plugin badges (no extra polling): solid for something that needs the owner, a hollow breathing ring for active transfers only; the trigger's accessible name says which.
- **Routes:** `/discover` is canonical; `/trends` and `/search` redirect with their query and hash. `/library?view=shelf|collections&type=…&sort=recent|name|year&q=…` keeps the Library's state in the address; old `?tab=` links are normalized. `/programme` and `/programme/:id` redirect to `/library`.
- **Invisible intelligence:** no Curator tab, no Programme page, no Storage or Trash page. Intelligence surfaces render nothing when there is nothing to act on; a section with only dismissed items collapses to "N dismissed · Undo". Recovery lives in Settings → Library → **Maintenance** (cleanup suggestions, kept and dismissed items, removed files with Restore, and the manual 7-day look).
- **Restore** is always per file and bulk, in chunks of 50, and outcomes are counted (restored · already restored · unavailable · conflict · failed) — a partial run is never shown as success.
- **Chat handoffs** from buttons send a fixed sentence with stable ids only (e.g. "Tell me about suggestion {id}."), never names, reasons or paths.
