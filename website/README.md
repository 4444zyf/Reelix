# The Reelix website

One static page that introduces Reelix, in the four languages (English at the root, `/zh`, `/fr`, `/ru`). It uses the product's own two themes and fonts, loads nothing from another site, and works without JavaScript.

```sh
npm run site:build                                # writes website/dist
python3 -m http.server -d website/dist 8080       # look at it: http://localhost:8080
```

`website/dist` is plain files: any static host can serve it. The live site, https://getreelix.pages.dev, is a direct-upload Cloudflare Pages project (`getreelix`, no Git connection).

### Publishing: checked, then deployed

`.github/workflows/website.yml` publishes it. Every pull request and every push to `main` that touches the site builds it and runs `website/check.ts` on the built pages, with no secrets. Only a push to `main` (a change the owner merged) goes on to deploy, and the deploy job uploads exactly the files that passed the check: it never runs the repository's code while it holds the Cloudflare token.

The check looks at what visitors would get, whatever source produced it, and fails on anything it does not expect, naming each problem:

- **Only the expected files**: the four `index.html` pages, `site.css`, `site.js`, `fonts/*.woff2`, `assets/**/*.png|webp` and `assets/video/*.mp4`, each with the right file signature and under a size cap. Anything else, such as a Cloudflare `_worker.js`, `_headers` or `_redirects`, fails the check.
- **Pages**: no scripts but those below; no `iframe`, `object`, `embed`, `form`, `base` or `meta http-equiv`; no `on…=` handlers; no `javascript:`, `data:` or `vbscript:` addresses; every link and resource either inside the site or on an allowed address (this repository on GitHub).
- **Stylesheet**: no `@import`, and `url()` only inside the site.
- **Scripts are pinned**: `site.js` and each inline script must match a SHA-256 listed in the check. A list of forbidden words can be dodged; a pinned hash cannot, so any change to what runs in a visitor's browser is a change to the check, reviewed by the owner.

What the check cannot judge is ordinary text: a misleading sentence still needs a reviewer's eyes. A change that needs a new script, address or kind of file changes the check in the same pull request, where the owner sees it: `.github/CODEOWNERS` makes the owner the reviewer of the workflow and the check.

By hand, the same steps: `npm run site:build && node website/check.ts && wrangler pages deploy website/dist --project-name getreelix --branch main`.

The workflow needs two repository secrets: `CLOUDFLARE_API_TOKEN` (a token limited to *Account → Cloudflare Pages → Edit*) and `CLOUDFLARE_ACCOUNT_ID`.

| Path | What |
| --- | --- |
| `build.ts` | Checks that every language has English's keys, then writes the pages and copies fonts and images. |
| `src/page.ts` | The page, as a function of one language's strings. |
| `src/site.css`, `src/site.js` | Styles (Marquee and Paper tokens) and behaviour (theme switch, tabs, copy, the conversation in the hero). |
| `locales/<lang>.json` | Every string on the page. A new string goes into all four. |
| `assets/brand/` | The Reelix mark (`reelix-icon.png`, the approved 1024 px master the app's icons are made from) and `social-preview.png` (1280 × 640), which is uploaded by hand in the GitHub repository's Settings → Social preview. |
| `assets/shots/<lang>/<theme>/` | Screenshots of the real web UI, one set per language and built-in theme; the page shows the set matching its own language and theme, and the project README uses the English ones. |
| `assets/video/` | The introduction film and its poster, shown under the hero. They are made in `video/` (its README says how) and copied here by `npm run site` there. The film is in English on every page, and each page says so. |
| `shots.ts` | Retakes one language's screenshots, in both themes, from a fresh demo (`scripts/demo.ts`); its header says how. Poster art is drawn by the script, because the demo's TMDB has no pictures. |

The conversation in the hero is an illustration written in HTML, and is labelled as one. The film's chat scene is drawn the same way; its other scenes, and the screens further down the page, are real.
