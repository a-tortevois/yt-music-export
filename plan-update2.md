Je vérifie d'abord ce qui a été décidé plus tôt dans la conversation avant de généraliser.# Plan de modification : fichier d'entrées multi-providers (`--file`)

Ce plan remplace le plan précédent « fichier d'URL YouTube ». Le fichier peut maintenant mélanger des entrées YouTube, Spotify et Apple Music / iTunes, de n'importe quel type de ressource (piste, album, playlist, vidéo).

## Objective

Add a **batch input from a text file**. The user passes a file with **one URL or identifier per line**, and each line can come from any supported provider (YouTube, Spotify, Apple Music / iTunes) and be any supported resource type. Each line is resolved into the normal internal request and processed by the existing pipeline.

## Scope

**In scope:** the `--file` parameter, the file parser, per-line detection and normalization (reusing the `--url` logic), expansion of multi-track lines (albums, playlists), deduplication, the batch loop, per-line reporting, the summary, README/help updates, tests.

**Out of scope (unchanged):** metadata resolution, iTunes and YouTube matching, audio strategy (remux / ALAC + `.320k.m4a`), tagging, publishing, collision handling. Playlist and channel expansion for YouTube stays unsupported.

## 1. CLI parameter

New parameter: `--file <path>` (alias `--input`).

| Input    | Allowed identifiers                                                                     |
| -------- | --------------------------------------------------------------------------------------- |
| `--file` | No provider flag, no explicit identifier, no `--url`, no `--artist`/`--title`/`--album` |

- `--file` is **mutually exclusive** with `--url`, `--spotify`, `--youtube`, `--apple`, `--trackId`, `--albumId`, `--playlistId` and `--videoId`.
- `--artist`, `--title` and `--album` are rejected with `--file`: one override applied to every track makes no sense in a batch.
- Compatible with `--video`, `--videoOnly`, `--output`, `--auto` and `--help`.
- The path is resolved relative to the current working directory. A missing, unreadable or empty file is a validation error, raised **before** any processing.
- Add `--file` to the validation matrix and to the `--help` text, with a usage example.
- The future API will accept the same data as a JSON list of strings (out of scope here).

## 2. File format and parsing

Pure function, no I/O inside it: `parseInputList(text)`.

- Encoding: UTF-8. Strip a leading BOM. Accept `\n` and `\r\n`.
- One entry per line, trimmed.
- **Ignored lines:** empty lines and comment lines starting with `#` or `//`.
- Each remaining line keeps its **1-based line number** for reports and error messages.

```js
export function parseInputList(text) {
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((raw, i) => ({ line: i + 1, raw: raw.trim() }))
    .filter(({ raw }) => raw && !raw.startsWith('#') && !raw.startsWith('//'));
}
```

## 3. Line detection and normalization

Reuse the existing `--url` detection and normalization. Do not write a second parser. Each line is turned into `{ provider, resourceType, resourceId, storefront? }`.

Accepted forms per provider, as for `--url`:

| Provider             | Accepted line forms                                                                                                                     | Resource types               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Spotify              | `open.spotify.com/{track,album,playlist}/<id>`, `spotify:<type>:<id>`                                                                   | `track`, `album`, `playlist` |
| YouTube              | `youtube.com/watch?v=`, `youtu.be/<id>`, `music.youtube.com/...`, `youtube.com/shorts/<id>`                                             | `video`                      |
| Apple Music / iTunes | `music.apple.com/<sf>/song/...`, `music.apple.com/<sf>/album/...?i=<trackId>`, `music.apple.com/<sf>/album/...`, `itunes.apple.com/...` | `track`, `album`             |

**Raw IDs are ambiguous in a mixed file.** A bare ID gives no provider or type, so:

- A raw ID is accepted only with an **explicit prefix**: `spotify:track:<id>` (already a URI), `youtube:<id>`, `apple:track:<id>`, `apple:album:<id>`.
- A bare ID with no prefix is rejected as `ambiguous_identifier`, with a hint listing the prefixed forms.
- Exception: an 11-character YouTube ID or a bare numeric ID is **not** guessed. This avoids silent mis-detection.

**Rejected lines** (recorded as `failed` with a reason, never silently dropped):

