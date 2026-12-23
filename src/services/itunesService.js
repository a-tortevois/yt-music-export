const path = require('node:path');

const { writeFile } = require('../helpers/fsHelper');
const { DEFAULT_FETCH_TIMEOUT_MS, downloadCoverFromUrl: downloadCoverBuffer, getDurationDelta: computeDurationDelta } = require('../helpers/mediaHelper');

const itunesResultsFile = path.join(__dirname, '../../.cache/itunesResults.json');
const itunesApiBaseUrl = 'https://itunes.apple.com';

/**
 * Create an Error marked as network/rate-limit so callers never confuse it with "no match found".
 * @param {string} message
 * @param {{ status?: number, isRateLimit?: boolean, cause?: unknown }} [meta]
 * @returns {Error & { isNetworkError: boolean, isRateLimit: boolean, status?: number }}
 */
const createNetworkError = (message, meta = {}) => {
  const err = new Error(message);
  err.isNetworkError = true;
  err.isRateLimit = Boolean(meta.isRateLimit);
  if (meta.status !== undefined) {
    err.status = meta.status;
  }
  if (meta.cause !== undefined) {
    err.cause = meta.cause;
  }
  return err;
};

/**
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 * @typedef {import('../models/types').DurationComparison} DurationComparison
 */

/**
 * @typedef {object} ItunesQueryParams
 * @property {string} [track]
 * @property {string} [artist]
 * @property {string} [album]
 * @property {string} [country]
 */

/**
 * @class
 */
class ItunesService {
  /**
   * @returns {ItunesService}
   */
  static getInstance() {
    if (!this.instance) {
      this.instance = new ItunesService();
    }
    return this.instance;
  }

  /**
   * No authentication required for the public iTunes Search API.
   * @returns {Promise<void>}
   */
  async init() {}

  /**
   * Upgrade iTunes artwork URL (100x100) to high-resolution 1000x1000.
   * @param {string | undefined | null} artworkUrl
   * @returns {string | null}
   */
  upgradeArtworkUrl(artworkUrl) {
    if (!artworkUrl) {
      return null;
    }
    return String(artworkUrl).replace(/\/\d+x\d+bb\.(jpg|jpeg|png)$/i, '/1000x1000bb.$1');
  }

  /**
   * Compute duration delta between a candidate/actual duration (sec) and reference track duration (ms).
   * @param {number | null | undefined} audioDurationSec
   * @param {number | undefined} trackDurationMs
   * @param {string} [referenceLabel]
   * @returns {DurationComparison}
   */
  getDurationDelta(audioDurationSec, trackDurationMs, referenceLabel = '') {
    return computeDurationDelta(audioDurationSec, trackDurationMs, referenceLabel);
  }

