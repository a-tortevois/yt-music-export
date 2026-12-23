let spotifySecret = {};
try {
  spotifySecret = require('./spotify.secret');
} catch {
  spotifySecret = {};
}
const { clientId, clientSecret } = spotifySecret;
const { DEFAULT_FETCH_TIMEOUT_MS, downloadCoverFromUrl: downloadCoverBuffer, getDurationDelta: computeDurationDelta } = require('../helpers/mediaHelper');

const spotifyApiBaseUrl = 'https://api.spotify.com/v1';

/**
 * Create an Error marked as network/rate-limit so callers never confuse it with "no match found".
 * @param {string} message
 * @param {{ status?: number, isRateLimit?: boolean, cause?: unknown }} [meta]
 * @returns {Error & { isNetworkError: boolean, isRateLimit: boolean, status?: number }}
 */
const createSpotifyNetworkError = (message, meta = {}) => {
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
  }

  /**
   * Map a raw Spotify track object into `TrackMetadata` (without inventing missing fields).
   * @param {*} item
   * @returns {TrackMetadata}
   */
  cleanSpotifyItem(item) {
    const releaseDate = item.album?.release_date || '';
    const parsedYear = Number(releaseDate.split('-')[0]);
    const rawDurationMs = Number(item.duration_ms);
    const durationMs = Number.isFinite(rawDurationMs) && rawDurationMs > 0 ? rawDurationMs : undefined;
    const allArtists = Array.isArray(item.artists) ? item.artists.map((a) => String(a?.name || '').trim()).filter(Boolean) : [];
    const artist = allArtists[0] || String(item.album?.artists?.[0]?.name || '').trim();
    const albumArtist = String(item.album?.artists?.[0]?.name || '').trim() || undefined;
    const album = String(item.album?.name || '').trim() || undefined;
    const rawTrackNumber = Number(item.track_number);
    const rawTrackCount = Number(item.album?.total_tracks);
    const rawDiscNumber = Number(item.disc_number);
    const id = String(item.id || '').trim() || undefined;
    const isrc = String(item.external_ids?.isrc || '').trim() || undefined;

    return {
      title: String(item.name || '').trim(),
      artist,
      albumArtist,
      album,
      releaseYear: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      trackNumber: Number.isFinite(rawTrackNumber) && rawTrackNumber > 0 ? rawTrackNumber : undefined,
      trackCount: Number.isFinite(rawTrackCount) && rawTrackCount > 0 ? rawTrackCount : undefined,
      discNumber: Number.isFinite(rawDiscNumber) && rawDiscNumber > 0 ? rawDiscNumber : undefined,
      discCount: undefined,
      durationMs,
      coverUrl: item.album?.images?.[0]?.url || null,
      genre: undefined,
      isrc,
      allArtists,
      source: 'spotify',
      sourceId: id,
    };
  }

  /**
   * Check whether an input string looks like a Spotify album URL or URI.
   * @param {string} input
   * @returns {boolean}
   */
  isSpotifyAlbumInput(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      return false;
    }
    if (/^spotify:album:[a-zA-Z0-9]+$/i.test(trimmed)) {
      return true;
    }
    try {
      const parsedUrl = new URL(trimmed);
      return /(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname) && /\/album\/[a-zA-Z0-9]+/i.test(parsedUrl.pathname);
    } catch {
      return false;
    }
  }

  /**
   * Parse a Spotify album URL, URI, or album ID into `{ albumId, canonicalUrl }`.
   * @param {string} input
   * @returns {{ albumId: string, canonicalUrl: string }}
   */
  parseSpotifyAlbumUrl(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error('Empty Spotify album URL or ID.');
    }

    const uriMatch = trimmed.match(/^spotify:album:([a-zA-Z0-9]+)$/i);
    if (uriMatch) {
      return {
        albumId: uriMatch[1],
        canonicalUrl: `https://open.spotify.com/album/${uriMatch[1]}`,
      };
    }

    if (/^[a-zA-Z0-9]{15,30}$/.test(trimmed)) {
      return {
        albumId: trimmed,
        canonicalUrl: `https://open.spotify.com/album/${trimmed}`,
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid Spotify album URL or ID: "${trimmed}"`);
    }

    if (!/(^|\.)open\.spotify\.com$/i.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported Spotify hostname: "${parsedUrl.hostname}"`);
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    const albumIndex = segments.findIndex((seg) => seg.toLowerCase() === 'album');
    const albumId = albumIndex !== -1 ? segments[albumIndex + 1] : '';
    if (!albumId || !/^[a-zA-Z0-9]+$/.test(albumId)) {
      throw new Error(`Could not extract a Spotify album ID from URL: "${trimmed}"`);
    }

    return {
      albumId,
      canonicalUrl: `https://open.spotify.com/album/${albumId}`,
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
   * Convert a Spotify track API object into normalized TrackMetadata with ISRC, allArtists, and spotifyUrl.
   * @param {*} data
   * @returns {TrackMetadata & { id: string, spotifyUrl: string }}
   */
  formatTrackResponse(data) {
    const cleaned = this.cleanSpotifyItem(data);
    const id = String(data.id || '').trim();
    return {
      ...cleaned,
      id,
      spotifyUrl: id ? `https://open.spotify.com/track/${id}` : '',
    };
  }

  /**
   * Perform a Spotify Web API GET request, tagging network/rate-limit errors distinctly.
   * @private
   * @param {string} url
   * @param {Record<string, string>} headers
   * @param {string} contextLabel
   * @returns {Promise<*>}
   */
  async fetchSpotifyJson(url, headers, contextLabel) {
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw createSpotifyNetworkError(`Network error while contacting Spotify (${contextLabel}): ${err?.message || String(err)}`, { cause: err });
    }

    if (response.status === 429) {
      throw createSpotifyNetworkError(`Spotify API rate limit reached (429) during ${contextLabel}. Please wait and retry.`, {
        status: response.status,
        isRateLimit: true,
      });
    }
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw createSpotifyNetworkError(`Spotify API error during ${contextLabel} (${response.status} ${response.statusText}): ${errorBody}`, {
        status: response.status,
      });
    }

    return response.json();
  }

  /**
   * Fetch basic track title from public Spotify oEmbed endpoint when API credentials are unavailable.
   * @private
   * @param {string} canonicalUrl
   * @returns {Promise<TrackMetadata & { spotifyUrl: string }>}
   */
  async fetchTrackOembedFallback(canonicalUrl) {
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    let response;
    try {
      response = await fetch(oembedUrl, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
    } catch (err) {
      throw createSpotifyNetworkError(`Spotify oEmbed network error: ${err?.message || String(err)}`, { cause: err });
    }
    if (!response.ok) {
      throw createSpotifyNetworkError(`Spotify oEmbed lookup failed (${response.status} ${response.statusText}) and no Spotify API credentials are configured in src/services/spotify.secret.js`, { status: response.status });
    }
    const data = await response.json();
    return {
      title: String(data.title || '').trim(),
      artist: '',
      albumArtist: undefined,
      album: undefined,
      releaseYear: undefined,
      trackNumber: undefined,
      trackCount: undefined,
      discNumber: undefined,
      discCount: undefined,
      durationMs: undefined,
      coverUrl: data.thumbnail_url || null,
      genre: undefined,
      isrc: undefined,
      allArtists: [],
      source: 'spotify',
      spotifyUrl: canonicalUrl,
    };
  }

  /**
   * Fetch full Spotify track metadata (tags, duration, ISRC) from a Spotify track URL, URI, or ID.
   * @param {string} urlOrId
   * @returns {Promise<TrackMetadata & { id: string, spotifyUrl: string }>}
   */
  async getTrackByUrlOrId(urlOrId) {
    const { trackId, canonicalUrl } = this.parseSpotifyTrackUrl(urlOrId);

    if (!clientId || !clientSecret) {
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to limited Spotify oEmbed metadata.');
      const fallback = await this.fetchTrackOembedFallback(canonicalUrl);
      return { id: trackId, sourceId: trackId, ...fallback };
    }

    const market = (process.env.SPOTIFY_MARKET || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    const accessToken = await this.getAccessToken();
    const data = await this.fetchSpotifyJson(
      `${spotifyApiBaseUrl}/tracks/${trackId}?market=${encodeURIComponent(market)}`,
      {
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      `track ${trackId}`,
    );

    return {
      ...this.formatTrackResponse(data),
      id: String(data.id || trackId),
      sourceId: String(data.id || trackId),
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

    const mapped = trackList.map((entry) => {
      const uri = String(entry.uri || '');
      const uriMatch = uri.match(/^spotify:track:([a-zA-Z0-9]+)$/i);
      const trackId = uriMatch ? uriMatch[1] : '';
      const rawDuration = Number(entry.duration);
      const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : undefined;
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
        albumArtist: undefined,
        album: undefined,
        releaseYear: undefined,
        trackNumber: undefined,
        trackCount: undefined,
        discNumber: undefined,
        discCount: undefined,
        durationMs,
        coverUrl: null,
        genre: undefined,
        id: trackId,
        source: 'spotify',
        sourceId: trackId || undefined,
        isrc: undefined,
        allArtists,
        spotifyUrl: trackId ? `https://open.spotify.com/track/${trackId}` : '',
      };
    });
    const isUsable = (t) => Boolean(t.title && t.artist);
    const tracks = mapped.filter(isUsable);
    const unavailableTracks = mapped.flatMap((t, idx) => (isUsable(t) ? [] : [{ index: idx + 1, title: t.title || '(unavailable entry)', reason: 'missing_title_or_artist' }]));

    return {
      id: playlistId,
      name: String(entity.name || entity.title || 'Spotify Playlist').trim(),
      owner: String(entity.subtitle || '').trim(),
      canonicalUrl,
      source: 'embed',
      fallbackReason,
      skippedCount: unavailableTracks.length,
      unavailableTracks,
      tracks,
    };
  }

  /**
   * Fetch all tracks from a Spotify playlist URL, URI, or ID.
   * Handles pagination and unavailable/local/unplayable tracks while preserving order.
   * @param {string} urlOrId
   * @returns {Promise<{ id: string, name: string, owner: string, canonicalUrl: string, source: 'api' | 'embed', fallbackReason: string, skippedCount: number, unavailableTracks: Array<{ index: number, title: string, reason: string }>, tracks: Array<TrackMetadata & { id: string, spotifyUrl: string }> }>}
   */
  async getPlaylistByUrlOrId(urlOrId) {
    const { playlistId, canonicalUrl } = this.parseSpotifyPlaylistUrl(urlOrId);

    if (!clientId || !clientSecret) {
      const reason = 'missing clientId/clientSecret in src/services/spotify.secret.js';
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to Spotify embed playlist data (max ~100 tracks, no ISRC).');
      return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, reason);
    }

    const market = (process.env.SPOTIFY_MARKET || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();
    const accessToken = await this.getAccessToken();
    const headers = {
      Authorization: accessToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    let initialResponse;
    try {
      initialResponse = await fetch(`${spotifyApiBaseUrl}/playlists/${playlistId}?market=${encodeURIComponent(market)}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw createSpotifyNetworkError(`Network error while fetching Spotify playlist ${playlistId}: ${err?.message || String(err)}`, { cause: err });
    }

    if (!initialResponse.ok) {
      if (initialResponse.status === 404 || initialResponse.status === 403) {
        const reason = `Spotify API returned ${initialResponse.status}`;
        console.warn(`[WARN] Spotify API returned ${initialResponse.status} for playlist ${playlistId} (common for editorial/algorithmic playlists). Falling back to Spotify embed data.`);
        return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, reason);
      }
      const errorBody = await initialResponse.text().catch(() => '');
      throw createSpotifyNetworkError(`Unable to fetch Spotify playlist ${playlistId} (${initialResponse.status} ${initialResponse.statusText}): ${errorBody}`, {
        status: initialResponse.status,
        isRateLimit: initialResponse.status === 429,
      });
    }

    const playlistData = await initialResponse.json();
    const tracks = [];
    const unavailableTracks = [];
    let skippedCount = 0;
    let position = 0;
    let page = playlistData.tracks;

    while (page) {
      const items = Array.isArray(page.items) ? page.items : [];
      for (const entry of items) {
        position += 1;
        const track = entry?.track;
        if (!track || track.is_local || track.type !== 'track' || !track.name) {
          skippedCount += 1;
          unavailableTracks.push({
            index: position,
            title: track?.name || '(unavailable entry)',
            reason: track?.is_local ? 'local_file' : 'non_track_or_removed',
          });
          continue;
        }
        if (track.is_playable === false) {
          skippedCount += 1;
          unavailableTracks.push({
            index: position,
            title: track.name,
            reason: `unplayable (${track.restrictions?.reason || 'market_restriction'})`,
          });
          continue;
        }
        tracks.push(this.formatTrackResponse(track));
      }

      if (!page.next) {
        break;
      }

      page = await this.fetchSpotifyJson(page.next, headers, `playlist ${playlistId} next page`);
    }

    return {
      id: String(playlistData.id || playlistId),
      name: String(playlistData.name || 'Spotify Playlist').trim(),
      owner: String(playlistData.owner?.display_name || playlistData.owner?.id || '').trim(),
      canonicalUrl,
      source: 'api',
      fallbackReason: '',
      skippedCount,
      unavailableTracks,
      tracks,
    };
  }

  /**
   * Fetch all tracks of a Spotify album: paginate `/albums/{id}/tracks`, then batch-fetch full track
   * objects (`/tracks?ids=`, 50 per call) so album tags and ISRCs are preserved. Order is preserved.
   * @param {string} urlOrId
   * @returns {Promise<{ id: string, name: string, artist: string, canonicalUrl: string, unavailableTracks: Array<{ index: number, title: string, reason: string }>, tracks: Array<TrackMetadata & { id: string, spotifyUrl: string }> }>}
   */
  async getAlbumByUrlOrId(urlOrId) {
    const { albumId, canonicalUrl } = this.parseSpotifyAlbumUrl(urlOrId);
    if (!this.hasCredentials()) {
      throw new Error('Spotify albums require clientId/clientSecret in src/services/spotify.secret.js');
    }

    const market = encodeURIComponent((process.env.SPOTIFY_MARKET || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase());
    const headers = { Authorization: await this.getAccessToken(), Accept: 'application/json' };

    const album = await this.fetchSpotifyJson(`${spotifyApiBaseUrl}/albums/${albumId}?market=${market}`, headers, `album ${albumId}`);

    const entries = [];
    let nextUrl = `${spotifyApiBaseUrl}/albums/${albumId}/tracks?market=${market}&limit=50`;
    while (nextUrl) {
      const page = await this.fetchSpotifyJson(nextUrl, headers, `album ${albumId} tracks`);
      entries.push(...(page.items || []));
      nextUrl = page.next;
    }

    const ids = entries.map((entry) => entry?.id).filter(Boolean);
    const fullById = new Map();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const data = await this.fetchSpotifyJson(`${spotifyApiBaseUrl}/tracks?ids=${chunk.join(',')}&market=${market}`, headers, `album ${albumId} track details`);
      // Results come back in request order; with `market`, a relinked track may carry a different ID.
      for (const [idx, track] of (data.tracks || []).entries()) {
        fullById.set(chunk[idx], track);
      }
    }

    const tracks = [];
    const unavailableTracks = [];
    entries.forEach((entry, idx) => {
      const track = fullById.get(entry?.id);
      let reason = '';
      if (entry?.is_local || track?.is_local) {
        reason = 'local_file';
      } else if (!track) {
        reason = 'non_track_or_removed';
      } else if (track.is_playable === false) {
        reason = `unplayable (${track.restrictions?.reason || 'market_restriction'})`;
      }
      if (reason) {
        unavailableTracks.push({ index: idx + 1, title: entry?.name || '(unavailable entry)', reason });
        return;
      }
      tracks.push(this.formatTrackResponse(track));
    });

    return {
      id: String(album.id || albumId),
      name: String(album.name || 'Spotify Album').trim(),
      artist: String(album.artists?.[0]?.name || '').trim(),
      canonicalUrl,
      unavailableTracks,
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
    await this.getAccessToken();
  }

  /**
   * Search Spotify tracks matching artist / album / track (returns up to 25 items with ISRC & allArtists).
   * @param {SpotifyQueryParams} queryParams
   * @returns {Promise<Array<TrackMetadata & { id: string, spotifyUrl: string }>>}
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
    const data = await this.fetchSpotifyJson(
      `${spotifyApiBaseUrl}/search?${searchParams.toString()}`,
      {
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      'search',
    );

    const items = data.tracks?.items || [];
    return items.slice(0, 25).map((rawItem) => this.formatTrackResponse(rawItem));
  }

  /**
   * Compute duration delta between a candidate/actual duration (sec) and reference duration (ms).
   * @param {number | null | undefined} audioDurationSec
   * @param {number | undefined} trackDurationMs
   * @param {string} [referenceLabel]
   * @returns {DurationComparison}
   */
  getDurationDelta(audioDurationSec, trackDurationMs, referenceLabel = '') {
    return computeDurationDelta(audioDurationSec, trackDurationMs, referenceLabel);
  }

  /**
   * Rank Spotify candidates against an optional reference duration (in ms), preserving relevance order within buckets.
   * @param {TrackMetadata[]} results
   * @param {number | null | undefined} referenceDurationMs
   * @param {string} [referenceLabel]
   * @returns {Array<{ result: TrackMetadata, originalIndex: number, delta: DurationComparison, bucket: number }>}
   */
  rankCandidates(results, referenceDurationMs = null, referenceLabel = 'source') {
    return [...(results || [])]
      .slice(0, 25)
      .map((result, originalIndex) => {
        const delta = this.getDurationDelta(result.durationMs / 1000, referenceDurationMs, referenceLabel);
        const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
        return { result, originalIndex, delta, bucket };
      })
      .sort((a, b) => a.bucket - b.bucket || a.originalIndex - b.originalIndex);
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
  createSpotifyNetworkError,
  spotifyService: SpotifyService.getInstance(),
};
