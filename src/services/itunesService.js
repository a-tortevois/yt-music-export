const path = require('node:path');

const prompts = require('prompts');

const { writeFile } = require('../helpers/fsHelper');
const { DEFAULT_FETCH_TIMEOUT_MS, downloadCoverFromUrl: downloadCoverBuffer, getDurationDelta: computeDurationDelta, msToReadableString: formatMsToReadable } = require('../helpers/mediaHelper');

const itunesResultsFile = path.join(__dirname, '../../.cache/itunesResults.json');
const itunesApiBaseUrl = 'https://itunes.apple.com';

/**
 * @typedef {object} ItunesTags
 * @property {string} title
 * @property {string} artist
 * @property {string} albumArtist
 * @property {string} album
 * @property {number | undefined} releaseYear
 * @property {number} trackNumber
 * @property {number | undefined} trackCount
 * @property {number} discNumber
 * @property {number | undefined} discCount
 * @property {string} duration
 * @property {number} durationMs
 * @property {string | null} coverUrl
 * @property {string} genre
 */

/**
 * @typedef {object} ItunesQueryParams
 * @property {string} [track]
 * @property {string} [artist]
 * @property {string} [album]
 */

/**
 * @typedef {object} TagSelectionOptions
 * @property {number | null} [audioDurationSec]
 * @property {boolean} [auto]
 * @property {boolean} [allowActions]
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
   * @private
   * @param {number} ms
   * @returns {string}
   */
  msToReadableString(ms) {
    return formatMsToReadable(ms);
  }

  /**
   * Upgrade iTunes artwork URL (100x100) to high-resolution 1000x1000.
   * @private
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
   * Compute duration delta between local audio and iTunes track duration.
   * @param {number | null | undefined} audioDurationSec
   * @param {number | undefined} trackDurationMs
   * @returns {{ deltaSec: number | null, isMismatch: boolean, label: string }}
   */
  getDurationDelta(audioDurationSec, trackDurationMs) {
    return computeDurationDelta(audioDurationSec, trackDurationMs);
  }

  /**
   * @private
   * @param {*} item
   * @returns {ItunesTags}
   */
  cleanItunesItem(item) {
    const releaseDate = String(item.releaseDate || '');
    const parsedYear = Number(releaseDate.split('-')[0]);
    const durationMs = Number(item.trackTimeMillis) || 0;

    return {
      title: String(item.trackName || '').trim(),
      artist: String(item.artistName || item.collectionArtistName || '').trim(),
      albumArtist: String(item.collectionArtistName || item.artistName || '').trim(),
      album: String(item.collectionName || '').trim(),
      releaseYear: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      trackNumber: Number(item.trackNumber) || 1,
      trackCount: Number(item.trackCount) > 0 ? Number(item.trackCount) : undefined,
      discNumber: Number(item.discNumber) || 1,
      discCount: Number(item.discCount) > 0 ? Number(item.discCount) : undefined,
      duration: this.msToReadableString(durationMs),
      durationMs,
      coverUrl: this.upgradeArtworkUrl(item.artworkUrl100 || item.artworkUrl60 || item.artworkUrl30),
      genre: String(item.primaryGenreName || '').trim(),
    };
  }

  /**
   * Execute a single iTunes Search API call.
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
    const response = await fetch(`${itunesApiBaseUrl}/search?${searchParams.toString()}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (response.status === 403 || response.status === 429) {
      throw new Error(`iTunes Search API rate limit reached (${response.status} ${response.statusText}). Please wait a moment and retry.`);
    }
    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Unable to search iTunes (${response.status} ${response.statusText}): ${errorBody}`);
    }

    return response.json();
  }

  /**
   * Search iTunes Store songs matching artist / track / album.
   * Orders query as `artist + track + album` for better relevance, and falls back without album if 0 results.
   * @param {ItunesQueryParams} queryParams
   * @returns {Promise<ItunesTags[]>}
   */
  async searchForItem({ artist, album, track }) {
    const cleanTrack = String(track || '').trim();
    const cleanArtist = String(artist || '').trim();
    const cleanAlbum = String(album || '').trim();

    const primaryTerms = [cleanArtist, cleanTrack, cleanAlbum].filter(Boolean);
    if (primaryTerms.length === 0) {
      throw new Error('At least one of track, artist, or album is required to search iTunes.');
    }

    const country = (process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    let data = await this.fetchSearch(primaryTerms.join(' '), country);
    let rawResults = Array.isArray(data.results) ? data.results.filter((item) => item.wrapperType === 'track' && item.kind === 'song') : [];

    if (rawResults.length === 0 && cleanAlbum && (cleanTrack || cleanArtist)) {
      const fallbackTerms = [cleanArtist, cleanTrack].filter(Boolean);
      console.log('ItunesService:searchForItem: retrying without album filter');
      data = await this.fetchSearch(fallbackTerms.join(' '), country);
      rawResults = Array.isArray(data.results) ? data.results.filter((item) => item.wrapperType === 'track' && item.kind === 'song') : [];
    }

    await writeFile(itunesResultsFile, JSON.stringify(data, null, 2));
    return rawResults.map((rawItem) => this.cleanItunesItem(rawItem));
  }

  /**
   * Parse an Apple Music / iTunes URL or raw numeric ID into `{ id, country }`.
   * Supports:
   * - `https://music.apple.com/fr/album/get-lucky/617154241?i=617154366`
   * - `https://itunes.apple.com/us/album/id617154241?i=617154366`
   * - `https://music.apple.com/fr/song/get-lucky/617154366`
   * - `https://music.apple.com/fr/album/random-access-memories/617154241`
   * - `617154366` or `id617154366`
   * @param {string} input
   * @returns {{ id: string, country: string }}
   */
  parseItunesUrl(input) {
    const trimmed = String(input || '').trim();
    const defaultCountry = (process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();

    if (!trimmed) {
      throw new Error('Empty Apple Music / iTunes URL or ID.');
    }

    const rawIdMatch = trimmed.match(/^(?:id)?(\d+)$/i);
    if (rawIdMatch) {
      return { id: rawIdMatch[1], country: defaultCountry };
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

    const trackIdParam = parsedUrl.searchParams.get('i');
    if (trackIdParam && /^\d+$/.test(trackIdParam)) {
      return { id: trackIdParam, country };
    }

    for (let i = pathSegments.length - 1; i >= 0; i -= 1) {
      const idMatch = pathSegments[i].match(/^(?:id)?(\d+)$/i);
      if (idMatch) {
        return { id: idMatch[1], country };
      }
    }

    throw new Error(`Could not extract an iTunes track or album ID from URL: "${trimmed}"`);
  }

  /**
   * Look up iTunes Store songs directly from an Apple Music / iTunes URL or track/album ID.
   * @param {string} urlOrId
   * @returns {Promise<ItunesTags[]>}
   */
  async lookupByUrlOrId(urlOrId) {
    const { id, country } = this.parseItunesUrl(urlOrId);
    const searchParams = new URLSearchParams({
      id,
      entity: 'song',
      country,
    });

    console.log('ItunesService:lookupByUrlOrId:', { id, country });
    const response = await fetch(`${itunesApiBaseUrl}/lookup?${searchParams.toString()}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (response.status === 403 || response.status === 429) {
      throw new Error(`iTunes Lookup API rate limit reached (${response.status} ${response.statusText}). Please wait a moment and retry.`);
    }
    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Unable to lookup iTunes (${response.status} ${response.statusText}): ${errorBody}`);
    }

    const data = await response.json();
    await writeFile(itunesResultsFile, JSON.stringify(data, null, 2));
    const rawResults = Array.isArray(data.results) ? data.results.filter((item) => item.wrapperType === 'track' && item.kind === 'song') : [];
    return rawResults.map((rawItem) => this.cleanItunesItem(rawItem));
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
   * Prompt user to select a track from iTunes search results, showing Δ duration when local audio duration is known.
   * Includes options to enter an Apple Music / iTunes URL or ID, refine query, fall back to Spotify or local metadata, or pass the track.
   * @param {ItunesTags[]} results
   * @param {TagSelectionOptions} [options]
   * @returns {Promise<ItunesTags | { action: 'retry' | 'spotify_fallback' | 'local_fallback' | 'pass' }>}
   */
  async selectTagsFromResults(results, options = {}) {
    if (!results || results.length === 0) {
      throw new Error('No tracks found on iTunes for the given query.');
    }

    const { audioDurationSec = null, auto = false, allowActions = false } = options;
    let currentResults = results;

    while (true) {
      // Prioritize candidates matching local duration within threshold while preserving iTunes relevance order inside each bucket
      const rankedResults = [...currentResults]
        .map((result, originalIndex) => {
          const delta = this.getDurationDelta(audioDurationSec, result.durationMs);
          const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
          return { result, originalIndex, delta, bucket };
        })
        .sort((a, b) => a.bucket - b.bucket || a.originalIndex - b.originalIndex);

      if (auto) {
        const picked = rankedResults[0];
        this.logDurationCheck(picked.result, audioDurationSec);
        return picked.result;
      }

      const choices = rankedResults.map(({ result, delta }, index) => {
        const trackInfo = result.trackCount ? `#${result.trackNumber}/${result.trackCount}` : `#${result.trackNumber}`;
        const genreInfo = result.genre ? ` - ${result.genre}` : '';
        const deltaInfo = delta.label ? ` (${delta.label})` : '';
        return {
          title: `#${String(index + 1).padStart(2, '0')}: ${result.title} - ${result.artist} - ${result.album} - ${result.releaseYear ?? 'N/A'} - ${trackInfo}${genreInfo} - ${result.duration}${deltaInfo}`,
          value: index,
        };
      });

      choices.push({
        title: '[Other] Enter an Apple Music / iTunes URL or ID...',
        value: 'manual_url',
      });

      if (allowActions) {
        choices.push(
          { title: '[Retry] Refine artist / title / album search query...', value: '__retry__' },
          { title: '[Fallback] Switch to Spotify metadata...', value: '__spotify_fallback__' },
          { title: '[Fallback] Use local YouTube/Spotify metadata without iTunes tags', value: '__local_fallback__' },
          { title: '[Pass] Skip / pass this track', value: '__pass__' },
        );
      }

      let cancelled = false;
      const { selectedTags } = await prompts(
        [
          {
            type: 'select',
            name: 'selectedTags',
            message: 'Select tags from iTunes:',
            choices,
          },
        ],
        {
          onCancel: () => {
            cancelled = true;
          },
        },
      );

      if (cancelled || selectedTags === undefined) {
        throw new Error('iTunes tag selection was cancelled by user.');
      }

      if (selectedTags === '__retry__') {
        return { action: 'retry' };
      }
      if (selectedTags === '__spotify_fallback__') {
        return { action: 'spotify_fallback' };
      }
      if (selectedTags === '__local_fallback__') {
        return { action: 'local_fallback' };
      }
      if (selectedTags === '__pass__') {
        return { action: 'pass' };
      }

      if (selectedTags === 'manual_url') {
        const manualInput = await this.promptForUrlOrId();
        if (!manualInput) {
          console.warn('[WARN] Empty URL/ID entered. Returning to list.');
          continue;
        }
        try {
          const lookupResults = await this.lookupByUrlOrId(manualInput);
          if (lookupResults.length === 0) {
            console.warn('[WARN] No songs found on iTunes for that URL/ID. Please try another link or select from the list.');
            continue;
          }
          if (lookupResults.length === 1) {
            this.logDurationCheck(lookupResults[0], audioDurationSec);
            return lookupResults[0];
          }
          currentResults = lookupResults;
          continue;
        } catch (err) {
          console.warn(`[WARN] ${err.message || err}`);
          continue;
        }
      }

      const picked = rankedResults[selectedTags];
      this.logDurationCheck(picked.result, audioDurationSec);
      return picked.result;
    }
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
  itunesService: ItunesService.getInstance(),
};
