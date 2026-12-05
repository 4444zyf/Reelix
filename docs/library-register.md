# Registering existing library folders

Date: 2026-11-30
Status: **agreed** with the owner on 2026-11-30 (the full flow of [issue #12](https://github.com/4444zyf/Reelix/issues/12), not only the count fix). Built the same day (Implementation status, below).
Adds to design §5.4 (adopting) and [library-folders.md](library-folders.md).

## The problem

An owner who starts Reelix next to a Jellyfin library they already have sees **0 titles and 145 folders Reelix does not track**. The folders hold organised media, but nothing matches them to titles. The Library's button "Ask the agent to adopt them" promised something that did not exist: **Adopt existing downloads** (§5.4) works on the downloader's torrents and plans *new* links into the library; it never looks at the library folders themselves.

A related bug made it worse. Filing by hand without a download (`organise mode=apply` with `title_id` and `path`, no `hash`) recorded the files but not the title's folder (`titles.library_folder`). The Library counts a folder as tracked only when it is some title's `library_folder`, so the new folder was counted as untracked next to the old one (145 → 146).

## Filing by hand records the folder

`organise mode=apply` without a hash now records the folder it filed into as the title's `library_folder`, as filing a download always did:

- the folder is the title folder of the plan's first video (or the disc folder), worked out the same way for both paths;
- when the title has no folder yet, or already has this one, it is set;
- when the title already has a **different** folder, nothing is overwritten: the result says so (`folder_conflict`), names both folders, and the agent tells the owner. Two folders for one title is a duplicate the owner settles (remove one with `library.remove`, or keep both).

Filing a download (`markFiled`) is unchanged: it sets the folder of what it filed.

New filing for a title that has a folder goes **into that folder** under its existing name, not into a new `Name (Year) [tmdbid-N]` folder next to it. This is what library-folders.md step 1 already promised ("new episodes of a show go where the show already is"); it now holds for the folder's name too, which matters for registered folders whose names Reelix did not choose.

## The flow: Register existing library folders

Shaped like adopting existing downloads: code identifies everything it can, the owner approves one review table, the agent takes the uncertain rest in chat. **It never touches the disk**: no link, no move, no rename, no new folder, no change to any torrent. It writes only Reelix's own records.

### 1. Scan (`library.register.scan`)

The rows are the folders the Library lists as untracked (`library.list`'s `untracked_folders`): each folder directly inside a library folder that is no title's `library_folder`. For each, the first source that gives an answer identifies it:

1. **The media server.** When one is connected (`reelix:media.server@1`, Jellyfin), its items are read once per scan with their provider ids and paths (`ServerItem.path`, new and optional, as the server names it; mapped back through `path_maps.media_servers.<id>`). An item whose path is the folder or inside it names the title: its TMDB id, else its IMDb id found in TMDB.
2. **A `.nfo` file** directly in the folder (`movie.nfo`, `tvshow.nfo`, or any `*.nfo`), Kodi/Jellyfin style: `<uniqueid type="tmdb">`, `<tmdbid>`, then `<uniqueid type="imdb">`, `<imdbid>`, or an IMDb id in `<id>`. `<tvshow>` or `tvshow.nfo` means a show.
3. **A tag in the folder name**: `[tmdbid-123]`, `[tmdb-123]`, `{tmdb-123}`, `{tmdbid-123}`, then `[imdbid-tt…]`, `{imdb-tt…}`.
4. **Name and year** from the folder name (`Name (2010)`), searched on TMDB; accepted only on an exact name with the year agreeing, as `title.find` does. Otherwise the row keeps the candidates for review.

When the media server is connected but does not answer, the scan says so (`note`) and goes on with the other sources. A TMDB id without a kind takes it from the library folder's type: a folder in `library.movies` is a film, in `library.shows` or `library.anime` a show.

Then code lists the folder's **playable files**, the ones Reelix records:
- a film: every video outside extras folders and not a sample; a ` - label` after the folder's name is the version;
- a disc structure (`BDMV`, `VIDEO_TS`): the folder itself, as a disc;
- a show: every episode file, with its season and episodes from the file name, else the season from its folder (`Season 01`). A file whose episode cannot be read is listed as a problem and not registered.

Subtitles, extras and other files stay unrecorded, as they are; nothing about them changes.

**A row is confident** when an id or an exact name and year identified it, the title's kind fits the folder's type, it has at least one playable file, nothing is a problem, and there is no conflict.

### Conflicts

Checked at scan **and again at apply, before any record changes**. A row with a conflict is never applied:

- the title already has a different `library_folder` (including the canonical folder a previous filing made, the case of issue #12);
- the title already has recorded video files outside this folder;
- a file in the folder is already recorded for another title;
- two rows of one scan are the same title (both are marked, and neither is applied until one is settled with another title, or the duplicate folder is gone and the folders are scanned again).

The conflict names the other folder or title, so the owner or the agent can decide: remove the duplicate, or leave the folder untracked.

### 2. Review

`library.register.scan` (from the Library or the agent) puts one **Inbox plan** in the Inbox, like adoption: "Register 145 existing library folders: 120 can be registered now; 25 need a decision", with the options **Approve all confident** and **Review in chat** (only **Review in chat** when no row is confident). Approving registers the confident rows; reviewing opens a chat thread where the agent goes through the uncertain rows with the owner.

The web app has the review table at `/library/register`, opened from the Library's untracked-folders box: the same screen as adoption, with the confident rows ticked, each row's folder, title, how it was identified (`how`: `media_server`, `nfo`, `tag`, `name_year`, or `settled` for a title set by hand), its files, problems and conflict, "Set title" for an uncertain row, and "Ask" to take a row to chat. The Library's untracked-folders box links there ("Match and register them"), instead of asking the agent to "adopt" them.

The agent settles a row with `library.register.set { n, title_id }`: the files are listed again for that title and the conflicts checked.

### 3. Apply (`library.register.apply`)

For each approved row with a title, files and no conflict, in one database transaction:
- each playable file is recorded for the title at its own path (`files`: `dest` = the path, no `source`, no download, `linked = 0`), with its episodes and version;
- the folder becomes the title's `library_folder`.

**Safe to repeat**: a file already recorded for the title is left as it is, the folder already being the title's is no change, and a row already applied is skipped. Once applied, the folder is tracked, so the next scan does not list it.

Registered files are ordinary files to Reelix (`linked = 0`): removing them from the library moves them to the 14-day trash (§5.8), never deletes them outright, since Reelix cannot know whether another copy exists.

## Operations

| Operation | Effect | Does |
| --- | --- | --- |
| `library.register.scan { limit?, notify? }` | write | Scan the untracked folders; Inbox plan unless `notify: false` |
| `library.register.show { id? }` | read | The last scan, or one by id |
| `library.register.set { n, title_id, id? }` | write | Settle a row's title |
| `library.register.apply { rows?, all_confident?, id? }` | write | Register approved rows |

All four are available to the agent through its `reelix` tool, as the `adopt.*` operations are; the skill `library-folders` says when to use them. The Inbox item carries `payload.registerScan`; like an adoption item, only the owner answers it.

## Not part of this

- Renaming or moving a registered folder into Reelix's naming. A registered folder keeps its name for good; new files for the title go into it (above).
- Registering subtitles, extras or audio files.
- Folders deeper than one level inside a library folder (a category folder holding title folders is one library folder in the settings; see library-folders.md).
- Linking registered files back to a torrent that seeds them.

## Implementation status (2026-11-30)

Built:
- `core/library-register.ts`: scan, identification (media server, `.nfo`, folder tags, name and year), playable files, conflicts, set, apply, the four operations and the Inbox plan. `core/media-server.ts`: `ourServerPath`. `core/organiser.ts`: `titleFolderOf(plan)` (shared with `markFiled`), `recordTitleFolder` (no overwrite), `inExtrasFolder`, and new filing into the title's existing folder. `ops/media.ts`: `organise` without a hash records the folder and reports `folder_conflict`.
- `reelix:media.server@1`: optional `ServerItem.path`; the `jellyfin` plugin fills it (`Fields=ProviderIds,Path`).
- Server: the Inbox answer for `registerScan`, as for `adoptScan`.
- Web: `/library/register` shares the adoption screen; the Library's untracked box links to it.
- Skill `library-folders`: a section on registering an existing library.

Tested (`packages/core/test/library-register.test.ts`): an organised film and show registered in place with the disk unchanged (names, inodes, times); a repeated registration adds nothing; manual filing without a hash leaves only the original unregistered folder untracked, and that folder then shows as a conflict; a title already in another folder is a conflict at scan and at apply, with no record changed; identification by Jellyfin's paths, `.nfo` and name and year.

Not yet seen in practice: a real Jellyfin library of a hundred folders and more.
