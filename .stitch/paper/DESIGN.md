---
name: Reelix Paper (day)
colors:
  background: '#f5f1ea'
  on-background: '#1d1b18'
  surface: '#f5f1ea'
  surface-container-lowest: '#fffdf9'
  surface-container-low: '#efeadf'
  surface-container: '#ece6dc'
  surface-container-high: '#ebe5da'
  on-surface: '#1d1b18'
  on-surface-variant: '#6b645a'
  surface-variant: '#ece6dc'
  outline: '#8f8676'
  outline-variant: '#ddd6c9'
  primary: '#a83420'
  on-primary: '#fffdf9'
  secondary: '#ebe5da'
  on-secondary: '#1d1b18'
  tertiary: '#245a78'
  on-tertiary: '#fffdf9'
  error: '#a3271a'
  on-error: '#fffdf9'
  error-container: '#f6dcd5'
  on-error-container: '#a3271a'
  success: '#1f5c33'
  warning: '#7a4806'
  info: '#245a78'
  rating: '#845510'
typography:
  display-lg:
    fontFamily: Newsreader
    fontSize: 36px
    fontWeight: '600'
    lineHeight: 40px
    letterSpacing: -0.015em
  headline-md:
    fontFamily: Newsreader
    fontSize: 20px
    fontWeight: '600'
    lineHeight: 28px
    letterSpacing: -0.015em
  body-base:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '400'
    lineHeight: 20px
    letterSpacing: '0'
  prose:
    fontFamily: Newsreader
    fontSize: 17px
    fontWeight: '400'
    lineHeight: 29px
    letterSpacing: '0'
  quote:
    fontFamily: Newsreader
    fontSize: 20px
    fontWeight: '400'
    lineHeight: 27px
    fontStyle: italic
  label-sm:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '500'
    lineHeight: 16px
  mono:
    fontFamily: JetBrains Mono
    fontSize: 13px
    fontWeight: '400'
    lineHeight: 20px
rounded:
  sm: 2px
  md: 3px
  DEFAULT: 4px
  xl: 6px
  feature: 0px
  control: 2px
spacing:
  unit: 4px
---

# Design System: Reelix — Paper (day theme)

Source: `themes/paper/theme.css`, `packages/web/src/styles/global.css`, `docs/ui-themes.md`. Paper is Reelix's light alternative to Marquee; same layout and components, different voice.

## 1. Visual Theme & Atmosphere

A well-set weekend newspaper's culture section. Warm off-white paper, ink-black type, generous serif reading text, and one vermilion accent used like a red pencil. Nothing glows, nothing floats on glass: surfaces are sheets of slightly brighter paper with hairline rules, and depth comes from typography and rules rather than shadow.

The app is a media copilot (chat with an agent, posters, library, downloads). In Paper, the owner's own message becomes a pull-quote — large italic serif between vermilion quotation marks — and the agent answers in serif prose, so a conversation reads like an interview. The featured title is set between a heavy ink rule above and a hairline below, like a column head.

## 2. Color Palette & Roles

### Primary Foundation
- **Newsprint Cream** `#f5f1ea` — page background, sidebar, browser theme colour (no blur, flat).
- **Fresh Sheet** `#fffdf9` — cards, popovers, raised elements.
- **Pressed Linen** `#efeadf` — wells (recessed areas).
- **Faint Ink Wash** `rgb(60 45 25 / 3.5%)`, hover `7%` — list-row surfaces.
- **Hairline Rule** `#e6e0d5` — dividers; card borders `#e3ddd2`; control borders `#8f8676`.

### Accent & Interactive
- **Vermilion** `#a83420` — primary buttons, quotation marks, links. Text on it: Fresh Sheet.
- **Ink focus** `#1d1b18` — the focus ring is ink, not red.
- **Oat** `#ebe5da` — secondary buttons and ghost hover.
- Active navigation is not a fill: transparent with ink text (weight and position mark it).

### Typography & Text Hierarchy
- **Printer's Ink** `#1d1b18` — primary text.
- **Graphite Brown** `#6b645a` — secondary text, captions, metadata.
- **Faded Ink** `#4a443c` — the owner's quoted message.

### Functional States
- **Forest Green** `#1f5c33` — success, filed.
- **Ochre** `#7a4806` — warning, wanted.
- **Harbour Blue** `#245a78` — info, finished.
- **Brick** `#a3271a` on **Blush** `#f6dcd5` — destructive and errors.
- **Mustard** `#845510` — star ratings.

