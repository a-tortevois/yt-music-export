## Prerequisites

- [Node.js](https://nodejs.org/) >= 20 (also passed to `yt-dlp` via `--js-runtimes` to solve YouTube JS challenges)
- [`ffmpeg`](https://ffmpeg.org/) & `ffprobe` installed and available in `PATH`
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) (up-to-date release with EJS / `--js-runtimes` support) installed and available in `PATH`

## Metadata Providers (`itunes` by default, or `spotify`)

By default, `yt-music-export` uses the public **iTunes Search API** (`--provider itunes`, no API key required) to align track tags and cover artwork with the Apple Music / iTunes Store catalog and maximize **iTunes Match** / iCloud Music Library matching.

Optional environment variables:

- `METADATA_PROVIDER`: `'itunes'` (default) or `'spotify'`
- `ITUNES_COUNTRY`: iTunes Storefront country code (default: `'FR'`)

## Spotify Secret (Optional, only if using `--provider spotify`)

Add the file `./src/services/spotify.secret.js` (CommonJS):

```js
module.exports = {
  clientId: '<YOUR_CLIENT_ID>',
  clientSecret: '<YOUR_CLIENT_SECRET>',
};
```

## Run

### Option 1: CLI arguments

With YouTube URL only (artist & title are auto-detected via YouTube oEmbed + `yt-dlp` metadata):

```bash
node ./src/index.js "https://www.youtube.com/watch?v=F_PdrnSzM5U"
```

Or starting from a Spotify track ID or URL (reads Spotify metadata + ISRC, finds matching YouTube _Art Tracks_, downloads audio, and tags via iTunes/Spotify):

```bash
node ./src/index.js --spotify-track-id "2FO5Lkf564sF2vUzUqgmnU"
# or --spotifyTrackId=... / --spotify-url=... or positional Spotify track ID / URL / spotify:track:... URI
```

Or with explicit metadata:

```bash
node ./src/index.js --youtube-video-id "F_PdrnSzM5U" --artist "Artist" --title "Title"
# or --youtubeVideoId=... / --url "https://www.youtube.com/watch?v=F_PdrnSzM5U"
```

Optional flags:

- `--youtube-video-id` / `--youtubeVideoId` (YouTube video ID or URL; legacy `--videoId` / `--url` also supported)
- `--spotify-track-id` / `--spotifyTrackId` (resolve track metadata & ISRC from Spotify track ID, URL, or URI, then search and pick a matching YouTube source; legacy `--spotify-url` / `--spotifyUrl` also supported)
- `--provider "itunes"` (`itunes` by default, or `spotify`)
- `--itunes-url "https://music.apple.com/fr/album/.../12345?i=67890"` (lookup tags directly from an Apple Music / iTunes song or album URL or numeric ID)
- `--album "Album"`
- `--output "D:\\Music"` (defaults to `info.json.output`, `OUTPUT_DIR` env var, or `D:\Downloads`)
- `--video` (also downloads & exports the best-quality `.mp4` video alongside the `.m4a` audio; use `--no-video` to override `info.json`)
- `--video-only` (downloads & exports only the tagged `.mp4` video without creating an `.m4a`)

### Metadata Resolution & Duration Check (iTunes Match)

Before querying the metadata provider, track metadata is merged in the following priority order (with `[WARN]` logs emitted whenever non-empty values differ across layers):

1. Explicit user input (CLI flags > `./src/info.json`)
2. Cleaned YouTube oEmbed (`title` & `author_name`)
3. `yt-dlp` structured metadata (`.info.json`: `track`, `artist`, `album`)

When selecting from multiple search results, each candidate displays its duration delta (`Δ +0.3s`) against the downloaded audio so you can pick the exact matching master and avoid `[!]` duration mismatches (> 2.5s) in iTunes Match.

### Option 2: `./src/info.json`

Fill `./src/info.json`:

```json
{
  "youtubeVideoId": "",
  "spotifyTrackId": "",
  "artist": "",
  "title": "",
  "album": "",
  "output": "",
  "provider": "itunes",
  "itunesUrl": "",
  "video": false,
  "videoOnly": false
}
```

Then run:

```bash
npm start
```

Missing fields (`youtubeVideoId` / `spotifyTrackId`, `artist`, `title`) will be prompted interactively.