| Reason                 | Case                                                          |
| ---------------------- | ------------------------------------------------------------- |
| `invalid_url`          | Not a URL, URI or prefixed ID                                 |
| `ambiguous_identifier` | Bare ID with no prefix                                        |
| `unsupported_provider` | A URL from another site                                       |
| `unsupported_resource` | YouTube playlist or channel URL, or an unsupported Apple type |

Normalization details:

- YouTube: strip `&list=`, `&t=`, `&si=` and keep only the video ID. A line with both `v=` and `list=` is the single video.
- Apple Music: keep the storefront from the URL; `?i=<trackId>` makes it a track.
- Spotify: tracking parameters such as `?si=` are stripped.

Validation runs for **all lines before any download starts**. Invalid lines are listed up front. In interactive mode, ask once whether to continue with the valid lines; in `--auto` mode, warn and continue.

## 4. Expansion of multi-track lines

Albums and playlists expand into several tracks, using the existing batch behavior:

- **Spotify album:** paginate `GET /v1/albums/{id}/tracks`, then batch-fetch full tracks (`GET /v1/tracks?ids=...`, up to 50 IDs per call).
- **Spotify playlist:** paginate, preserve order, skip and record `is_local` and `is_playable === false` tracks.
- **Apple Music / iTunes album:** `limit=200` on `/lookup?id=...&entity=song`, sorted by `discNumber` then `trackNumber`, with one consistent edition for all tracks.

Rules:

- A multi-track line expands **at processing time**, in file order. Its tracks stay contiguous and in their own order.
- Expansion errors (network, unavailable album, permissions) fail that **line only**, with the real cause (network errors are never shown as "no match found").
- Each expanded track keeps a reference to its origin line, and its own position in the album or playlist.

## 5. Deduplication

Dedup is done at two levels, always keeping the first occurrence.

1. **Line level**, on `(provider, resourceType, resourceId)`: later duplicates are `skipped` with reason `duplicate_of_line_<n>`.
2. **Track level**, across expanded lines: the same Spotify track ID, Apple track ID or YouTube video ID appearing twice (for example a track also inside a playlist) is processed once, and later occurrences are `skipped` with reason `duplicate_of_line_<n>`.

Cross-provider duplicates (the same song as a Spotify link and as a YouTube link) are **not** detected: they are different inputs that may resolve to different editions. Document this in the README.

Existing files in the destination follow the normal collision rule (auto-increment, never overwrite).

## 6. Batch execution

Each line becomes an internal request, the same shape as for single inputs:

```js
{ provider, resourceType, resourceId, storefront?, options, source: { file, line } }
```

- File order is preserved.
- Each track goes through steps 4 to 10 of the main workflow, **one at a time**, in its own isolated temporary workspace.
- A failure never stops the batch.
- Interaction rules:
  - without `--auto`, every track prompts, including those expanded from albums and playlists;
  - with `--auto`, top-ranked candidates are selected without prompts.
- `--video`, `--videoOnly` and `--output` apply to every track.
- `--videoOnly` follows the main plan: metadata is resolved only as needed to identify the video.
- A single shared batch runner serves `--file`, albums and playlists. Do not add a parallel loop.
- Spotify credentials are required only if the file contains Spotify lines. Missing credentials fail those lines with a clear reason (`spotify_credentials_missing`), not the whole run.

## 7. Resumability (light)

- No persistent state file in this update.
- Re-running relies on the collision rule, which would produce `Title (1).m4a` for tracks already published.
- If a previous-run report mechanism exists, flag already-processed tracks in the prompt (or skip them in `--auto` with reason `already_processed`). If none exists, document the limitation in the README and leave it as a follow-up.

## 8. Reporting

Each track report gains an `input` block:

```json
"input": {
  "mode": "file",
  "file": "D:\\lists\\mix.txt",
  "line": 12,
  "raw": "https://open.spotify.com/playlist/3oFFKzH5Ce19VzgU3SlEQW",
  "provider": "spotify",
  "resourceType": "playlist",
  "resourceId": "3oFFKzH5Ce19VzgU3SlEQW",
  "positionInResource": 7
}
```

