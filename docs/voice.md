# A voice in the living room

Date: 2026-12-07
Status: agreed on 2026-12-08 (every question answered with its recommendation); built on 2026-12-08, see §Implementation status.

Related: [models.md](models.md) (roles, pi), [web-app.md](web-app.md) (the installed app, iPhone rules), [plugins.md](plugins.md) §7.4 (chat channels) and §7.8 (the translator, a seam with one built-in provider), [watch-along.md](watch-along.md) (the questions most worth speaking).

## 1. What it is

Hold a button in the phone or web app, say "get the new Villeneuve film in 4K", let go, see the words in the composer, tap Send, and hear "Dune: Part Three, a 4K release with Chinese subtitles, is downloading." The same request can be sent to the Telegram bot as a voice message.

Why: the phone is in one hand and the remote in the other. Typing a title in two alphabets on a sofa is the slowest part of using Reelix.

It is an input and an output for the chat that exists. There is no voice assistant beside the agent, no second conversation and no new screen.

### What the owner sees

| Where | What |
| --- | --- |
| **Composer (web, phone app)** | With an empty draft, the Send button is a microphone. Hold it: a level meter and a timer replace the text field. Let go: the words appear in the composer as a draft. The owner corrects them if needed and taps Send. Slide off the button before letting go: nothing is transcribed. |
| **The answer** | The usual message and cards. When the message was dictated, its first sentences are read aloud on that device. A speaker button on any answer reads it again; tapping while it speaks stops it. |
| **Telegram** | A voice message to the bot. The bot replies with what it heard ("Heard: get the new Villeneuve film in 4K") and two buttons, Send and Discard. After Send the agent answers in text. |
| **Settings → Plugins → speech-api** | The address, the model's name, the key in a secret field, one Save, a Test button and "Where the audio goes" (today's minutes and the way the audio takes). No terminal. |
| **Settings → Models** | "Listening": which speech service the microphone and voice messages use, or none (the default). |
| **Settings → Notifications, per device** | A switch next to this device's notifications, under a Voice heading: "Read answers to spoken questions aloud". On by default. Below it, when there is no microphone, why: HTTPS missing, or no speech service (with the keyboard's own dictation key as what works meanwhile). |

## 2. What exists today

| Part | Where | What it means for voice |
| --- | --- | --- |
| Every model is reached through pi, by role, with fallback | `packages/server/src/models.ts`, [models.md](models.md) | See §3: pi has no audio. |
| The composer: a text field, attach, Send, Stop; images pasted or dropped | `packages/web/src/components/chat/Composer.tsx` | The microphone goes where Send is. Nothing in `packages/web` or `packages/server` touches a microphone or speech today. |
| Sending: `POST /api/threads/:id/messages` → `AgentHost.send`, which treats any text as the answer when a question is pending | `packages/server/src/http.ts`, `packages/server/src/agent/host.ts` | §6.3: transcripts must never reach this path unseen. |
| The installed app: HTTPS needed for push; the iPhone rules of #25 to #28 | [web-app.md](web-app.md), commits `bebcdc6`, `562d4dd`, `94c51d0` | The same HTTPS is needed for the microphone. Holding a button meets the touch rules (§5). |
| Telegram: text and photos only. `TgMessage` has no `voice`; `ChatIncoming` carries `text` and `images` | `plugins/telegram/src/client.ts`, `index.ts`, `packages/plugin/src/seams.ts` | §7. |
| A chat app's message can answer a pending question or an Inbox notice before it ever reaches `AgentHost.send` | `ChatBridge.receive`, `answerAs` in `packages/server/src/chat.ts` | Two more reply boundaries for §6.3. |
| Destructive operations are gated for plugins only. The agent may remove something the owner asks for in chat | `packages/core/src/registry.ts`, [plugins.md](plugins.md) §11.2 | A misheard request is as dangerous as a mistyped one. This is why the words are checked first. |
| Plugin requests follow redirects unless told not to, and use the owner's proxy for the plugin when one is set | `packages/server/src/plugins/http.ts`, `proxyFor` in `packages/core/src/http.ts` | §4.2, §9. |
| A seam with one active provider chosen by the owner, and a built-in plugin for it | `reelix:translator@1`, `plugins/model-translator`, setting `translator` | The pattern voice follows. |
| ffmpeg in the image | `Dockerfile` | Converts Telegram's audio. |

