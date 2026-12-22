const { readFile } = require('node:fs/promises');
const path = require('node:path');

const prompts = require('prompts');

let spotifySecret = {};
try {
  spotifySecret = require('./spotify.secret');
} catch {
  spotifySecret = {};
}
const { clientId, clientSecret } = spotifySecret;
const { isFileExists, writeFile } = require('../helpers/fsHelper');
const { DEFAULT_FETCH_TIMEOUT_MS, downloadCoverFromUrl: downloadCoverBuffer, getDurationDelta: computeDurationDelta, msToReadableString: formatMsToReadable } = require('../helpers/mediaHelper');

const spotifyCacheFile = path.join(__dirname, '../../.cache/spotify.json');
const spotifyResultsFile = path.join(__dirname, '../../.cache/spotifyResults.json');
const spotifyApiBaseUrl = 'https://api.spotify.com/v1';

/**
 * @typedef {object} SpotifyTags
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
 * @typedef {object} SpotifyQueryParams
 * @property {string} [track]
 * @property {string} [artist]
 * @property {string} [album]
 */

/**
 * @class
 */
class SpotifyService {
  /**
   * @class
   * @private
   */
  constructor() {
    this.spotifyCredentials = {
      accessToken: null,
      expirationDate: 0,
    };
  }

  /**
   * @returns {SpotifyService}
   */
  static getInstance() {
    if (!this.instance) {
      this.instance = new SpotifyService();
    }
    return this.instance;
  }

  /**
   * Check whether Spotify API clientId/clientSecret are configured.
   * @returns {boolean}
   */
  hasCredentials() {
    return Boolean(clientId && clientSecret);
  }

  /**
   * @private
   * @returns {Promise<string>}
   */
  async getAccessToken() {
    if (this.spotifyCredentials.expirationDate > Date.now()) {
      return this.spotifyCredentials.accessToken;
    }
    console.log('SpotifyService:getAccessToken:refreshAccessToken');
    await this.refreshAccessToken();
    return this.spotifyCredentials.accessToken;
  }

  /**
   * @private
   * @returns {Promise<void>}
   */
  async refreshAccessToken() {
    if (!clientId || !clientSecret) {
      throw new Error('Missing Spotify clientId or clientSecret in src/services/spotify.secret.js');
    }

    const basicAuthHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    const response = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Unable to refresh Spotify access token (${response.status} ${response.statusText}): ${errorBody}`);
    }

    const data = await response.json();
    const expiresInMs = Number(data.expires_in || 3600) * 1000 - 10_000;
    this.spotifyCredentials.accessToken = `${data.token_type} ${data.access_token}`;
    this.spotifyCredentials.expirationDate = Date.now() + expiresInMs;
    await writeFile(spotifyCacheFile, JSON.stringify(this.spotifyCredentials, null, 2));
  }

  /**
   * @private
   * @param {number} ms
   * @returns {string}
   */
  msToReadableString(ms) {
    return formatMsToReadable(ms);
  }

  /**
   * @private
   * @param {*} item
   * @returns {SpotifyTags}
   */
  cleanSpotifyItem(item) {
    const releaseDate = item.album?.release_date || '';
    const parsedYear = Number(releaseDate.split('-')[0]);
    const durationMs = Number(item.duration_ms) || 0;
    const artist = item.artists?.[0]?.name || item.album?.artists?.[0]?.name || '';
    const albumArtist = item.album?.artists?.[0]?.name || artist;
    return {
      title: item.name || '',
      artist,
      albumArtist,
      album: item.album?.name || '',
      releaseYear: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      trackNumber: Number(item.track_number) || 1,
      trackCount: Number(item.album?.total_tracks) > 0 ? Number(item.album.total_tracks) : undefined,
      discNumber: Number(item.disc_number) || 1,
      discCount: undefined,
      duration: this.msToReadableString(durationMs),
      durationMs,
      coverUrl: item.album?.images?.[0]?.url || null,
      genre: '',
    };
  }

  /**
   * Check whether an input string looks like a Spotify track URL, URI, or 22-char track ID.
   * @param {string} input
   * @returns {boolean}
   */
  isSpotifyTrackInput(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      return false;
    }
    if (/^spotify:track:[a-zA-Z0-9]+$/i.test(trimmed)) {
      return true;
    }
    if (/^[a-zA-Z0-9]{22}$/.test(trimmed)) {
      return true;
    }
    try {
      const parsedUrl = new URL(trimmed);
      return /(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname) && /\/track\/[a-zA-Z0-9]+/i.test(parsedUrl.pathname);
    } catch {
      return false;
    }
  }

  /**
   * Parse a Spotify track URL, URI, or track ID into `{ trackId, canonicalUrl }`.
   * Supports:
   * - `https://open.spotify.com/track/<id>?si=...`
   * - `https://open.spotify.com/intl-fr/track/<id>`
   * - `spotify:track:<id>`
   * - `<id>`
   * @param {string} input
   * @returns {{ trackId: string, canonicalUrl: string }}
   */
  parseSpotifyTrackUrl(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error('Empty Spotify track URL or ID.');
    }

    const uriMatch = trimmed.match(/^spotify:track:([a-zA-Z0-9]+)$/i);
    if (uriMatch) {
      return {
        trackId: uriMatch[1],
        canonicalUrl: `https://open.spotify.com/track/${uriMatch[1]}`,
      };
    }

    if (/^[a-zA-Z0-9]{15,30}$/.test(trimmed)) {
      return {
        trackId: trimmed,
        canonicalUrl: `https://open.spotify.com/track/${trimmed}`,
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid Spotify track URL or ID: "${trimmed}"`);
    }

    if (!/(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported Spotify hostname: "${parsedUrl.hostname}"`);
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    const trackIndex = segments.findIndex((seg) => seg.toLowerCase() === 'track');
    const trackId = trackIndex !== -1 ? segments[trackIndex + 1] : '';
    if (!trackId || !/^[a-zA-Z0-9]+$/.test(trackId)) {
      throw new Error(`Could not extract a Spotify track ID from URL: "${trimmed}"`);
    }

    return {
      trackId,
      canonicalUrl: `https://open.spotify.com/track/${trackId}`,
    };
  }

  /**
   * Check whether an input string looks like a Spotify playlist URL or URI.
   * @param {string} input
   * @returns {boolean}
   */
  isSpotifyPlaylistInput(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      return false;
    }
    if (/^spotify:playlist:[a-zA-Z0-9]+$/i.test(trimmed)) {
      return true;
    }
    try {
      const parsedUrl = new URL(trimmed);
      return /(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname) && /\/playlist\/[a-zA-Z0-9]+/i.test(parsedUrl.pathname);
    } catch {
      return false;
    }
  }

