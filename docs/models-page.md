# Settings → Models: redesign (2026-12-04)

Status: **agreed and built.** The owner chose **direction A**, with C's model facts and "Used for" badges added to A's model picker (2026-12-04). The HTML mock-ups of all three directions are in `docs/mocks/models-page/` (open `index.html`; they read the real theme files).

## What was built

- **Connected** (`Providers.tsx`): one card per signed-in provider: its mark, name, how it is connected (`via`: your account, API key, set up on this machine), its number of models, its proxy when `proxy.models` sets one, magpie's spending on magpie's card, and Sign out in a menu for a sign-in stored here. The last card is **Add a provider**.
- **Add a provider** is a side sheet (`components/ui/sheet.tsx`) with three groups: **With an account** (pi's own sign-in), **With an API key**, **Gateway or local** (OpenRouter, Vercel AI Gateway, Cloudflare AI Gateway, OpenCode, Radius, and magpie, which opens its card under Connections). Popular providers include `google-ai-ultra`; single-OAuth tiles show their plan label when distinct from the provider name. A search looks through all of them and also matches familiar product names (`gemini`, `claude`, `chatgpt`, `grok`). The sign-in runs inside the sheet.
- **Who does what** (`Roles.tsx`): one row per role, indented under the role it inherits from. A role with its own list shows its models as chips joined by "then" (with the chosen reasoning effort beside the name when set); an inheriting role shows "Same as …" with its parent's models faded and **Choose its own**; Chat with no list shows pi's default. A resting model shows why and until when. **Edit** opens the role's sheet: the ordered picker, Save (saves the page's form) and Cancel (puts the role back as it was).
- **The picker** (`ModelPicker.tsx`) shows, for each model, its provider, its facts (context, reads images, reasons, price in and out per million tokens), a per-model reasoning effort selector offering the levels the model supports (from `model.list`), and **Used for** badges: the other roles that list it and its place there ("Background jobs #2"). Adding a model has filters: reads images, long context (200k or more), reasons, cheap (at most $0.50 per million tokens in).
- **Fine-tuning**: the translator and speech service (per-model reasoning effort lives inside each role sheet instead of a global dropdown). **Test a role** is a button beside Connected that opens a sheet.
- `model.list` gives the facts (docs/api.md); `model.providers` gives `via`.

The rest of this document is the proposal as it was compared.

## What is wrong today

Settings → Models (`ModelsSection` in `SettingsScreen.tsx`, `Providers.tsx`, `ModelPicker.tsx`, `ModelSetup.tsx`) does everything in one long column:

- **Providers** are one flat list of about forty, searched by name. Once one is signed in, the rest hide behind "Connect another provider". Nothing tells the owner which kind a provider is: an account they sign in to (Claude, ChatGPT, Copilot), an API key (OpenAI, DeepSeek, Qwen), or a gateway or local server (OpenRouter, magpie, Ollama). The kind is what most owners know.
- **Roles** (Chat, Background jobs, Translation: glossary, lines, review) are five pickers one under another. A role that inherits shows "Same as …" in a dashed box. The owner cannot see in one place which model does which work, or how the roles inherit from each other.
- **Models** appear by name only. What decides a choice (context size, reads images, reasons, price, which provider) is not shown.
- **Test**, **Reasoning effort** and **Translator** are loose rows at the end. magpie's spending is a footnote.

## What every direction keeps

- The same data and operations: `model.providers`, `model.login*`, `model.logout`, `config.set models.roles.*`, `models.thinking`, `translator`, the role test. Sign-in still runs in the page (no terminal). Keys never reach the ledger.
- Roles stay ordered lists with fallback. Roles other than Chat inherit until customised: Background from Chat, Glossary and Lines from Background, Review from Lines.
- Resting models (after a failure) say why and until when.
- One Save per form, search on the page, four languages, both themes, phones.
- **New data each direction needs:** per model, its context size, whether it reads images, whether it reasons, and its price per million tokens. pi's model records have these (`contextWindow`, `input`, `reasoning`, `cost`). `status.models` gives names only today, so a `model.list` operation would give them.

## Direction A: Connected and Assignments

Two clear parts, top to bottom.

1. **Connected providers**: a row of cards. Each card shows the provider's mark and name, how it is connected (account, key, environment), its number of models, and a menu (sign out, proxy). The last card is **+ Add provider**.
2. **Add provider** opens a catalogue sheet with three tabs: **Sign in with an account**, **API key**, **Gateway or local**. The popular ones come first, then a search. The sign-in steps run inside the sheet.
3. **Who does what**: a table with one row per role. Each row shows the role, a one-line description, and its model chain as chips joined by "then". An inherited role shows its parent's chips greyed out, with "Same as Chat". **Edit** opens a side sheet: the ordered picker on the left, the chosen model's details on the right.
4. **Fine-tuning**: reasoning effort, translator and the test, in one compact card at the end.