## 3. What pi can do with audio: nothing

Checked on 2026-12-07 in the installed `@earendil-works/pi-ai` 1.8.0 (`dist/types.d.ts`, `dist/providers/model-schema.d.ts`):

- a model's input is `"text" | "image"`, nothing else;
- a user message holds text and images only;
- the kinds of model are `chat`, `image` and `classifier`. There is no transcription and no speech.

So the roles of [models.md](models.md) cannot hold a listening or a speaking model: a role is a list of pi models, and pi has none of that kind. New roles `listen` and `speak` would be names with nothing behind them.

Also true: a provider signed in through pi's own login (an account, not a key) gives a credential for chat. Reelix does not hand pi's credentials to other code, and should not start.

Not checked: whether the owner's providers offer audio at all, and at which addresses. That is settled per provider in step 2 of the build.

## 4. The route: a speech seam and one plugin

### 4.1 The seam

`reelix:speech@1`, one active provider, chosen like the translator (setting `speech`, empty by default: no voice until the owner sets one up).

```
Speech = {
  id: string
  label: string
  /** 16 kHz mono WAV in, text out. `language`: the owner's, as a hint. */
  listen(audio: Uint8Array, o: { language?: string }, call: Call): Promise<{ text: string } | Outcome>
}
```

The seam is listening only. Speaking uses the device's own voice (§6.2) and needs no seam.

### 4.2 The built-in plugin `speech-api`

It speaks the transcription API that OpenAI defined and many others copied: `POST {address}/audio/transcriptions`.

| Setting | Meaning |
| --- | --- |
| `url` | The address, for example a provider's `…/v1`, or a server on the NAS |
| `listen_model` | The transcription model's name there |
| `daily_minutes` | Minutes of listening a day; 0 is no limit, the default |
| secret `api_key` | Optional: a local server needs none |

`uses.network: ["config:url"]`. Two operations: `speech-api.test` sends one second of silence made in code and reports that the service answered and the text that came back (usually none); `speech-api.status` says where the audio goes and the minutes listened today. Both are buttons on the card. (Changed while building: the draft said the test sends "a short recorded sentence shipped with the plugin". No recording could be made where this was built, and a recording of a person's voice brings questions of its own; silence proves the address, the key and the model name, which is what the button is for. The first real sentence is the owner's own, from the microphone.)

Rules for the connection, in the plugin:

- An address outside the home network must be `https`. Plain `http` is accepted only for a home address.
- The key is bound to the address's origin. Changing the origin clears the key, as a tracker's login is cleared, unless a new key is typed in the same save. Built as a manifest declaration any plugin can use, `{ "name": "api_key", "origin": "url" }` ([plugins.md](plugins.md) §12.2); a key saved before any address is bound to the first one. Reelix remembers the origin the key was saved for and checks it at every read of the key, so an address changed by any other way (an edited `config.yaml`, then a reload or a restart) gets no key either: the key is removed and typed again. The remembered origin goes only after the removal is written: when `secrets.yaml` cannot be written at that moment, the key stays bound to its first origin and every start at another one is refused again, and a later Settings save rebinds it only when a key is typed in that save (or the key has no origin yet).
- Audio requests are made with `redirect: "manual"`. A redirect is a failure: audio and key go to the address the owner typed and nowhere else.
- For a home address the plugin's check fails while a proxy is set for `speech-api`, and says so. Otherwise the audio would leave the house on its way to a server inside it.
- The `https` rule and the proxy rule are enforced a second time by Reelix when the audio is sent (`confidential: true` on `ctx.http.fetch`): against the address the connection really goes to and the proxy it really uses. A name that meant a home address when the plugin looked and a public one a moment later gets no audio over plain `http`; the request is refused and nothing is sent.

What this address can be:

- a paid provider's audio API (the owner's key for it);
- a speech server on the NAS or another machine at home;
- magpie, **if** it passes this path through. Not checked.

### 4.3 The trade-off, stated

