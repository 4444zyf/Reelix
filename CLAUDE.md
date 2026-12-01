# Reelix: rules for anyone changing this code

## Keep the code clean: no dead code

This is a hard restriction, not a preference.

- When a change makes code unused, delete it in the same change: functions, exports, types, parameters, config keys, locale strings, routes, tests of removed behaviour, files.
- When code moves, the old path goes. No compatibility shims, no re-exports "for now", no parallel old and new versions, no flags that keep the old behaviour alive.
- No commented-out code, no `_unused` renames, no "removed" markers, no placeholder stubs for features that are not being built now.
- Do not add options, parameters or abstractions that nothing uses yet. A design may reserve a *name* in a document; code is written when the first user of it is written.
- Before finishing, check what your change orphaned: run `npm run typecheck` and search for the names you stopped using.
- Deleting dead code is always in scope. If you find some while working nearby, remove it and say so; if you are not sure it is dead, say that instead of leaving or deleting it silently.

## Other standing rules

- **Docs first.** A design is written into `docs/` and agreed before it is coded. When code changes a documented behaviour, the document changes with it.
- **Four languages.** Every user-visible string exists in en, zh, fr and ru (`docs/i18n.md`).
- **No code from `references/MoviePilot*`.** It is GPL-3.0: read for ideas only.
- **Secrets** go through the secret field or `secrets.yaml`; never print them, log them or put them in a document.
- **README, skills, website and screenshots follow the code.** Before a commit or push, check `README.md`, `.claude/skills/` and `skills/`, `website/` (four languages) and the screenshots in `website/assets/shots` against the change, and retake the screenshots when a captured screen changed. In Claude Code a hook (`.claude/hooks/docs-sync.sh`) blocks `git commit` and `git push` until this is done; run `bash .claude/hooks/docs-sync.sh ack` only after checking.
- **Checks before calling work done:** `npm run typecheck` and `npm test`.

## Designing a screen with Stitch

Mock-ups of a new or redesigned screen are made in Google Stitch, not by hand-writing HTML.

1. The design is written into `docs/` and agreed first, as always.
2. Generate the screen from that design in Stitch project **Reelix** (`16721641023135393096`) with both design systems, *Reelix Marquee (night)* and *Reelix Paper (day)*, and a few variants. Use the Stitch MCP tools or the `stitch` CLI, with the `stitch::generate-design` skill.
3. The owner compares and adjusts the variants in Stitch and picks one.
4. Build the chosen design in our own components with theme tokens. Stitch's HTML is a reference only: never paste it into `packages/web`.
5. Screenshots for the README and website are still taken from the real app.

The themes' source of truth is `themes/*/theme.css`. When a theme changes, update `.stitch/<theme>/DESIGN.md` from it and update the Stitch design system after it, never the other way round.

Everything sent to Stitch goes to Google. Before each upload or generation, tell the owner what will be sent and wait for their yes. That covers prompts, design systems, screen captures and code.
