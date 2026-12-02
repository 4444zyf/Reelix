---
name: Reelix Marquee (night)
colors:
  background: '#0c0a08'
  on-background: '#efe7dc'
  surface: '#0c0a08'
  surface-container-low: '#15120e'
  surface-container: '#1a1611'
  surface-container-high: '#1e1913'
  surface-container-highest: '#2a2219'
  on-surface: '#efe7dc'
  on-surface-variant: '#a89c8c'
  surface-variant: '#221c15'
  outline: '#776a5b'
  outline-variant: '#2e271f'
  primary: '#f2b84b'
  on-primary: '#1a1208'
  secondary: '#2a2219'
  on-secondary: '#efe7dc'
  tertiary: '#7cc4e0'
  on-tertiary: '#0c0a08'
  error: '#ff8a73'
  on-error: '#1a1208'
  error-container: '#4a1d16'
  on-error-container: '#ff8a73'
  success: '#8fd18b'
  warning: '#f5a524'
  info: '#7cc4e0'
  rating: '#f2b84b'
typography:
  display-lg:
    fontFamily: Fraunces
    fontSize: 36px
    fontWeight: '700'
    lineHeight: 40px
    letterSpacing: -0.01em
  headline-md:
    fontFamily: Fraunces
    fontSize: 20px
    fontWeight: '700'
    lineHeight: 28px
    letterSpacing: -0.01em
  body-base:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '400'
    lineHeight: 20px
    letterSpacing: '0'
  prose:
    fontFamily: Inter
    fontSize: 15px
    fontWeight: '400'
    lineHeight: 26px
    letterSpacing: '0'
  label-sm:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '500'
    lineHeight: 16px
    letterSpacing: '0'
  mono:
    fontFamily: JetBrains Mono
    fontSize: 13px
    fontWeight: '400'
    lineHeight: 20px
rounded:
  sm: 6px
  md: 9px
  DEFAULT: 12px
  xl: 18px
  feature: 24px
  control: 9999px
spacing:
  unit: 4px
---

# Design System: Reelix — Marquee (night theme)

Source: `themes/marquee/theme.css`, `packages/web/src/styles/global.css`, `docs/ui-themes.md`. Marquee is Reelix's default theme and the one the app shows when nothing is chosen.

## 1. Visual Theme & Atmosphere

A darkened cinema a moment before the film: a warm near-black room, amber light from the marquee, and a faint blue projector spill falling from the top-left corner. Surfaces are not boxes on a grey page; they are slightly lighter, slightly warmer glass held up in that dark, with soft blur and deep shadow. Every neutral leans warm (brown-blacks, parchment text), never blue-grey.

The interface is a media copilot: a chat with an agent, posters, libraries and downloads. Titles get a confident serif (Fraunces) that feels like a film poster; everything you operate is set in Inter. Controls are pills. The single accent — amber — is reserved for the main action, the active nav item, focus rings and ratings, so it always means "here".

## 2. Color Palette & Roles

### Primary Foundation
- **Projection-Room Black** `#0c0a08` — page background, browser theme colour.
- **Lobby Brown** `#15120e` — cards (as a translucent warm gradient, `rgb(255 240 220 / 5.5% → 1.5%)` over the background).
- **Velvet Brown** `#1a1611` — popovers and menus.
- **Raised Walnut** `rgb(30 25 19 / 92%)` — things that float: the composer, the agent's question.
- **Sidebar Glass** `rgb(16 13 10 / 82%)` with 18px backdrop blur — sidebar, dock, sheets.
- **Faint Warm Veil** `rgb(255 240 220 / 3.5%)`, hover `7%` — list-row surfaces; the same 7% is used for hairlines.
- **Well** `rgb(0 0 0 / 35%)` — recessed areas (code, inputs groups).

### Accent & Interactive
- **Marquee Amber** `#f2b84b` — primary buttons, active navigation pill, focus ring, star ratings. Text on it is **Burnt Umber** `#1a1208`.
- **Amber Glow** `0 0 24px rgb(242 184 75 / 25%)` — hover halo on primary buttons.
- **Tobacco** `#2a2219` — secondary buttons, ghost hover, the owner's own chat bubble.

### Typography & Text Hierarchy
- **Parchment** `#efe7dc` — all primary text.
- **Dusty Linen** `#a89c8c` — secondary text, captions, metadata.
- **Lamp White** `#fff7ec` — text on hover/accent fills.