## Direction B: Roles as a tree

A two-pane workspace.

- **Left: the roles as a tree** that shows inheritance: Chat → Background jobs → Translation (Glossary, Lines → Review). Each node shows its first model and a status dot (working, resting, inherited).
- **Right: the selected role's editor**: its fallback chain as a numbered vertical list with drag handles; "Add model" with a model browser grouped by provider and filter chips (reads images, long context, cheap); a **Test this role** button with the answer, the model that answered and the time; reasoning effort for this role.
- **Providers** sit at the bottom of the left pane as a compact "Sources" list with status, plus **Add provider** (the same catalogue as A).
- On a phone, the tree is a list and the editor opens as a full page.

## Direction C: Model library first

Start from the models, the thing being chosen.

- **Top strip: providers** as compact pills (mark, name, status), with **+ Connect**. The pills filter the library.
- **Model library**: a searchable table of every available model. Columns: name with its maker's mark, provider, context, images, reasoning, price in/out, and **Used for**, which shows role badges (Chat 1st, Lines 2nd). Filter chips: Reads images, Long context, Reasoning, Cheap.
- Each row has a **Use for…** menu that adds the model to a role at the end of its list, or makes it the role's first model.
- **Roles summary** in a side column (below the table on a phone): each role with its chain, reorderable, and Test.
- **Connect** opens a guided three-step panel: choose the kind (account, key, gateway or local), choose the provider, sign in.

## Wireframes

The owner chose not to use Stitch for this round (2026-12-04), so these are text wireframes. Sample data: Qwen Token Plan and Anthropic are signed in; magpie runs locally.

### A: Connected and Assignments

```
Models                                                    [Test a role ▾]
Which model does which work. Each list is tried in order.

CONNECTED
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐ ┌ ─ ─ ─ ─ ─ ─ ─ ┐
│ ◆ Qwen Token Plan│ │ ✳ Anthropic      │ │ ◎ magpie         │   + Add provider
│ API key · 21     │ │ Account · 9      │ │ Local · 6        │ │               │
│ ● working     ⋯  │ │ ● working     ⋯  │ │ ● $1.20 / $5 day⋯│
└──────────────────┘ └──────────────────┘ └──────────────────┘ └ ─ ─ ─ ─ ─ ─ ─ ┘

WHO DOES WHAT
┌───────────────────┬──────────────────────────────────────────────┬────────┐
│ Chat              │ [✳ Claude Sonnet 5] then [◆ qwen3.8-plus]    │ Edit   │
│ Talks with you    │                                              │        │
├───────────────────┼──────────────────────────────────────────────┼────────┤
│ Background jobs   │ [◆ qwen3.8-flash]                            │ Edit   │
│ Follows, nightly  │                                              │        │
├───────────────────┼──────────────────────────────────────────────┼────────┤
│ ↳ Glossary        │ ░ same as Background jobs: qwen3.8-flash ░   │ Change │
│ ↳ Lines           │ [◆ qwen3.8-flash] then [◎ deepseek-v4]       │ Edit   │
│   ↳ Review        │ [✳ Claude Haiku 5]   ⚠ resting until 14:20   │ Edit   │
└───────────────────┴──────────────────────────────────────────────┴────────┘

FINE-TUNING
Reasoning effort [ Low ▾ ]    Translator [ Model translator ▾ ]
```

Edit, a side sheet:

```
┌ Chat ─────────────────────────────────────────────────────── ✕ ┐
│ Tried in this order                │ Claude Sonnet 5             │
│ 1 ✳ Claude Sonnet 5     ↑ ↓ ✕      │ Anthropic · account         │
│ 2 ◆ qwen3.8-plus        ↑ ↓ ✕      │ Context   200k              │
│ + Add model                        │ Images    yes               │
│                                    │ Reasons   yes               │
│                                    │ Price     $3 / $15 per 1M   │
│                     [Cancel] [Save]│                             │
└────────────────────────────────────┴─────────────────────────────┘
```

Add provider, a catalogue sheet:

```
┌ Add a model provider ─────────────────────────────────────── ✕ ┐
│ [ Sign in with an account ] [ API key ] [ Gateway or local ]    │
│ 🔍 Find a provider (38)                                          │
│ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐               │
│ │ ✳ Claude     │ │ ◯ ChatGPT    │ │ ◇ Copilot    │               │
│ │ Pro / Max    │ │ Plus / Pro   │ │ GitHub       │               │
│ │ [Sign in]    │ │ [Sign in]    │ │ [Sign in]    │               │
│ └──────────────┘ └──────────────┘ └──────────────┘               │
│ More: Gemini · Kimi · …                                          │
└──────────────────────────────────────────────────────────────────┘
```

### B: Roles as a tree

