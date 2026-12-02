# The title page

Agreed 2026-12-01 from issue #18. A show's page is for watching, not for reading file paths; the files are still one click away for troubleshooting.

## Order of a show's page

1. Header: name, original name and year; Play, Find releases, Remove. Remove is offered only while the title has files in the library, since it works on those files.
2. Beside the poster: overview, ratings, kind, and the quiet actions (ask, fix the match, re-file, refresh ratings).
3. **Seasons and episodes**, the main part (below).
4. **Files on disk (N)**, folded. Its header warns when a file is missing on disk or a video file is not tied to an episode, so a problem is never hidden behind the fold.
5. Downloads, subtitles, following, notes and history, as before.

A film's page keeps its Play button and puts its files in the same folded **Files on disk** part.

## Seasons

- **Several seasons:** a strip of season posters (2:3) that scrolls sideways on a phone and wraps on a wide screen. Each shows the season's name, its year and how many of its episodes are in the library (`9 / 10`, a check when complete). Specials (season 0) come last. A season without its own poster shows the show's poster with the season's name over it, and the name is not repeated under the card (its line stays empty so the strip stays aligned).
- **One season:** no strip; a bar with the season's name, year and count.
- The chosen season is in the address (`?season=2`), so a link opens it. Without one, the page opens the latest season with something in the library, else the first season.
- Filters under the bar: **All**, **In library**, **Missing**.

## Episodes

One card per episode of the chosen season, from TMDB, with the episodes known from files added when TMDB does not list them.

- **Still** (16:9) through `/api/poster`. Without one: a tinted plate with the episode number. Over the still: only the Play button for an episode on disk (the same button as everywhere: remembered player, app picker). The number and runtime are in the text beside it, not repeated on the still.
- **Text:** `3. Name` (or `Episode 3`); air date, runtime, and `CC` when a subtitle file for that episode is in the library; the synopsis clamped to two lines, with **More** / **Less** when it is longer.
- **State, shown only when it is not the normal case:**
  - in the library: nothing extra;
  - **Downloading:** a follow grabbed it and it is not filed yet;
  - **Missing:** aired, not in the library; dimmed, with **Find releases**;
  - **Airs Jan 17:** not aired yet; dimmed;
  - **File missing:** the library has a record of the file but it is not on disk.
- Layout: a list (still left, text right) at every width, with a small still (7.5 rem) on a phone; two columns from 1536 px.

## Data

- `title.season { id, season }` returns the season's name, overview, poster, air date and episodes (`episode, name, overview, air_date, runtime, still_path`), in the owner's TMDB language.
- It is cached in the database (`tmdb_seasons`): for 12 hours while the season is airing or aired in the last 60 days, for 30 days after that. When TMDB cannot be reached the last copy is used, however old.
- The seasons kept with a title (`seasons_json`) also keep each season's poster and overview; titles saved earlier fall back to the show's poster until their next refresh.
- Without TMDB (no key, offline, or a local-only title) the page builds the seasons and episodes from the files, with the number plates.

## Not now

- **Watched marks** from the media server: the Jellyfin plugin can read them, but no operation brings them to the page yet. Reserved: a check on the still, and **Unwatched** as a filter.
- A per-episode menu with its file paths and removal: the folded files part and Remove (which takes a season and episodes) cover it.
