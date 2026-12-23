# Plan de modification : codec dynamique et sortie AAC 320k supplémentaire

## Objective

Replace the current audio conversion step (step 8) with a **dynamic, lossless-relative-to-source** strategy, plus an optional compact companion file:

| Source codec (`ffprobe`)         | Main output `<name>.m4a`                   | Companion output `<name>.320k.m4a`                 |
| -------------------------------- | ------------------------------------------ | -------------------------------------------------- |
| `aac`                            | Remux (`-c:a copy`)                        | **None** (the source is already lossy and compact) |
| `alac`                           | Remux (`-c:a copy`)                        | AAC 320k                                           |
| Other (`opus`, `vorbis`, `mp3`…) | ALAC encode (`-c:a alac -sample_fmt s16p`) | AAC 320k                                           |

- The main `.m4a` never has lossy encoding added.
- The `.320k.m4a` exists only when the main file is lossless (ALAC).

## Scope

**In scope:** codec detection, strategy selection, building the ffmpeg commands, the companion AAC 320k output, tagging both files, validation, paired publishing and collision handling, reporting, tests.

**Out of scope (unchanged):** CLI parameters, metadata resolution, iTunes and YouTube matching, `yt-dlp` format selection (keep `bestaudio`; do not force itag 140).

## 1. Codec detection

- Decide from the **actual downloaded file** using `ffprobe`, never from the itag, the file extension or `yt-dlp` metadata.
- Reuse the step 7 `ffprobe` call. Expose the audio stream's `codec_name`, `sample_rate`, `channels`, `bit_rate` and `sample_fmt`.
- In `--video` mode, the source is the audio stream of the downloaded `.mp4`. The same rule applies (usually AAC, so remux and no companion file).

## 2. Strategy selection (pure function)

```js
export function chooseAudioStrategy(probe) {
  const stream = probe.streams?.find((s) => s.codec_type === 'audio');
  if (!stream) throw new NoAudioStreamError();
  const codec = stream.codec_name;

  const main = codec === 'aac' || codec === 'alac' ? { mode: 'remux', outputCodec: codec, audioArgs: ['-c:a', 'copy'] } : { mode: 'encode', outputCodec: 'alac', audioArgs: ['-c:a', 'alac', '-sample_fmt', 's16p'] };

  const compact = main.outputCodec === 'alac' ? { outputCodec: 'aac', suffix: '.320k', audioArgs: ['-c:a', 'aac', '-b:a', '320k'] } : null; // AAC source: already compressed, no companion file

  return { sourceCodec: codec, main, compact };
}
```

Notes:

- Keep 16-bit `s16p` for ALAC; do not pass `-ar` (keep the native sample rate).
- Encode the AAC 320k from the **original downloaded source**, not from the ALAC file. The result is the same because ALAC is lossless, but this keeps the two steps independent and lets them run in parallel.
- Use ffmpeg's native `aac` encoder (`libfdk_aac` is optional if available; detect it, don't require it).

## 3. Building the ffmpeg commands

```js
export function buildM4aArgs({ input, output, audioArgs }) {
  return ['-y', '-i', input, '-map', '0:a:0', '-vn', ...audioArgs, '-movflags', '+faststart', output];
}
```

- Called once for `main`, and a second time for `compact` if it is not `null`.
- Both outputs are written to the track's temporary workspace.
- Remove the old unconditional AAC 320k path. AAC 320k encoding now exists **only** through `strategy.compact`.

## 4. Tagging (step 9)

- Apply the same tags and cover artwork to **both** files, using the same `toFfmpegMetadata` result and the same artwork file. Download the artwork only once.
- Tagging must use `-c copy` and must never re-encode. **Check this in the existing code.**

## 5. Validation

After conversion and again after tagging, run `ffprobe` on each output:

- `codec_name` equals the expected `outputCodec` (`aac`/`alac` for main, `aac` for compact);
- the duration is within ±0.1 s of the source file (AAC encoder padding stays well under this);
- for compact only: `bit_rate` is roughly 320k (informational warning, not blocking).

## 6. Publishing and collision handling

- Names: `<base>.m4a` and `<base>.320k.m4a`.
- **Collisions are resolved for the pair as a whole**: pick the smallest `n` for which _both_ `<base> (n).m4a` and `<base> (n).320k.m4a` are free, so the two files always share the same base (`Title (1).m4a` + `Title (1).320k.m4a`).
- Apply Windows filename sanitization to the base before adding the suffix, and check that the full path stays within length limits.
- Publish only files that passed validation.

## 7. Track status

| Situation                                                                              | Status      |
| -------------------------------------------------------------------------------------- | ----------- |
| All expected files valid (main, compact if expected, `.mp4` if `--video`)              | `succeeded` |
| Main `.m4a` valid but compact failed, or one of `.mp4`/`.m4a` failed in `--video` mode | `partial`   |
| Main `.m4a` failed (and no `.mp4` in `--video` mode)                                   | `failed`    |

If the main `.m4a` fails, do not publish the `.320k.m4a` on its own: it would be a lossy file with no lossless reference. Mark the track `failed` (or `partial` if the `.mp4` is valid).

## 8. Report

```json
"audio": {
  "sourceCodec": "opus",
  "sourceFormatId": "251",
  "sourceBitrate": 135000,
  "sourceSampleRate": 48000,
  "main":    { "strategy": "encode", "outputCodec": "alac", "file": "D:\\Downloads\\Title.m4a" },
  "compact": { "outputCodec": "aac", "bitrate": 320000, "file": "D:\\Downloads\\Title.320k.m4a" }
}
```

- `compact` is `null` when the source was AAC, with `"compactSkippedReason": "source_already_aac"`.
- The final summary may count `remux` vs `encode` tracks and the number of companion files.

## 9. Cleanup and documentation

- Remove the old AAC 320k constants and helpers that the `compact` path no longer uses.
- Update the help text and README: explain the dual output and the `.320k.m4a` naming.

## 10. Tests

**Unit tests:**

- `aac` → main remux `aac`, `compact === null`;
- `alac` → main remux `alac`, compact AAC 320k;
- `opus`, `vorbis`, `mp3` → main ALAC `s16p` without `-ar`, compact AAC 320k;
- no audio stream → `NoAudioStreamError`;
- the main command never contains `-b:a`;
- pair collision: when `Title.m4a` exists but `Title.320k.m4a` doesn't (or the other way round), the result is `Title (1).*` for both.

**Integration tests (real ffmpeg, generated fixtures):**

- AAC source: a single `.m4a`, with an audio hash identical to the source;
- Opus source: `.m4a` ALAC + `.320k.m4a` AAC, with matching durations, tags and cover on both;
- `--video` mode with an AAC track: `.mp4` + `.m4a`, no `.320k.m4a`;
- simulated compact failure: `partial` status, main published;
- simulated main failure: nothing published as `.m4a`/`.320k.m4a`.

## Acceptance criteria

1. The main `.m4a` never has lossy encoding added; remuxed AAC is bit-identical to the source.
2. A `.320k.m4a` is produced if and only if the main file is ALAC.
3. Both files carry identical tags and cover artwork and share the same base name.
4. Track status and the `audio` report reflect both outputs.
5. All existing tests still pass.