- The key for speech is entered once more, apart from the provider's sign-in under Settings → Models.
- There is no fallback list and no "resting" model. A failed call is said in words with what to do; the owner types instead.
- The provider reports no cost for audio in the form pi does. Reelix counts minutes, not money (§8).
- A provider that only takes audio inside a chat request (some multimodal models do) is not reachable this way. It would need its own plugin for the same seam. None is planned.

## 5. Recording

**Push-to-talk, not hands-free.** Recommended and designed.

| | Push-to-talk | Hands-free |
| --- | --- | --- |
| When the microphone is open | only while the button is held, 60 seconds at most | always |
| The film's own dialogue | not heard, unless held during a line | heard all evening |
| In an installed web app | works | the page must stay open and in front; iOS stops the microphone when it is not |
| Needs | nothing more | a wake word, which a web page cannot do well |

How it is recorded:

- **In the page, as 16 kHz mono WAV** (an audio worklet), on every browser. One minute is about 2 MB. This avoids each browser's own recording format, and other projects report that the browser's recorder fails in installed iPhone apps after a relaunch. Not verified on the owner's iPhone: step 1 of the build.
- **At most 60 seconds.** The timer shows the last ten; recording then ends and is transcribed.
- **Hold only.** There is no tap-to-lock: "open only while held" stays true without exceptions.
- **Under one second** is dropped as a slip.
- The microphone is asked for on the first press, never when the page loads, and released when recording ends, so the browser's recording mark goes away.
- A press that ends while the microphone is still opening (the permission question, the recorder loading) gets no open microphone: let go, slid off or the screen left, whatever opened is closed at once. One press at a time: another is not taken until that one has settled.

Permission in an installed app:

- **HTTPS is required**, the same as for push ([web-app.md](web-app.md), "What the owner needs"). On plain HTTP the microphone is absent and Settings names the missing step, as it does for notifications.
- The first press shows the system's question. Pressed without permission, the button explains where to allow it (per browser and system, in four languages) instead of failing silently.
- **Reported, not verified:** an installed iPhone app may ask for the microphone again after each launch, and the permission given in Safari does not carry over. Nothing in a page can change that. The first press after a launch then answers the question and records nothing; the second records. The page says so once.
- On iPhone the button has no text selection and no long-press menu, and holding it does not scroll the page. This fits the touch rules of #25.

## 6. From speech to the agent and back

### 6.1 Listening

1. The page sends the WAV to `POST /api/voice/listen` with the thread's id (behind the owner's sign-in; body at most 2.5 MB; one request at a time per sign-in).
2. The server refuses when that thread has a question waiting (§6.3). Otherwise it hands the audio to the active provider's `listen` with the owner's language as a hint.
3. The text comes back and is put **in the composer**, after any draft already there. Nothing is sent. The owner reads it, corrects it and taps Send; from there it is an ordinary typed message, except that it can never answer a question (§6.3).

Why not send on release: the agent acts on what it is told, and today nothing stops it from removing a title the owner asks it to remove (§2). "Delete the old season" misheard as another show is one release of a button away from happening. A glance and a tap costs a second and makes a dictated message exactly as safe as a typed one, with no new rules for the agent.

Inside Reelix the audio is held in memory for the length of the call and dropped. Reelix writes it to no file, no ledger row, no conversation and no log. What others keep is in §9.

**Misheard names** the owner fixes in the composer. What slips through, the agent reads as it reads odd release names: with judgement, against TMDB, showing the title card. No vocabulary list is sent to the recogniser.

### 6.2 Speaking

**What is spoken.** The first paragraph of the answer that ends the turn, without markup, at most 300 characters. The agent's standing instructions say: begin an answer with one or two plain sentences that make sense alone; details follow. That is good writing for the eye too, so it holds for every answer and the server needs no "spoken" mark. There is no second model call. A question from the `ask` tool is read aloud too.

**When.** The page remembers, on the device only, that the message just sent came from the microphone, and reads the answer to it. Answers to typed messages are read only when the owner taps the speaker button. Never read: cards, release names, paths, file lists, anything after the first paragraph.

A watch-along answer ([watch-along.md](watch-along.md) §9) follows the same rule from its own panel: not read by itself, read by its speaker button. The panel's question field has the same microphone.