  /**
   * Map a raw iTunes API song item to `TrackMetadata`.
   * Does not invent track/disc numbers or store formatted duration strings.
   * @param {*} item
   * @param {string} [storefront]
   * @returns {TrackMetadata}
   */
  cleanItunesItem(item, storefront = '') {
    const releaseDate = String(item.releaseDate || '');
    const parsedYear = Number(releaseDate.split('-')[0]);
    const rawDurationMs = Number(item.trackTimeMillis);
    const durationMs = Number.isFinite(rawDurationMs) && rawDurationMs > 0 ? rawDurationMs : undefined;
    const rawTrackNumber = Number(item.trackNumber);
    const rawTrackCount = Number(item.trackCount);
    const rawDiscNumber = Number(item.discNumber);
    const rawDiscCount = Number(item.discCount);

    const artist = String(item.artistName || item.collectionArtistName || '').trim();
    const albumArtist = String(item.collectionArtistName || '').trim() || undefined;
    const album = String(item.collectionName || '').trim() || undefined;
    const genre = String(item.primaryGenreName || '').trim() || undefined;
    const resolvedStorefront = (storefront || String(item.country || '').slice(0, 2) || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();

    return {
      title: String(item.trackName || '').trim(),
      artist,
      albumArtist,
      album,
      releaseYear: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      trackNumber: Number.isFinite(rawTrackNumber) && rawTrackNumber > 0 ? rawTrackNumber : undefined,
      trackCount: Number.isFinite(rawTrackCount) && rawTrackCount > 0 ? rawTrackCount : undefined,
      discNumber: Number.isFinite(rawDiscNumber) && rawDiscNumber > 0 ? rawDiscNumber : undefined,
      discCount: Number.isFinite(rawDiscCount) && rawDiscCount > 0 ? rawDiscCount : undefined,
      durationMs,
      coverUrl: this.upgradeArtworkUrl(item.artworkUrl100 || item.artworkUrl60 || item.artworkUrl30),
      genre,
      source: 'itunes',
      sourceId: item.trackId !== undefined && item.trackId !== null ? String(item.trackId) : undefined,
      storefront: resolvedStorefront,
    };
  }

  /**
   * Perform an HTTP GET against the iTunes API, tagging transport/rate-limit errors distinctly.
   * @private
   * @param {string} url
   * @param {string} contextLabel
   * @returns {Promise<*>}
   */
  async fetchItunesJson(url, contextLabel) {
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw createNetworkError(`Network error while contacting iTunes (${contextLabel}): ${err?.message || String(err)}`, { cause: err });
    }

    if (response.status === 403 || response.status === 429) {
      throw createNetworkError(`iTunes API rate limit reached (${response.status} ${response.statusText}). Please wait a moment and retry.`, {
        status: response.status,
        isRateLimit: true,
      });
    }
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw createNetworkError(`iTunes API error during ${contextLabel} (${response.status} ${response.statusText}): ${errorBody}`, {
        status: response.status,
      });
    }

