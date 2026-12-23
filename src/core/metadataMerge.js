/**
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 * @typedef {import('../helpers/ffmpegHelper').ffmpegMetadata} ffmpegMetadata
 */

/**
 * Normalize whitespace/casing for conflict detection.
 * @param {string | undefined | null} val
 * @returns {string}
 */
const normalizeText = (val) =>
  String(val || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

/**
 * Merge selected iTunes (or fallback) edition metadata with original input metadata and CLI overrides.
 * Rule:
 * - Selected iTunes entry supplies edition-specific fields (`title`, `artist`, `albumArtist`, `album`, `releaseYear`, `trackNumber`, `trackCount`, `discNumber`, `discCount`, `genre`, `durationMs`, `coverUrl`, `source`, `sourceId`, `storefront`).
 * - Original source data may fill missing fields ONLY if it does not conflict with the selected edition (e.g., `isrc`, `allArtists`, fallback `coverUrl`, or missing `album`/`genre`).
 * - Explicit CLI overrides (`--artist`, `--title`, `--album`) take precedence when provided.
 * @param {Partial<TrackMetadata> | null | undefined} selectedEntry
 * @param {Partial<TrackMetadata> | null | undefined} originalSource
 * @param {{ artist?: string, title?: string, album?: string }} [overrides]
 * @returns {TrackMetadata}
 */
const mergeTrackMetadata = (selectedEntry, originalSource = {}, overrides = {}) => {
  const base = selectedEntry ? { ...selectedEntry } : { ...(originalSource || {}) };
  const orig = originalSource || {};

  const selectedAlbumNorm = normalizeText(base.album);
  const origAlbumNorm = normalizeText(orig.album);
  const sameEdition = !selectedAlbumNorm || !origAlbumNorm || selectedAlbumNorm === origAlbumNorm;

  /** @type {TrackMetadata} */
  const merged = {
    title: String(base.title || orig.title || '').trim(),
    artist: String(base.artist || orig.artist || '').trim(),
    albumArtist: base.albumArtist || (sameEdition ? orig.albumArtist : undefined),
    album: base.album || orig.album || undefined,
    releaseYear: base.releaseYear ?? (sameEdition ? orig.releaseYear : undefined),
    trackNumber: base.trackNumber ?? (sameEdition ? orig.trackNumber : undefined),
    trackCount: base.trackCount ?? (sameEdition ? orig.trackCount : undefined),
    discNumber: base.discNumber ?? (sameEdition ? orig.discNumber : undefined),
    discCount: base.discCount ?? (sameEdition ? orig.discCount : undefined),
    durationMs: base.durationMs ?? orig.durationMs,
    coverUrl: base.coverUrl ?? orig.coverUrl ?? null,
    genre: base.genre || orig.genre || undefined,
    isrc: base.isrc || orig.isrc || undefined,
    allArtists: base.allArtists?.length ? base.allArtists : orig.allArtists?.length ? orig.allArtists : undefined,
    source: base.source || orig.source || 'manual',
    sourceId: base.sourceId ?? orig.sourceId,
    storefront: base.storefront ?? orig.storefront,
    collectionId: base.collectionId,
  };

  if (overrides.artist) {
    if (merged.albumArtist === merged.artist) {
      merged.albumArtist = overrides.artist.trim();
    }
    merged.artist = overrides.artist.trim();
  }
  if (overrides.title) {
    merged.title = overrides.title.trim();
  }
  if (overrides.album) {
    merged.album = overrides.album.trim();
  }

  return merged;
};

/**
 * Convert business `TrackMetadata` into the ffmpeg tag dictionary for `.m4a` output.
 * Omits undefined/optional fields rather than inventing `trackNumber = 1` or `discNumber = 1`.
 * @param {TrackMetadata} meta
 * @returns {ffmpegMetadata}
 */
const toFfmpegMetadata = (meta) => {
  const trackTag = meta.trackNumber !== undefined ? (meta.trackCount !== undefined ? `${meta.trackNumber}/${meta.trackCount}` : String(meta.trackNumber)) : undefined;
  const discTag = meta.discNumber !== undefined ? (meta.discCount !== undefined ? `${meta.discNumber}/${meta.discCount}` : String(meta.discNumber)) : undefined;

  return {
    title: meta.title || undefined,
    artist: meta.artist || undefined,
    album_artist: meta.albumArtist || undefined,
    album: meta.album || undefined,
    date: meta.releaseYear,
    track: trackTag,
    disc: discTag,
    genre: meta.genre || undefined,
  };
};

/**
 * Build a Windows-safe output stem from `TrackMetadata`.
 * Only prefixes with track number when `trackNumber` is genuinely known (never invents `01 `).
 * @param {TrackMetadata} meta
 * @returns {string}
 */
const buildOutputStem = (meta) => {
  const artistPart = meta.artist || 'Unknown Artist';
  const titlePart = meta.title || 'Unknown Title';
  const base = `${artistPart} - ${titlePart}`;
  if (meta.trackNumber !== undefined && Number.isFinite(meta.trackNumber) && meta.trackNumber > 0) {
    const prefix = String(meta.trackNumber).padStart(2, '0');
    return `${prefix} ${base}`;
  }
  return base;
};

module.exports = {
  buildOutputStem,
  mergeTrackMetadata,
  toFfmpegMetadata,
};