**Whose voice.** The device's own (`speechSynthesis`). It is free and needs no setup. Only voices that run on the device are used (`localService`), so the text is not sent to the browser's maker.

The language of the voice follows the text: Chinese characters → a Chinese voice, Cyrillic → Russian, otherwise the app's language when it is English or French, else English. A device with no voice for that language stays silent and says once which voice is missing.

iPhone needs sound to start from a touch. The tap on Send is that touch. Reported to work for speech that starts some seconds later; not verified on the owner's iPhone.

### 6.3 Voice never answers for the owner

Supported voice input cannot answer a question, an Inbox item or an approval. The server decides what is voice: it made the transcript itself, from audio it received. No flag from a page or a plugin is trusted for this.

| Reply boundary | Today | With voice |
| --- | --- | --- |
| Web: `AgentHost.send` gives incoming text to a waiting `ask` | any text answers | `/api/voice/listen` refuses while the thread has a question waiting, and the microphone is disabled there: "tap to answer". The server remembers each thread it made a transcript for, until a message is sent there; that next message is sent as chat only, and `AgentHost.send` refuses it (`409 question_waiting`) at the moment it would answer a question. So a question that opens after the draft was dictated, even one the page has not heard of yet, is not answered by it. The page keeps the draft and says so; the question is answered in its own field or with its buttons. A new chat has no thread when the words are heard, and no question can wait in a thread that does not exist yet. |
| Chat app: `ChatBridge.receive` matches a reply to a pending question | text or a button answers | a message carrying audio skips this branch entirely |
| Chat app: a reply to a notice answers its Inbox item | text answers | a message carrying audio skips this branch too |
| Chat app: the Send button under "Heard: …" | new | sent as chat only: refused by `AgentHost.send` itself while the channel's thread has a question waiting, with no earlier look that a question could overtake: "answer the question with its buttons first". The words keep waiting for the rest of their five minutes. |

These refusals are built and tested before any path can turn audio into a sent message (build order, steps 4 and 7).

Why: the microphone hears the room. A character in the film can say "yes, delete it" while the button is held, and one-word answers are what recognisers get wrong most.

What this does not claim: that every approval comes from a tap. Approval records are made as [plugins.md](plugins.md) §11.2 says (the signed-in web, the terminal, a channel the owner marked). And a dictated message that the owner checked and sent is acted on like a typed one, removals included.

## 7. Telegram voice messages

- `TgMessage` gains `voice` (`file_id`, `duration`, `file_size`). Voice messages already arrive under the `message` updates the bot asks for.
- Fetched only for the paired owner, and only when `duration ≤ 60` and `file_size ≤ 1 MB`. The download itself stops at 1 MB whatever Telegram said. Otherwise the bot says it is too long and fetches nothing.
- `ChatIncoming` gains `audio` (`data`, `mimeType`). `ChatBridge.receive` sees the audio, skips both answer branches (§6.3), converts to WAV with ffmpeg through pipes (no file; stopped at 60 seconds and 2.5 MB of output), and calls the speech provider.
- The bot replies "Heard: …" with **Send** and **Discard**. The transcript waits in memory for five minutes under a random id. Send hands it to the agent; Discard, or five minutes, drops it. A wrong transcript is discarded and said again, or typed. The offer travels as the channel's existing `ask` message with the options `send` and `discard`, so no chat plugin needs a new kind of message; after Send or Discard Telegram edits the message ("✓ Sent") and its buttons go. A channel without buttons shows the words but cannot send them.
- ffmpeg is also stopped after 30 seconds of work.
- Every chat channel gets this from `ChatBridge`, not only Telegram.
- No speech provider: "Voice messages need a speech service: Settings → Plugins."
- The reply is text.

## 8. Cost and limits