    return response.json();
  }

  /**
   * Execute a single iTunes Search API call (limit=25).
   * @private
   * @param {string} term
   * @param {string} country
   * @returns {Promise<*>}
   */
  async fetchSearch(term, country) {
    const searchParams = new URLSearchParams({
      term,
      media: 'music',
      entity: 'song',
      country,
      limit: '25',
    });

    console.log('ItunesService:searchForItem:', { query: term, country });
    return this.fetchItunesJson(`${itunesApiBaseUrl}/search?${searchParams.toString()}`, 'search');
  }

  /**
   * Search iTunes Store songs matching artist / track / album (up to 25 items).
   * Orders query as `artist + track + album` for better relevance, and falls back without album if 0 results.
   * @param {ItunesQueryParams} queryParams
   * @returns {Promise<TrackMetadata[]>}
   */
  async searchForItem({ artist, album, track, country: explicitCountry }) {
    const cleanTrack = String(track || '').trim();
    const cleanArtist = String(artist || '').trim();
    const cleanAlbum = String(album || '').trim();

    const primaryTerms = [cleanArtist, cleanTrack, cleanAlbum].filter(Boolean);
    if (primaryTerms.length === 0) {
      throw new Error('At least one of track, artist, or album is required to search iTunes.');
    }

    const country = (explicitCountry || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    let data = await this.fetchSearch(primaryTerms.join(' '), country);
    let rawResults = Array.isArray(data.results) ? data.results.filter((item) => item.wrapperType === 'track' && item.kind === 'song') : [];

    if (rawResults.length === 0 && cleanAlbum && (cleanTrack || cleanArtist)) {
      const fallbackTerms = [cleanArtist, cleanTrack].filter(Boolean);
      console.log('ItunesService:searchForItem: retrying without album filter');
      data = await this.fetchSearch(fallbackTerms.join(' '), country);
      rawResults = Array.isArray(data.results) ? data.results.filter((item) => item.wrapperType === 'track' && item.kind === 'song') : [];
    }

    await writeFile(itunesResultsFile, JSON.stringify(data, null, 2)).catch(() => {});
    return rawResults.slice(0, 25).map((rawItem) => this.cleanItunesItem(rawItem, country));
  }

  /**
   * Check whether an input string looks like an Apple Music / iTunes URL.
   * @param {string} input
   * @returns {boolean}
   */
  isAppleMusicUrl(input) {
    try {
      const parsedUrl = new URL(String(input || '').trim());
      return /(^|\.)(music|itunes)\.apple\.com$/i.test(parsedUrl.hostname);
    } catch {
      return false;
    }
  }

  /**
   * Parse an Apple Music / iTunes URL or raw numeric ID into `{ id, country, resourceType, albumId? }`.
   * @param {string} input
   * @returns {{ id: string, country: string, resourceType: 'track' | 'album' | 'unknown', albumId?: string }}
   */
  parseItunesUrl(input) {
    const trimmed = String(input || '').trim();
    const defaultCountry = (process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();

    if (!trimmed) {
      throw new Error('Empty Apple Music / iTunes URL or ID.');
    }

    const rawIdMatch = trimmed.match(/^(?:id)?(\d+)$/i);
    if (rawIdMatch) {
      return { id: rawIdMatch[1], country: defaultCountry, resourceType: 'unknown' };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid Apple Music / iTunes URL or ID: "${trimmed}"`);
    }

    if (!/(^|\.)(music|itunes)\.apple\.com$/i.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported Apple Music / iTunes hostname: "${parsedUrl.hostname}"`);
    }

    const pathSegments = parsedUrl.pathname.split('/').filter(Boolean);
    const country = pathSegments[0] && /^[a-z]{2}$/i.test(pathSegments[0]) ? pathSegments[0].toUpperCase() : defaultCountry;
    const lowerSegments = pathSegments.map((seg) => seg.toLowerCase());
    const hasSongSegment = lowerSegments.includes('song');
    const hasAlbumSegment = lowerSegments.includes('album');

    let trailingId = '';
    for (let i = pathSegments.length - 1; i >= 0; i -= 1) {
      const idMatch = pathSegments[i].match(/^(?:id)?(\d+)$/i);
      if (idMatch) {
        trailingId = idMatch[1];
        break;
      }
    }

    const trackIdParam = parsedUrl.searchParams.get('i');
    if (trackIdParam && /^\d+$/.test(trackIdParam)) {
      return {
        id: trackIdParam,
        country,
        resourceType: 'track',
        ...(trailingId ? { albumId: trailingId } : {}),
      };
    }

    if (trailingId) {
      return {
        id: trailingId,
        country,
        resourceType: hasSongSegment ? 'track' : hasAlbumSegment ? 'album' : 'unknown',
      };
    }

    throw new Error(`Could not extract an iTunes track or album ID from URL: "${trimmed}"`);
  }

  /**
   * Look up an Apple Music / iTunes track or album resource with metadata & sorted song list.
   * Uses `limit=200` for album lookups so multi-disc/large albums aren't truncated at 50 tracks.
   * @param {string} urlOrId
   * @param {{ resourceType?: 'track' | 'album' | 'unknown', country?: string }} [options]
   * @returns {Promise<{ id: string, country: string, resourceType: 'track' | 'album', albumName?: string, artistName?: string, tracks: TrackMetadata[] }>}
   */
  async lookupResource(urlOrId, options = {}) {
    const parsed = this.parseItunesUrl(urlOrId);
    const country = (options.country || parsed.country || 'FR').trim().toUpperCase();
    const effectiveType = options.resourceType && options.resourceType !== 'unknown' ? options.resourceType : parsed.resourceType;

    const searchParams = new URLSearchParams({
      id: parsed.id,
      entity: 'song',
      country,
      limit: effectiveType === 'album' ? '200' : '50',
    });

    console.log('ItunesService:lookupResource:', { id: parsed.id, country, resourceType: effectiveType });
    const data = await this.fetchItunesJson(`${itunesApiBaseUrl}/lookup?${searchParams.toString()}`, 'lookup');
    await writeFile(itunesResultsFile, JSON.stringify(data, null, 2)).catch(() => {});

    const allResults = Array.isArray(data.results) ? data.results : [];
    const collectionEntry = allResults.find((item) => item.wrapperType === 'collection');
    const rawSongs = allResults.filter((item) => item.wrapperType === 'track' && item.kind === 'song');

    const tracks = rawSongs
      .map((rawItem) => this.cleanItunesItem(rawItem, country))
      .sort((a, b) => {
        const discDiff = (a.discNumber ?? 1) - (b.discNumber ?? 1);
        if (discDiff !== 0) {
          return discDiff;
        }
        return (a.trackNumber ?? 0) - (b.trackNumber ?? 0);
      });

    const inferredType = effectiveType === 'unknown' ? (collectionEntry && tracks.length > 1 ? 'album' : 'track') : effectiveType;

    return {
      id: parsed.id,
      country,
      resourceType: inferredType,
      albumName: collectionEntry?.collectionName ? String(collectionEntry.collectionName).trim() : tracks[0]?.album,
      artistName: collectionEntry?.artistName ? String(collectionEntry.artistName).trim() : tracks[0]?.albumArtist || tracks[0]?.artist,
      tracks,
    };
  }

  /**
   * Look up iTunes Store songs directly from an Apple Music / iTunes URL or track/album ID.
   * @param {string} urlOrId
   * @param {{ resourceType?: 'track' | 'album' | 'unknown', country?: string }} [options]
   * @returns {Promise<TrackMetadata[]>}
   */
  async lookupByUrlOrId(urlOrId, options = {}) {
    const resource = await this.lookupResource(urlOrId, options);
    return resource.tracks;
  }

  /**
   * Rank iTunes candidates against an optional reference duration (in ms), preserving relevance order within buckets.
   * @param {TrackMetadata[]} results
   * @param {number | null | undefined} referenceDurationMs
   * @param {string} [referenceLabel]
   * @returns {Array<{ result: TrackMetadata, originalIndex: number, delta: DurationComparison, bucket: number }>}
   */
  rankCandidates(results, referenceDurationMs = null, referenceLabel = 'source') {
    const refSec = Number.isFinite(referenceDurationMs) && referenceDurationMs > 0 ? referenceDurationMs / 1000 : null;
    return [...(results || [])]
      .slice(0, 25)
      .map((result, originalIndex) => {
        const delta = this.getDurationDelta(refSec, result.durationMs, referenceLabel);
        const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
        return { result, originalIndex, delta, bucket };
      })
      .sort((a, b) => a.bucket - b.bucket || a.originalIndex - b.originalIndex);
  }

  /**
   * Log duration comparison summary for the selected track.
   * @private
   * @param {ItunesTags} result
   * @param {number | null} audioDurationSec
   * @returns {void}
   */
  logDurationCheck(result, audioDurationSec) {
    const delta = this.getDurationDelta(audioDurationSec, result.durationMs);
    if (delta.deltaSec === null) {
      return;
    }
    const localStr = `${audioDurationSec.toFixed(1)}s`;
    const storeStr = `${(result.durationMs / 1000).toFixed(1)}s`;
    if (delta.isMismatch) {
      console.warn(`[WARN] Duration mismatch (${delta.label}): local audio is ${localStr} vs iTunes ${storeStr}. iTunes Match may mark this track as "Uploaded" instead of "Matched".`);
    } else {
      console.log(`Duration check (${delta.label}): local audio ${localStr} vs iTunes ${storeStr} (OK for iTunes Match)`);
    }
  }

  /**
   * Prompt the user to paste an Apple Music / iTunes URL or track/album ID.
   * @returns {Promise<string>}
   */
  async promptForUrlOrId() {
    let cancelled = false;
    const { itunesUrl } = await prompts(
      [
        {
          type: 'text',
          name: 'itunesUrl',
          message: 'Apple Music / iTunes URL or ID:',
        },
      ],
      {
        onCancel: () => {
          cancelled = true;
        },
      },
    );

    if (cancelled) {
      throw new Error('iTunes URL input was cancelled by user.');
    }

    return String(itunesUrl || '').trim();
  }

  /**
   * @param {string} coverFile
   * @param {string | null} coverUrl
   * @returns {Promise<string | null>}
   */
  async downloadCoverFromUrl(coverFile, coverUrl) {
    return downloadCoverBuffer(coverFile, coverUrl);
  }
}

module.exports = {
  ItunesService,
  createNetworkError,
  itunesService: ItunesService.getInstance(),
};