  /**
   * Parse a Spotify playlist URL, URI, or playlist ID into `{ playlistId, canonicalUrl }`.
   * Supports:
   * - `https://open.spotify.com/playlist/<id>?si=...`
   * - `https://open.spotify.com/intl-fr/playlist/<id>`
   * - `spotify:playlist:<id>`
   * - `<id>`
   * @param {string} input
   * @returns {{ playlistId: string, canonicalUrl: string }}
   */
  parseSpotifyPlaylistUrl(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error('Empty Spotify playlist URL or ID.');
    }

    const uriMatch = trimmed.match(/^spotify:playlist:([a-zA-Z0-9]+)$/i);
    if (uriMatch) {
      return {
        playlistId: uriMatch[1],
        canonicalUrl: `https://open.spotify.com/playlist/${uriMatch[1]}`,
      };
    }

    if (/^[a-zA-Z0-9]{15,30}$/.test(trimmed)) {
      return {
        playlistId: trimmed,
        canonicalUrl: `https://open.spotify.com/playlist/${trimmed}`,
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid Spotify playlist URL or ID: "${trimmed}"`);
    }

    if (!/(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported Spotify hostname: "${parsedUrl.hostname}"`);
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    const playlistIndex = segments.findIndex((seg) => seg.toLowerCase() === 'playlist');
    const playlistId = playlistIndex !== -1 ? segments[playlistIndex + 1] : '';
    if (!playlistId || !/^[a-zA-Z0-9]+$/.test(playlistId)) {
      throw new Error(`Could not extract a Spotify playlist ID from URL: "${trimmed}"`);
    }

    return {
      playlistId,
      canonicalUrl: `https://open.spotify.com/playlist/${playlistId}`,
    };
  }

  /**
   * Convert a Spotify track API object into normalized track metadata with ISRC and allArtists.
   * @private
   * @param {*} data
   * @returns {SpotifyTags & { id: string, isrc: string, allArtists: string[], spotifyUrl: string }}
   */
  formatTrackResponse(data) {
    const cleaned = this.cleanSpotifyItem(data);
    const id = String(data.id || '').trim();
    const allArtists = Array.isArray(data.artists) ? data.artists.map((a) => String(a?.name || '').trim()).filter(Boolean) : [];
    const isrc = String(data.external_ids?.isrc || '').trim();
    return {
      ...cleaned,
      id,
      isrc,
      allArtists,
      spotifyUrl: id ? `https://open.spotify.com/track/${id}` : '',
    };
  }

