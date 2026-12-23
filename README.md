## Prerequisites

- [Node.js](https://nodejs.org/) >= 22 (also passed to `yt-dlp` via `--js-runtimes` to solve YouTube JS challenges)
- [`ffmpeg`](https://ffmpeg.org/) & `ffprobe` installed and available in `PATH`
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) (up-to-date release with EJS / `--js-runtimes` support) installed and available in `PATH`

## Overview

`yt-music-export` downloads music from YouTube (`bestaudio`), applies a **dynamic lossless-relative-to-source** audio strategy into `.m4a` (best quality in `raw/`, compact version in `320k/`), and enriches tags + embedded cover artwork (`1000x1000bb.jpg` from iTunes, with Spotify fallback) for **iTunes Match** synchronization.

### Audio Output Strategy

| Source codec (`ffprobe`)         | `raw/<name>.m4a`                           | `320k/<name>.m4a`                                             |
| -------------------------------- | ------------------------------------------ | ------------------------------------------------------------- |
| `aac`                            | Remux (`-c:a copy`)                        | Same file, not re-encoded (its bitrate can be below 320 kbps) |
| `alac`                           | Remux (`-c:a copy`)                        | AAC 320 kbps                                                  |
| Other (`opus`, `vorbis`, `mp3`…) | ALAC 16-bit (`-c:a alac -sample_fmt s16p`) | AAC 320 kbps                                                  |

- The file in `raw/` never introduces additional lossy encoding.
- Both files share the same name (collisions increment both, e.g. `Title (1).m4a`), metadata tags and embedded cover artwork.
- Videos (`--video`, `--videoOnly`) are written directly in the output folder.
- Existing files are never overwritten.

### Behaviour notes

- **Background work**: you answer the menus one track after the other while the previous tracks are downloaded and encoded, 3 at a time (`--jobs`). The first searches of the next 3 tracks are prepared in advance. Finished tracks are listed between two menus. If a background track needs an answer, it is asked after the menus of the current track.
- Albums and playlists are written to a subfolder (`Artist - Album`, or the playlist name) of `raw/` and `320k/`. Unavailable or local tracks are reported as `skipped`, and one failing track does not stop the batch.
- Spotify albums require API credentials. Playlists can fall back to the public embed page (about 100 tracks, no ISRC).
- Within an album, the same iTunes edition is preferred for every track.
- If an Apple Music ID lookup returns nothing, the URL slug is searched; `--auto` never substitutes a different ID.
- Duration differences are shown as candidate minus reference (`+6.0s` = longer). Above 2.5 s, a choice is marked `[!]` and listed after the others. Above 1 s, you are asked before the download (from the duration announced by YouTube) whether to keep the video, search iTunes again with its duration as reference, pick another video, or skip the track. `ffprobe` checks the downloaded file, and you are asked again only about something new: a mismatch YouTube did not announce, or a file more than 1 s away from the duration you accepted. `--auto` only warns.
- **[Cover]** in the iTunes menu keeps the original metadata and takes only the cover of an Apple Music / iTunes or Spotify track or album, given its URL or ID (all digits: iTunes, otherwise a Spotify track).
- **Match estimate**: iTunes, Spotify and YouTube choices end with the duration difference and a 0-100% estimate, e.g. `4:08 (+0.3s vs. Spotify entry) - 98%`. It combines title (50), artist (30) and duration (20); `n/a` means nothing could be compared. Similarity is Sørensen-Dice on letter pairs, and a version word on one side only (live, remix, karaoke…) lowers it. Clearly wrong entries are listed last, and `--auto` rejects them and keeps the original metadata. The thresholds are at the top of `src/helpers/matchHelper.js`.
- Ctrl+C or Esc in a prompt stops the questions: the tracks already decided are still exported, the remaining ones are reported as skipped. Use `[Pass]` to skip one track.
- Rate limits and server errors from iTunes and Spotify are retried twice.
- The final summary splits tracks into `succeeded`, `partial` (an expected file is missing), `skipped` and `failed`.

Optional environment variables:

- `ITUNES_COUNTRY`: iTunes Storefront country code (default: `'FR'`)
- `SPOTIFY_MARKET`: Spotify market country code (defaults to `ITUNES_COUNTRY` / `'FR'`)
- `OUTPUT_DIR`: Default destination folder (defaults to `D:\Downloads`)

## Spotify Secret (Required for Spotify inputs & Spotify ISRC fallback)

Add `./src/services/spotify.secret.js` (CommonJS):

```js
module.exports = {
  clientId: '<YOUR_CLIENT_ID>',
  clientSecret: '<YOUR_CLIENT_SECRET>',
};
```

## Install & test

```bash
npm install
npm test      # unit + integration tests (integration needs ffmpeg/ffprobe)
npm run lint
```

## Run

### Option 1: CLI arguments

Auto-detect provider and resource type from any supported URL via `--url`:

```bash
# Spotify track, album, or playlist
node ./src/index.js --url "https://open.spotify.com/track/2WdHjnrOlz8abkjlSEjMgC"
node ./src/index.js --url "https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH" --auto
node ./src/index.js --url "https://open.spotify.com/playlist/3oFFKzH5Ce19VzgU3SlEQW" --auto

# Apple Music / iTunes track or album
node ./src/index.js --url "https://music.apple.com/fr/song/set-me-free-hangin-on/6833042676"
node ./src/index.js --url "https://music.apple.com/fr/album/set-me-free-hangin-on-single/6833042675"

# YouTube video
node ./src/index.js --url "https://www.youtube.com/watch?v=iGd8YFtWvEE"
```

Or specify provider + explicit identifier:

```bash
node ./src/index.js --spotify --trackId "2WdHjnrOlz8abkjlSEjMgC"
node ./src/index.js --spotify --albumId "1twfdonAF1DI9JgJNBzkQH" --auto
node ./src/index.js --spotify --playlistId "3oFFKzH5Ce19VzgU3SlEQW" --auto
node ./src/index.js --apple --trackId "6833042676"
node ./src/index.js --apple --albumId "6833042675"
node ./src/index.js --youtube --videoId "iGd8YFtWvEE" --artist "Artist" --title "Title"
```

Accepted CLI flags:

- `--url <url>`: Auto-detect provider and resource type (`track`, `album`, `playlist`, `video`)
- `--file <path>`: Batch input, one URL or prefixed ID per line (see below)
- `--spotify`, `--apple`, `--youtube`: Explicit input provider
- `--trackId <id>` (`--spotify` / `--apple`), `--albumId <id>` (`--spotify` / `--apple`), `--playlistId <id>` (`--spotify`), `--videoId <id>` (`--youtube`)
- `--video`: Keep `.mp4` video alongside tagged `.m4a` (music tags applied to `.m4a` only)
- `--videoOnly`: Keep only `.mp4` video (no `.m4a` conversion or tagging)
- `--output <dir>`: Output folder (defaults to `OUTPUT_DIR` env var or `D:\Downloads`)
- `--auto`: Auto-select top-ranked candidates without interactive prompts
- `--jobs <n>`: Tracks downloaded and encoded at the same time, 1 to 8 (default 3)
- `--force`: With `--file`, export again the tracks already exported
- `--artist <name>`, `--title <name>`, `--album <name>`: Manual metadata overrides
- `--help`: Display help

All other parameters or invalid provider/identifier combinations are rejected.

### Batch file (`--file`)

Process a list mixing Spotify, Apple Music / iTunes and YouTube entries:

```bash
node ./src/index.js --file "examples/mixed.txt" --auto
```

One entry per line, UTF-8. Blank lines and lines starting with `#` or `//` are ignored. See [examples/mixed.txt](examples/mixed.txt).

| Provider             | Accepted forms                                                                                                                 | Resource types               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| Spotify              | `open.spotify.com/{track,album,playlist}/<id>` URL, `spotify:<type>:<id>`                                                      | `track`, `album`, `playlist` |
| YouTube              | `youtube.com/watch?v=`, `youtu.be/<id>`, `music.youtube.com/...`, `youtube.com/shorts/<id>` URL, `youtube:<id>`                | `video`                      |
| Apple Music / iTunes | `music.apple.com` and `itunes.apple.com` song or album URL (`?i=<trackId>` is a track), `apple:track:<id>`, `apple:album:<id>` | `track`, `album`             |

- URLs need their `https://`.
- **Bare IDs are rejected** (`ambiguous_identifier`): in a mixed list they do not say which provider or type is meant, so use a prefix.
- Other rejection reasons: `invalid_url`, `unsupported_provider`, `unsupported_resource` (YouTube playlist or channel, artist pages, Apple Music playlists).
- Every line is checked before anything is downloaded. Invalid lines are listed; you are asked once whether to continue, and `--auto` continues with a warning.
- Albums and playlists expand into their tracks when their line is reached, into the usual subfolder. A line that fails (network error, unavailable album...) does not stop the batch.
- **Duplicates** are processed once (`duplicate_of_line_<n>`), whether two lines name the same resource or the same track appears in several albums or playlists. The same song from two providers (a Spotify link and a YouTube link) is **not** detected and is exported twice.
- Without Spotify credentials, track and playlist lines use the limited public data (as with `--url`), and album lines fail with `spotify_credentials_missing`.
- `--video`, `--videoOnly`, `--output`, `--jobs` and `--auto` apply to every track. `--file` cannot be combined with another input or with `--artist`, `--title` or `--album`.
- The final summary adds line counts and the failed and skipped lines with their line numbers.
- **Re-running** a file skips the tracks already exported to the same output folder and mode, so an interrupted run resumes where it stopped. They are listed in `.yt-music-export.json` in the output folder. A track is exported again if one of its files was deleted or renamed (moving it between the output folder, `raw/` and `320k/` is fine), or with `--force`.

### Option 2: `./src/info.json` (no-argument fallback)

When invoked with no CLI parameters (`npm start`), `./src/info.json` is used if present:

```json
{
  "url": "",
  "spotify": false,
  "youtube": false,
  "apple": false,
  "trackId": "",
  "albumId": "",
  "playlistId": "",
  "videoId": "",
  "file": "",
  "video": false,
  "videoOnly": false,
  "output": "",
  "auto": false,
  "jobs": 3,
  "force": false,
  "artist": "",
  "title": "",
  "album": ""
}
```