## 3. Typography Rules

### Hierarchy & Weights
- **Display** — Newsreader Variable, weight 600, tracking −0.015em. Screen titles ~30–36px; title names ~20px. Noto Serif / Noto Serif SC cover Russian and Chinese.
- **Prose** — Newsreader, 17px, line-height 1.7: the agent's answers read like an article.
- **Quote** — the owner's message: Newsreader italic 20px, line-height 1.35, wrapped in vermilion “ ”.
- **UI** — Inter Variable (cv11, ss01) for controls, labels, badges, metadata at 12–14px.
- **Mono** — JetBrains Mono for ids and paths.

### Spacing Principles
Serif text gets room (1.7 leading); UI chrome stays compact and small so the reading type dominates.

## 4. Component Stylings

### Buttons
Nearly square corners (2px). Heights 40/36/44px (44px on touch screens), 16px horizontal padding, Inter medium 14px. Primary: vermilion fill, cream text, a soft red shadow `0 6px 20px rgb(168 52 32 / 25%)` on hover. Outline: 1px `#8f8676` border. Ghost: Oat on hover. Destructive: Blush fill, Brick text. Focus: 2px ink ring with offset.

### Cards & Containers
4px radius, Fresh Sheet fill, 1px `#e3ddd2` border, almost no shadow (`0 1px 0` hairline). Floating elements (composer, menus): `0 10px 30px rgb(60 40 20 / 8%)`.

### Featured title
No card at all: transparent, a 2px ink rule on top and a 1px hairline below, square corners — a newspaper section head.

### Navigation
Flat cream sidebar separated by a hairline; icon + label rows; active item is plain ink with no pill. Phones: bottom bar with a "More" sheet.

### Inputs & Forms
40px, 2px radius, 1px `#8f8676` border on paper, ink focus ring. Help text 12px Graphite Brown.

### Chat
Owner: italic serif pull-quote with vermilion quotation marks, no bubble. Agent: serif prose, tool results in Fresh Sheet cards.

### Posters
2:3 posters with small (3px) radius; serif name beneath; mustard stars.

## 5. Layout Principles

### Grid & Structure
Sidebar + main column; lists max ~64rem, poster grids wider. Breakpoints sm 640, md 768, lg 1024, xl 1280.

### Whitespace Strategy
4px base unit; rows separated by hairline rules with 16px vertical padding; 24–32px between sections.

### Alignment & Visual Balance
Left-aligned, columnar, like a page layout. Screen header: serif title left, actions right, toolbar (tabs, search) below.

### Responsive Behavior & Touch
Mobile-first; on phones actions become icons, list posters hide, navigation moves to a bottom bar. On touch screens buttons and targets are at least 44px. Small coloured text (badges, counts) reaches 4.5:1 on paper, cards and its own tint; field borders reach 3:1.

### Background
Flat paper; no ambient light, no gradients, no blur.

## 6. Design System Notes for Stitch Generation

### Language to Use
"Light editorial newspaper UI", "warm off-white paper", "ink-black serif headlines (Newsreader)", "single vermilion accent", "hairline rules instead of shadows", "nearly square corners", "pull-quote".

### Color References
Background Newsprint Cream `#f5f1ea`; cards Fresh Sheet `#fffdf9`; text Printer's Ink `#1d1b18`; muted Graphite Brown `#6b645a`; accent Vermilion `#a83420`; success `#1f5c33`, warning `#7a4806`, info `#245a78`, error `#a3271a`.

### Component Prompts
- "A media-library screen on warm off-white paper: large Newsreader serif title 'Library', a small square-cornered vermilion button 'Add', a grid of 2:3 posters with serif names and mustard stars, hairline rules between sections."
- "A chat with a media agent styled like a magazine interview: the user's message as a large italic serif pull-quote with red quotation marks, the agent's reply as serif body text, a flat white composer card with a thin border."
- "A list of followed TV shows separated by hairline rules: small poster, serif show name, small badges (green Active, ochre Season 3), muted Inter metadata, rows of tiny numbered episode chips in green, ochre outline and grey."

### Incremental Iteration
Use rules and type, not shadows or fills, to create hierarchy. Vermilion appears once per region. No rounded pills, no gradients, no glass.