  /**
   * Fetch basic track title from public Spotify oEmbed endpoint when API credentials are unavailable.
   * @private
   * @param {string} canonicalUrl
   * @returns {Promise<{ title: string, artist: string, albumArtist: string, album: string, releaseYear: undefined, trackNumber: number, trackCount: undefined, discNumber: number, discCount: undefined, duration: string, durationMs: number, coverUrl: string | null, genre: string, isrc: string, allArtists: string[], spotifyUrl: string }>}
   */
  async fetchTrackOembedFallback(canonicalUrl) {
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    const response = await fetch(oembedUrl, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Spotify oEmbed lookup failed (${response.status} ${response.statusText}) and no Spotify API credentials are configured in src/services/spotify.secret.js`);
    }
    const data = await response.json();
    return {
      title: String(data.title || '').trim(),
      artist: '',
      albumArtist: '',
      album: '',
      releaseYear: undefined,
      trackNumber: 1,
      trackCount: undefined,
      discNumber: 1,
      discCount: undefined,
      duration: '0:00',
      durationMs: 0,
      coverUrl: data.thumbnail_url || null,
      genre: '',
      isrc: '',
      allArtists: [],
      spotifyUrl: canonicalUrl,
    };
  }

  /**
   * Fetch full Spotify track metadata (tags, duration, ISRC) from a Spotify track URL, URI, or ID.
   * @param {string} urlOrId
   * @returns {Promise<SpotifyTags & { id: string, isrc: string, allArtists: string[], spotifyUrl: string }>}
   */
  async getTrackByUrlOrId(urlOrId) {
    const { trackId, canonicalUrl } = this.parseSpotifyTrackUrl(urlOrId);

    if (!clientId || !clientSecret) {
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to limited Spotify oEmbed metadata.');
      const fallback = await this.fetchTrackOembedFallback(canonicalUrl);
      return { id: trackId, ...fallback };
    }

    const market = (process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    const accessToken = await this.getAccessToken();
    const response = await fetch(`${spotifyApiBaseUrl}/tracks/${trackId}?market=${encodeURIComponent(market)}`, {
      method: 'GET',
      headers: {
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Unable to fetch Spotify track ${trackId} (${response.status} ${response.statusText}): ${errorBody}`);
    }