- Every non-ignored line gets a report entry. Lines that are rejected, duplicated or failed during expansion are `failed` or `skipped` with their line number and reason.
- The final summary keeps the `succeeded` / `partial` / `skipped` / `failed` split and adds:
  - lines read, ignored (blank/comments), invalid, duplicate;
  - the breakdown by provider and resource type;
  - the tracks produced by expansion, per line;
  - a list of failed and skipped lines with line numbers and reasons, so the file can be fixed and re-run.

## 9. Code organization

- `src/cli/args.js`: add `--file`, extend the validation matrix and the mutual-exclusion rules.
- `src/core/batch/inputList.js`: `parseInputList`, per-line detection through the shared `--url` normalizer, line-level dedup (pure, no I/O).
- `src/cli/` entry point: reads the file (the only I/O) and passes the parsed list to the core. Keep file reading out of `core/` so the API can later pass the same list as JSON.
- `src/core/`: the shared batch runner takes a list of normalized requests, expands multi-track entries through the existing services, and applies track-level dedup.
- Prompts stay in `src/cli/prompts.js`; services never prompt.

## 10. Documentation

- Update `--help` and the README: describe `--file`, the format (one entry per line, `#` and `//` comments, blank lines ignored), the accepted forms per provider, the prefixed raw-ID syntax and why bare IDs are rejected, album and playlist expansion, deduplication limits, and the re-run limitation.
- Add an example file mixing the three providers.

```text
# Mixed example
https://www.youtube.com/watch?v=iGd8YFtWvEE
https://open.spotify.com/track/2WdHjnrOlz8abkjlSEjMgC
https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH
spotify:playlist:3oFFKzH5Ce19VzgU3SlEQW
https://music.apple.com/fr/song/set-me-free-hangin-on/6833042676
apple:album:6833042675
youtube:iGd8YFtWvEE
```

## 11. Tests

**Unit tests:**

- `parseInputList`: BOM, `\r\n`, blank lines, `#` and `//` comments, whitespace, line numbers preserved;
- detection of every accepted form for each provider and resource type, including storefront extraction for Apple Music;
- tracking parameters stripped (`&list=`, `&t=`, `&si=`);
- prefixed raw IDs accepted (`youtube:`, `apple:track:`, `apple:album:`, `spotify:` URIs);
- bare IDs rejected as `ambiguous_identifier`;
- rejection of garbage, other sites, YouTube playlist and channel URLs;
- line-level dedup, and track-level dedup across an album and a playlist containing the same track;
- CLI validation: `--file` with `--url`, `--youtube`, `--spotify`, `--apple`, any ID flag, or `--artist`/`--title`/`--album` is rejected; with `--video`, `--videoOnly`, `--output`, `--auto` it is accepted;
- missing, unreadable and empty file give a clear error before any processing.

**Integration tests** (provider APIs mocked, real ffmpeg on generated fixtures where audio is involved):

- a mixed file (YouTube + Spotify track + Spotify album + Apple track) produces reports in file order, with album tracks contiguous and in album order;
- a file mixing valid, invalid, duplicate and comment lines: valid lines processed, others reported with the right status, line number and reason, summary counts consistent;
- an album line that fails to expand fails that line only and the batch continues;
- Spotify lines without credentials fail with `spotify_credentials_missing` while YouTube and Apple lines still run;
- `--auto` runs with no prompts; without `--auto`, each track prompts;
- `--video` and `--videoOnly` propagate to every track.

## Acceptance criteria

1. `--file <path>` processes every valid line, from any supported provider and resource type, in file order.
2. Blank lines and `#` / `//` comment lines are ignored. Every other line is processed or reported with its line number and a reason.
3. Albums and playlists expand into their tracks, in order, and a failing expansion affects that line only.
4. Bare IDs are never guessed; only URLs, URIs and prefixed IDs are accepted.
5. Duplicates (by line and by track) are processed once; cross-provider duplicates are documented as not detected.
6. A failure never stops the batch, and the final summary lists every failed or skipped line.
7. `--file` cannot be combined with other input parameters or metadata overrides; invalid combinations are rejected before any processing.
8. Missing credentials for one provider fail only that provider's lines.
9. Each track uses the standard pipeline, including the dynamic audio strategy and the `.320k.m4a` companion when applicable.
10. All existing tests still pass.