| | Cost | Limit |
| --- | --- | --- |
| Listening | by the minute at a paid provider (long around $0.006 a minute for the best-known one; not rechecked), nothing on a home server. A request is 3 to 10 seconds. | 60 seconds a recording; `daily_minutes` (0 = none, as other daily limits since #23) |
| Speaking | nothing: the device's voice | 300 characters |
| The agent's turn | as any chat message | as chat |

The plugin's card shows today's minutes listened, behind its "Where the audio goes" button (a plugin card has no place for a live line of its own). Reelix cannot show money for audio: the provider does not report it. A used-up day is the outcome `unavailable`, said in words: type instead, or raise the limit. A recording is admitted while the day's minutes are not used up, so the one that crosses the limit is still heard. Its seconds are counted when it is admitted, before the audio is sent, and given back when the service does not take it (a refused key, a redirect, no answer). So two sign-ins listening at the same time are both counted, and each admission sees the recordings already on their way.

## 9. Privacy and security

Who holds the audio, each said separately:

| Who | What |
| --- | --- |
| **Reelix** | Keeps no audio (§6.1). Keeps the text once the owner sends it, as a chat message. A Telegram transcript not sent is dropped after five minutes. |
| **The speech provider** | Receives every recording. Whether and how long it keeps audio is its own policy, which Reelix cannot see or change. Not checked for any provider. A server at home is the only case where the owner decides. |
| **Telegram** | A voice message is on Telegram's servers before Reelix hears of it, and stays in the chat under Telegram's rules. Reelix adds the speech provider as a second holder. |
| **The network path** | `https` for anything outside the home; no redirects; for a home address, no proxy (§4.2). The plugin's card shows which way the audio goes ("Where the audio goes"). |

- **The microphone is open only while the button is held**, at most 60 seconds, and the browser shows its own recording mark.
- **Text to be spoken** stays on the device.
- **The route** is behind the owner's sign-in, size-limited, and accepts one audio type. It is not an operation: an operation's input can be recorded in the ledger, and audio must not be.
- **Voice cannot answer for the owner** (§6.3), and nothing dictated is sent unseen (§6.1, §7).
- **The key** is entered through the secret field, kept in `secrets.yaml`, and sent only to the origin it was saved for.

## 10. Languages

- **Interface:** every new string in en, zh, fr and ru: the button, the hints, the permission help per system, the errors, the Voice switch, the plugin's settings and checks.
- **Recognition:** the owner's language goes as a hint, never as a restriction: a Chinese sentence with an English film title must come through. How well each of the four is recognised depends on the model the owner chose; the Test button and a first try tell. Not measured.
- **Speech:** current iPhones, Android phones, Macs and Windows ship voices for all four. A Linux desktop browser often has none; it stays silent and says so.

## 11. No-model fallbacks, and why one is not built

| Fallback | Verdict |
| --- | --- |
| **The keyboard's own dictation** (the microphone key on iOS and Android, on a Mac, Win+H) | **This is the fallback for listening.** It works today in the composer, in the installed app, in all four languages, with no code. When no speech provider is set, the microphone button is absent and Settings → Notifications → Voice says to use it. (Changed while building: the composer has no help of its own to put the hint in.) |
| **The browser's speech recognition** (`webkitSpeechRecognition`) | **Not built.** Chrome sends the audio to Google without asking the owner; Firefox has none; on iPhone it is reported as unreliable in installed apps and fails when started from a press rather than a tap. It would be a second listening path with worse privacy than the first. |
| **The device's voice** (`speechSynthesis`) | **Built, and the only voice** (§6.2). |

## 12. Left out

- Hands-free listening and wake words.
- A spoken conversation that streams both ways.
- Speaking with a provider's voice, and voice replies on Telegram. The seam has no `speak`; it is added when someone builds this.
- Sending on release without a look, and tap-to-lock recording.
- Approving or answering questions by voice.
- Recognising who is speaking.
- Speech-to-text for films without subtitles. The seam could serve it one day; nothing here is built for it.
- A provider that takes audio inside a chat request.
- Reading whole answers aloud automatically.

## 13. Decisions

Agreed on 2026-12-08: every question answered with its recommendation.

| # | Question | Decision |
| --- | --- | --- |
| 1 | pi has no audio: listening needs its own address and key in a plugin, outside the model roles? | **Yes.** |
| 2 | Where will listening run? | **A home server if privacy matters most; else whichever the owner already has.** Checked per provider when it is set up (§Implementation status). |
| 3 | Push-to-talk only, hold only? | **Yes.** |
| 4 | Words to the composer to check and send, or send on release? | **Check and send.** |
| 5 | The device's voice only? | **Yes.** |
| 6 | Read aloud only answers to dictated messages? | **Yes**, with the speaker button for the rest, watch-along answers included. |
| 7 | Telegram: "Heard: …" with Send and Discard, and a text answer? | **Yes.** |
| 8 | A daily limit on listening? | **None by default**; the card shows the minutes. |
| 9 | Voice never answers a question, even a harmless one? | **Yes.** |

## 14. Build order

1. **Prove the iPhone part first**, in the installed app over HTTPS, before any server code: hold-to-record as WAV, the permission question after a relaunch, the device's voice starting some seconds after a tap. Write what was found into §5 and §6.2.
2. **Check the owner's providers** for the transcription path, and magpie; read what each says about keeping audio. Write the results into §3 and §9.
3. The seam `reelix:speech@1`, the setting `speech`, and `speech-api`: settings, key bound to its origin, the `https`, redirect and proxy rules, checks, Test, the day's minutes. Tests with a fake audio server, including a redirect that must fail.
4. `POST /api/voice/listen`, **with its refusal while a question waits from the first commit**. Tests: no file and no ledger row appear; a waiting question gets no transcript.
5. The microphone in the composer: hold, slide to cancel, the timer, the permission help; the transcript lands in the draft. Four languages. Nothing here sends.
6. The agent's standing line about the first sentences; reading the first paragraph aloud with the device's voice; the speaker button; the Voice switch.
7. `ChatBridge`: a message with audio skips both answer branches. Tests for a voice reply to a question and to a notice, before any transcription is wired in.
8. Telegram voice messages: the size limits, the conversion bounds, "Heard: …" with Send and Discard, Send refused while a question waits.
9. Try it in the living room with a film playing; update this document, the README, the website and the screenshots of the chat screen.

## Implementation status

Built on 2026-12-08, in the build order's steps 3 to 8; the refusals (steps 4 and 7) and their tests came before anything that sends.

| Part | Where |
| --- | --- |
| The seam `reelix:speech@1` (`listen` only, 90 seconds, one of several), `wavInfo` and `pcmWav` for WAV files, `ChatIncoming.audio`, the receipts `heard`, `discarded`, `answer_first`, `maxBytes` for `ctx.http.fetch` | `packages/plugin/src/seams.ts`, `index.ts`; the hub's rules in `packages/core/src/seams.ts`; the conformance suite and stand-in in `packages/plugin-testing` |
| `ctx.http.home(url)`: whether an address the plugin may reach is on the home network, resolved in Reelix (a plugin in its own process may not use `node:dns`) | `packages/server/src/plugins/http.ts`, `context.ts` |
| The setting `speech` (owner only, empty by default), `voice.providers`, `listen()` (16 kHz mono 16-bit WAV, at most 60 seconds and 2.5 MB, owner's language as a hint) | `packages/core/src/config.ts`, `packages/core/src/voice.ts` |
| Secrets bound to an address (`origin` in `uses.secrets`); the origin remembered with the secret and checked at every read | `packages/server/src/plugins/manifest.ts`, `manager.ts`, `bound-secrets.ts`, `context.ts` |
| `confidential` on `ctx.http.fetch`: `https` outside the home and no proxy inside it, judged at the connection | `packages/server/src/plugins/http.ts`, `packages/plugin/src/index.ts` |
| Chat-only sending: `chatOnly` on `AgentHost.send`, the server's record of dictated threads | `packages/server/src/agent/host.ts`, `http.ts`, `chat.ts` |
| Plugin `speech-api`: settings, key bound to the origin, `https` outside the home, `redirect: "manual"`, no proxy for a home address, the day's minutes, Test, "Where the audio goes", Doctor check | `plugins/speech-api` |
| `POST /api/voice/listen`, refused while the thread has a question waiting; `voice` in `/api/status` | `packages/server/src/http.ts` |
| `ChatBridge`: audio skips both answer branches; ffmpeg through pipes (60 seconds, 2.5 MB, 30 seconds of work); "Heard: …" with Send and Discard, five minutes in memory; Send refused while a question waits | `packages/server/src/chat.ts`, `packages/server/src/voice.ts` |
| Telegram voice messages: only the owner's, at most 60 seconds and 1 MB as Telegram states them, the download stopped at 1 MB; toasts and the edit after Send or Discard | `plugins/telegram/src` |
| The agent's standing line: begin with one or two plain sentences that make sense alone | `packages/server/src/agent/prompt.ts` |
| Opening the microphone for one press, closed at once when the press ended meanwhile | `packages/web/src/lib/microphone.ts` |
| Hold-to-talk: a 16 kHz mono WAV made in the page (an audio worklet), level meter, timer, slide off to cancel, under a second dropped, permission help per system, "the microphone is allowed, hold again" once a page; the microphone in the composer and in the watch panel's field | `packages/web/src/lib/voice.ts`, `public/voice-worklet.js`, `components/chat/Mic.tsx`, `Composer.tsx`, `components/watch/WatchPanel.tsx` |
| Reading aloud: the first paragraph without markup, at most 300 characters; the answer to a dictated message and the agent's questions meanwhile; the speaker button on every answer, which stops on a second tap; the Voice switch per device | `packages/web/src/lib/speak.ts` (from watch-along, extended), `lib/chat.tsx`, `components/chat/MessageView.tsx`, Settings → Notifications |
| "Listening" in Settings → Models | `packages/web/src/screens/SettingsScreen.tsx` |
| Strings in en, zh, fr, ru | `packages/core/locales`, `plugins/speech-api/locales`, `plugins/telegram/locales`, `packages/web/src/locales/*/chat.json` and `settings.json` (blocks `voice`) |

Tests: `plugins/speech-api/test/speech-api.test.ts` (the request, the key, the model and the language hint; daily minutes; a redirect that must fail and reaches nothing; `http` outside the home and a proxy for a home address refused; the key cleared by another origin and kept on the same; Test; not set up), its conformance recording in `test/check.ts`; `packages/server/test/voice.test.ts` (words back with no file, no ledger row and the audio in no file under the data folder; a waiting question, a secret one too, refused before any audio is sent; type, size, length, one at a time, sign-in, no service; ffmpeg's arguments, pipe and output limit); `plugins/telegram/test/telegram.test.ts` (a voice reply to a question and to a notice answers neither; "Heard: …", Send refused while a question waits, Send once, Discard; the 60-second and 1 MB limits and a file larger than Telegram said; a stranger's voice never fetched; no speech service).

Added after review 3 (2026-12-09): `packages/server/test/voice.test.ts` (words the server heard never answer a question that opens before they are sent; the real agent host refuses chat-only words where it would answer; a confidential request judged at the connection), `plugins/telegram/test/telegram.test.ts` (a question that opens after Send was pressed), `plugins/speech-api/test/speech-api.test.ts` (an address changed outside the Settings form gets no key), `packages/web/test/microphone.test.ts` (a press that ends while the microphone opens).

Checked in headless Chromium against a demo server with a stand-in speech service and Chromium's fake microphone, at phone width in Marquee and on a desktop in Paper: the microphone takes Send's place, holding it shows the level meter, the time and "Slide off to cancel", and letting go puts the words in the composer, where Send returns.

Not built, and why:

- **Step 1, the iPhone check, and step 9, the living room.** There is no iPhone and no speech service where this was built. Still to check on the owner's iPhone, in the installed app over HTTPS: holding the button records (the audio worklet after a relaunch), the permission question after each launch and the "hold again" message, that holding does not scroll or select, that speech starts some seconds after the tap on Send, that a Chinese, Russian, French and English voice exist on the device, and the level meter and timer at phone width in both themes. In the living room: a request said with a film playing, and how the chosen model hears each of the four languages and mixed titles.
- **Step 2, the owner's providers.** Which of them offer `/audio/transcriptions`, whether magpie passes it through, and what each keeps of the audio: not checked (no account here). The plugin was tested against a stand-in server only.
- **Errors in the page** are said by their code in the app's language (`bad_audio`, `needs_auth`, `rate_limited` and the rest); only the speech service's own words, which the plugin writes in the owner's language, are shown as they came. This mapping lives in a component and has no unit test.
- **The five-minute expiry of heard words** has no test of its own (a timer of five minutes; the code drops the words with a timer and on Send or Discard).
- **Screenshots.** The README and the website describe voice and say that it needs a speech service the owner connects. No screenshot shows it: the demo has no speech service.