    const data = await response.json();
    return {
      ...this.formatTrackResponse(data),
      id: String(data.id || trackId),
      spotifyUrl: canonicalUrl,
    };
  }

  /**
   * Fetch playlist tracks from public Spotify embed page when API credentials are unavailable or API returns 404.
   * @private
   * @param {string} playlistId
   * @param {string} canonicalUrl
   * @param {string} [fallbackReason]
   * @returns {Promise<{ id: string, name: string, owner: string, canonicalUrl: string, source: 'embed', fallbackReason: string, skippedCount: number, tracks: Array<SpotifyTags & { id: string, isrc: string, allArtists: string[], spotifyUrl: string }> }>}
   */
  async fetchPlaylistEmbedFallback(playlistId, canonicalUrl, fallbackReason = '') {
    const embedUrl = `https://open.spotify.com/embed/playlist/${playlistId}`;
    const response = await fetch(embedUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Spotify playlist embed lookup failed (${response.status} ${response.statusText}) for playlist ${playlistId}`);
    }

    const html = await response.text();
    const nextDataMatch = html.match(/<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/i);
    if (!nextDataMatch) {
      throw new Error(`Unable to parse Spotify playlist embed data for playlist ${playlistId}`);
    }

    const nextData = JSON.parse(nextDataMatch[1]);
    const entity = nextData?.props?.pageProps?.state?.data?.entity;
    const trackList = Array.isArray(entity?.trackList) ? entity.trackList : [];
    if (!entity || trackList.length === 0) {
      throw new Error(`No tracks found in Spotify playlist embed for playlist ${playlistId}`);
    }

    const tracks = trackList
      .map((entry) => {
        const uri = String(entry.uri || '');
        const uriMatch = uri.match(/^spotify:track:([a-zA-Z0-9]+)$/i);
        const trackId = uriMatch ? uriMatch[1] : '';
        const durationMs = Number(entry.duration) || 0;
        const subtitle = String(entry.subtitle || '').trim();
        const allArtists = subtitle
          ? subtitle
              .split(',')
              .map((a) => a.trim())
              .filter(Boolean)
          : [];
        const artist = allArtists[0] || subtitle;

        return {
          title: String(entry.title || '').trim(),
          artist,
          albumArtist: artist,
          album: '',
          releaseYear: undefined,
          trackNumber: 1,
          trackCount: undefined,
          discNumber: 1,
          discCount: undefined,
          duration: this.msToReadableString(durationMs),
          durationMs,
          coverUrl: null,
          genre: '',
          id: trackId,
          isrc: '',
          allArtists,
          spotifyUrl: trackId ? `https://open.spotify.com/track/${trackId}` : '',
        };
      })
      .filter((t) => t.title && t.artist);

    return {
      id: playlistId,
      name: String(entity.name || entity.title || 'Spotify Playlist').trim(),
      owner: String(entity.subtitle || '').trim(),
      canonicalUrl,
      source: 'embed',
      fallbackReason,
      skippedCount: Math.max(0, trackList.length - tracks.length),
      tracks,
    };
  }

  /**
   * Fetch all tracks from a Spotify playlist URL, URI, or ID.
   * @param {string} urlOrId
   * @returns {Promise<{ id: string, name: string, owner: string, canonicalUrl: string, source: 'api' | 'embed', fallbackReason: string, skippedCount: number, tracks: Array<SpotifyTags & { id: string, isrc: string, allArtists: string[], spotifyUrl: string }> }>}
   */
  async getPlaylistByUrlOrId(urlOrId) {
    const { playlistId, canonicalUrl } = this.parseSpotifyPlaylistUrl(urlOrId);

    if (!clientId || !clientSecret) {
      const reason = 'missing clientId/clientSecret in src/services/spotify.secret.js';
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to Spotify embed playlist data (max ~100 tracks, no ISRC).');
      return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, reason);
    }

    const market = (process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    const accessToken = await this.getAccessToken();
    const headers = {
      Authorization: accessToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    const initialResponse = await fetch(`${spotifyApiBaseUrl}/playlists/${playlistId}?market=${encodeURIComponent(market)}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (!initialResponse.ok) {
      if (initialResponse.status === 404 || initialResponse.status === 403) {
        const reason = `Spotify API returned ${initialResponse.status}`;
        console.warn(`[WARN] Spotify API returned ${initialResponse.status} for playlist ${playlistId} (common for editorial/algorithmic playlists). Falling back to Spotify embed data.`);
        return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, reason);
      }
      const errorBody = await initialResponse.text();
      throw new Error(`Unable to fetch Spotify playlist ${playlistId} (${initialResponse.status} ${initialResponse.statusText}): ${errorBody}`);
    }

    const playlistData = await initialResponse.json();
    const tracks = [];
    let skippedCount = 0;
    let page = playlistData.tracks;

    while (page) {
      const items = Array.isArray(page.items) ? page.items : [];
      for (const entry of items) {
        const track = entry?.track;
        if (!track || track.is_local || track.type !== 'track' || !track.name) {
          skippedCount += 1;
          continue;
        }
        tracks.push(this.formatTrackResponse(track));
      }

      if (!page.next) {
        break;
      }

      const nextResponse = await fetch(page.next, { method: 'GET', headers, signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
      if (!nextResponse.ok) {
        const errorBody = await nextResponse.text();
        throw new Error(`Unable to fetch next page of Spotify playlist ${playlistId} (${nextResponse.status} ${nextResponse.statusText}): ${errorBody}`);
      }
      page = await nextResponse.json();
    }

    return {
      id: String(playlistData.id || playlistId),
      name: String(playlistData.name || 'Spotify Playlist').trim(),
      owner: String(playlistData.owner?.display_name || playlistData.owner?.id || '').trim(),
      canonicalUrl,
      source: 'api',
      fallbackReason: '',
      skippedCount,
      tracks,
    };
  }

  /**
   * @returns {Promise<void>}
   */
  async init() {
    if (!clientId || !clientSecret) {
      return;
    }
    const isSpotifyCacheFileExists = await isFileExists(spotifyCacheFile);
    if (isSpotifyCacheFileExists) {
      try {
        const spotifyCredentials = JSON.parse((await readFile(spotifyCacheFile)).toString());
        if (spotifyCredentials.accessToken && Number(spotifyCredentials.expirationDate) > Date.now()) {
          this.spotifyCredentials.accessToken = spotifyCredentials.accessToken;
          this.spotifyCredentials.expirationDate = Number(spotifyCredentials.expirationDate);
          return;
        }
      } catch {
        // Ignore corrupted cache file and refresh token
      }
    }
    console.log('SpotifyService:init:refreshAccessToken');
    await this.refreshAccessToken();
  }

  /**
   * @param {SpotifyQueryParams} queryParams
   * @returns {Promise<SpotifyTags[]>}
   */
  async searchForItem({ artist, album, track }) {
    const queryParts = [];
    if (track) {
      queryParts.push(`track:${track}`);
    }
    if (artist) {
      queryParts.push(`artist:${artist}`);
    }
    if (album) {
      queryParts.push(`album:${album}`);
    }
    if (queryParts.length === 0) {
      throw new Error('At least one of track, artist, or album is required to search Spotify.');
    }

    const market = (process.env.SPOTIFY_MARKET || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    const searchParams = new URLSearchParams({
      q: queryParts.join(' '),
      type: 'track',
      market,
      limit: '25',
    });
    console.log('SpotifyService:searchForItem:', { query: queryParts.join(' '), market });

    const accessToken = await this.getAccessToken();
    const response = await fetch(`${spotifyApiBaseUrl}/search?${searchParams.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Unable to search Spotify (${response.status} ${response.statusText}): ${errorBody}`);
    }

    const data = await response.json();
    await writeFile(spotifyResultsFile, JSON.stringify(data, null, 2));
    const items = data.tracks?.items || [];
    return items.map((rawItem) => this.cleanSpotifyItem(rawItem));
  }

  /**
   * @private
   * @param {number | null | undefined} audioDurationSec
   * @param {number | undefined} trackDurationMs
   * @returns {{ deltaSec: number | null, isMismatch: boolean, label: string }}
   */
  getDurationDelta(audioDurationSec, trackDurationMs) {
    return computeDurationDelta(audioDurationSec, trackDurationMs);
  }

  /**
   * @param {SpotifyTags[]} results
   * @param {{ audioDurationSec?: number | null, auto?: boolean, allowActions?: boolean }} [options]
   * @returns {Promise<SpotifyTags | { action: 'retry' | 'local_fallback' | 'pass' }>}
   */
  async selectTagsFromResults(results, options = {}) {
    if (!results || results.length === 0) {
      throw new Error('No tracks found on Spotify for the given query.');
    }

    const { audioDurationSec = null, auto = false, allowActions = false } = options;
    const rankedResults = [...results]
      .map((result, originalIndex) => {
        const delta = this.getDurationDelta(audioDurationSec, result.durationMs);
        const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
        return { result, originalIndex, delta, bucket };
      })
      .sort((a, b) => a.bucket - b.bucket || a.originalIndex - b.originalIndex);

    if (auto) {
      const picked = rankedResults[0];
      if (picked.delta.deltaSec !== null && picked.delta.isMismatch) {
        console.warn(`[WARN] Duration mismatch (${picked.delta.label}): local audio is ${audioDurationSec.toFixed(1)}s vs Spotify ${(picked.result.durationMs / 1000).toFixed(1)}s.`);
      }
      return picked.result;
    }

    const choices = rankedResults.map(({ result, delta }, index) => {
      const deltaInfo = delta.label ? ` (${delta.label})` : '';
      return {
        title: `#${String(index + 1).padStart(2, '0')}: ${result.title} - ${result.artist} - ${result.album} - ${result.releaseYear ?? 'N/A'} - #${result.trackNumber} - ${result.duration}${deltaInfo}`,
        value: index,
      };
    });

    if (allowActions) {
      choices.push(
        { title: '[Retry] Refine artist / title / album search query...', value: '__retry__' },
        { title: '[Fallback] Use local YouTube/Spotify metadata without Spotify search tags', value: '__local_fallback__' },
        { title: '[Pass] Skip / pass this track', value: '__pass__' },
      );
    }

    let cancelled = false;
    const { selectedTags } = await prompts(
      [
        {
          type: 'select',
          name: 'selectedTags',
          message: 'Select tags from Spotify:',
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
      throw new Error('Spotify tag selection was cancelled by user.');
    }

    if (selectedTags === '__retry__') {
      return { action: 'retry' };
    }
    if (selectedTags === '__local_fallback__') {
      return { action: 'local_fallback' };
    }
    if (selectedTags === '__pass__') {
      return { action: 'pass' };
    }

    const picked = rankedResults[selectedTags];
    if (picked.delta.deltaSec !== null && picked.delta.isMismatch) {
      console.warn(`[WARN] Duration mismatch (${picked.delta.label}): local audio is ${audioDurationSec.toFixed(1)}s vs Spotify ${(picked.result.durationMs / 1000).toFixed(1)}s.`);
    }

    return picked.result;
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
  SpotifyService,
  spotifyService: SpotifyService.getInstance(),
};
