## Prerequisites

- [Node.js](https://nodejs.org/) >= 20
- [`ffmpeg`](https://ffmpeg.org/) & `ffprobe` installed and available in `PATH`
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) installed and available in `PATH`

## Spotify Secret

Add the file `./src/services/spotify.secret.js` (CommonJS):

```js
module.exports = {
  clientId: '<YOUR_CLIENT_ID>',
  clientSecret: '<YOUR_CLIENT_SECRET>',
};
```

## Run

### Option 1: CLI arguments

With URL only (artist & title are auto-detected via YouTube oEmbed + `yt-dlp` metadata):

```bash
node ./src/index.js "https://www.youtube.com/watch?v=F_PdrnSzM5U"
```

Or with explicit metadata:

```bash
node ./src/index.js --url "https://www.youtube.com/watch?v=F_PdrnSzM5U" --artist "Artist" --title "Title"
```

Optional flags:

- `--album "Album"`
- `--output "D:\\Music"` (defaults to `info.json.output`, `OUTPUT_DIR` env var, or `D:\Downloads`)
- `--video` (also downloads & exports the best-quality `.mp4` video alongside the `.m4a` audio; use `--no-video` to override `info.json`)
- `--video-only` (downloads & exports only the tagged `.mp4` video without creating an `.m4a`)

### Metadata Resolution Order

Before querying Spotify, track metadata is merged in the following priority order (with `[WARN]` logs emitted whenever non-empty values differ across layers):

1. Explicit user input (CLI flags > `./src/info.json`)
2. Cleaned YouTube oEmbed (`title` & `author_name`)
3. `yt-dlp` structured metadata (`.info.json`: `track`, `artist`, `album`)

### Option 2: `./src/info.json`

Fill `./src/info.json`:

```json
{
  "videoId": "",
  "artist": "",
  "title": "",
  "album": "",
  "output": "",
  "video": false,
  "videoOnly": false
}
```

Then run:

```bash
npm start
```

Missing fields (`videoId`, `artist`, `title`) will be prompted interactively.
