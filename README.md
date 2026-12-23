## Prerequisites

- [Node.js](https://nodejs.org/) >= 20 (also passed to `yt-dlp` via `--js-runtimes` to solve YouTube JS challenges)
- [`ffmpeg`](https://ffmpeg.org/) & `ffprobe` installed and available in `PATH`
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) (up-to-date release with EJS / `--js-runtimes` support) installed and available in `PATH`

## Overview

`yt-music-export` downloads music from YouTube, converts audio to `.m4a`, and enriches tags + embedded cover artwork (`1000x1000bb.jpg` from iTunes, with Spotify fallback) for **iTunes Match** synchronization.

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
- `--spotify`, `--apple`, `--youtube`: Explicit input provider
- `--trackId <id>` (`--spotify` / `--apple`), `--albumId <id>` (`--spotify` / `--apple`), `--playlistId <id>` (`--spotify`), `--videoId <id>` (`--youtube`)
- `--video`: Keep `.mp4` video alongside tagged `.m4a` (music tags applied to `.m4a` only)
- `--videoOnly`: Keep only `.mp4` video (no `.m4a` conversion or tagging)
- `--output <dir>`: Output folder (defaults to `OUTPUT_DIR` env var or `D:\Downloads`)
- `--auto`: Auto-select top-ranked candidates without interactive prompts
- `--artist <name>`, `--title <name>`, `--album <name>`: Manual metadata overrides
- `--help`: Display help

All other parameters or invalid provider/identifier combinations are rejected.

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
  "video": false,
  "videoOnly": false,
  "output": "",
  "auto": false,
  "artist": "",
  "title": "",
  "album": ""
}
```