### Functional States
- **Sage Green** `#8fd18b` — success, filed, complete.
- **Saffron** `#f5a524` — warning, wanted, needs attention.
- **Projector Blue** `#7cc4e0` — info, finished.
- **Coral Ember** `#ff8a73` on **Oxblood** `#4a1d16` — destructive actions and errors.

## 3. Typography Rules

### Hierarchy & Weights
- **Display** — Fraunces Variable, weight 700, tracking −0.01em. Screen titles (~30–36px), title names on cards and lists (~20px). Noto Serif / Noto Serif SC fill in for Cyrillic and Chinese.
- **UI** — Inter Variable with `cv11, ss01` features, 14px body, 12px labels and badges, medium (500) for buttons. Noto Sans SC for Chinese.
- **Prose** (the agent's replies) — Inter, 15px, line-height 1.75: airy, readable long answers.
- **Mono** — JetBrains Mono for ids, hashes, paths.

### Spacing Principles
Display type sits tight (line-height ~1.1); body text breathes (1.5; prose 1.75). Badges and metadata are small and muted rather than bold.

## 4. Component Stylings

### Buttons
Fully rounded pills (`9999px`). Heights 40px (default), 36px (small), 44px (large), all 44px on touch screens; 16px horizontal padding. Primary: amber fill, umber text, subtle shadow, amber glow on hover. Outline: 1px warm border `#776a5b`, transparent. Ghost: no chrome until hover (Tobacco). Destructive: Oxblood fill, Coral text. 200ms transitions; focus = 2px amber ring with offset.

### Cards & Containers
12px radius. Warm translucent gradient fill, 1px border at 7% warm white, long soft shadow `0 10px 40px rgb(0 0 0 / 35%)`. The featured title in a conversation is a larger card with a 24px radius.

### Navigation
Left sidebar of glass (blur 18px) with icon + label rows; the active item is an amber pill with umber text. On phones: a bottom bar with a "More" sheet.

### Inputs & Forms
40px height, pill-or-rounded (control radius), 1px `#776a5b` border, transparent on the dark page, amber focus ring. Help text in Dusty Linen at 12px.

### Chat
The owner's message is a Tobacco bubble with an asymmetric radius (`1.1rem 1.1rem 0.3rem 1.1rem`). The agent's reply is not in a bubble — it is plain prose on the page, with tool results as cards.

### Posters
2:3 posters with medium radius; title name below in Fraunces. Ratings in amber.

## 5. Layout Principles

### Grid & Structure
Sidebar + main column. Content columns max ~64rem (`max-w-5xl`) for lists, wider grids for posters. Tailwind breakpoints (sm 640, md 768, lg 1024, xl 1280).

### Whitespace Strategy
4px base unit; list rows 16px vertical padding with hairline dividers; sections separated by 24–32px.

### Alignment & Visual Balance
Left-aligned throughout. Screen header: display title left, actions right, a toolbar (tabs, search) below.

### Responsive Behavior & Touch
Mobile-first. Below `sm`, action buttons collapse to icons (with accessible labels), posters in lists hide, navigation moves to the bottom bar. On touch screens buttons and targets are at least 44px. Field borders and off switches reach 3:1 against the dark.

### Background light
The page carries an ambient backdrop: a teal-blue radial wash `rgb(70 140 170 / 28%)` from top-left and an amber wash `rgb(242 184 75 / 12%)` from top-right, both fading out within the first screen.

## 6. Design System Notes for Stitch Generation

### Language to Use
"Warm cinematic dark UI", "near-black brown background", "amber accent", "frosted warm glass panels", "pill-shaped buttons", "serif display titles like a film poster", "soft projector light from the top-left".

### Color References
Background Projection-Room Black `#0c0a08`; text Parchment `#efe7dc`; muted Dusty Linen `#a89c8c`; accent Marquee Amber `#f2b84b`; secondary Tobacco `#2a2219`; success `#8fd18b`, warning `#f5a524`, info `#7cc4e0`, error `#ff8a73`.

### Component Prompts
- "A media-library screen on a warm near-black background with a faint blue light from the top-left: Fraunces serif title 'Library', amber pill button 'Add', a grid of 2:3 movie posters with serif names below and amber star ratings."
- "A chat with a media agent: the user's message in a dark brown rounded bubble on the right, the agent's answer as plain airy Inter prose, a frosted glass composer floating at the bottom with an amber send button."
- "A list of followed TV shows: each row has a small poster, a serif show name, small coloured badges (green Active, amber Season 3), muted metadata, and rows of tiny numbered episode chips coloured green/amber/grey."

### Incremental Iteration
Keep exactly one amber thing per region. Prefer translucency and blur over flat grey fills. Never use cool grey or pure black/white.