```
Models
┌ ROLES ───────────────────────┐ ┌ Translation: lines ──────────────────────┐
│ ● Chat                       │ │ The bulk of a subtitle translation.      │
│   Claude Sonnet 5            │ │ A cheap, fast model suits it.            │
│ └ ● Background jobs          │ │                                          │
│     qwen3.8-flash            │ │ Tried in this order                      │
│   ├ ○ Glossary   inherited   │ │ ⠿ 1 ◆ qwen3.8-flash   Qwen   128k  $0.1 ✕│
│   └ ● Lines  ◀ selected      │ │ ⠿ 2 ◎ deepseek-v4     magpie  64k  $0.3 ✕│
│       qwen3.8-flash          │ │ + Add model                              │
│     └ ◐ Review   resting     │ │                                          │
│         Claude Haiku 5       │ │ Reasoning   [ Off ▾ ]  (direct calls)    │
│                              │ │                                          │
│ SOURCES                      │ │ [▶ Test this role]                       │
│ ◆ Qwen Token Plan   ● 21     │ │ "Bonjour" → "Hello" · qwen3.8-flash 1.4 s│
│ ✳ Anthropic         ● 9      │ │                                          │
│ ◎ magpie            ● 6      │ │                  [Use Background's] [Save]│
│ + Add provider               │ └──────────────────────────────────────────┘
└──────────────────────────────┘
● own list   ○ inherited   ◐ resting
```

Add model inside the editor:

```
┌ Add a model to Lines ─────────────────────────────────────────┐
│ 🔍 Find a model (36)                                          │
│ [Reads images] [Long context] [Reasons] [Cheap ✓]             │
│ QWEN TOKEN PLAN                                               │
│   ◆ qwen3.8-flash      128k   ·   ·   $0.10 / $0.40      +    │
│   ◆ qwen3.8-turbo       1M    ·   ·   $0.05 / $0.20      +    │
│ MAGPIE                                                        │
│   ◎ deepseek-v4         64k   ·  🧠   $0.27 / $1.10       +    │
└───────────────────────────────────────────────────────────────┘
```

### C: Model library first

```
Models
Providers  [◆ Qwen Token Plan ●] [✳ Anthropic ●] [◎ magpie ●]  [+ Connect]

┌ MODEL LIBRARY ─────────────────────────────────────────────┐ ┌ ROLES ───────────────┐
│ 🔍 Find a model           [Images] [Long ctx] [Reasons] [Cheap]│ Chat           [Test]│
│                                                            │ │ 1 Claude Sonnet 5    │
│ Model             Provider  Context Img Think  $ in/out  Used for          │ 2 qwen3.8-plus       │
│ ✳ Claude Sonnet 5 Anthropic  200k    ✓   ✓    3 / 15   [Chat 1st]  [Use ▾]│ Background     [Test]│
│ ✳ Claude Haiku 5  Anthropic  200k    ✓   ·    1 / 5    [Review]    [Use ▾]│ 1 qwen3.8-flash      │
│ ◆ qwen3.8-plus    Qwen       128k    ✓   ✓   .8 / 2    [Chat 2nd]  [Use ▾]│ Glossary  same as ↑  │
│ ◆ qwen3.8-flash   Qwen       128k    ·   ·   .1 / .4   [Bg][Lines] [Use ▾]│ Lines          [Test]│
│ ◎ deepseek-v4     magpie      64k    ·   ✓   .27/1.1   [Lines 2nd] [Use ▾]│ 1 qwen3.8-flash      │
│ …  36 models                                               │ │ 2 deepseek-v4        │
└────────────────────────────────────────────────────────────┘ │ Review   ◐ resting   │
                                                               │ 1 Claude Haiku 5     │
Use ▾  →  Make first for Chat · Add to Background jobs · …     │ Reasoning [Low ▾]    │
                                                               └──────────────────────┘
```

Connect, a guided panel:

```
┌ Connect a provider ──────────────────────────────── step 2 of 3 ┐
│ ① How do you pay?   ② Which one?   ③ Sign in                    │
│ ✓ With an account (Claude Pro, ChatGPT Plus, Copilot)            │
│                                                                  │
│ ( ) ✳ Claude        ( ) ◯ ChatGPT        ( ) ◇ GitHub Copilot   │
│                                          [Back]  [Continue]      │
└──────────────────────────────────────────────────────────────────┘
```

On a phone, C's table becomes one card per model: name, provider, the facts as small badges, Used for, and Use ▾. Roles move below the library.

## How to choose

| | A: Connected and Assignments | B: Roles as a tree | C: Model library first |
|---|---|---|---|
| Best at | First setup; a quick overview | Understanding inheritance and fallback | Comparing models; many providers |
| Weak at | Comparing models | Many providers at a glance | First setup feels busy |
| Phone | Stacks naturally | Two levels (list, then editor) | The table becomes cards |
