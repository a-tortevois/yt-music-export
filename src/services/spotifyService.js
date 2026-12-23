let spotifySecret = {};
try {
  spotifySecret = require('./spotify.secret');
} catch {
  spotifySecret = {};
}
const { clientId, clientSecret } = spotifySecret;
const { SEARCH_LIMIT, rankByDuration } = require('../helpers/mediaHelper');
const { createNetworkError, fetchWithTimeout, urlHasHostname } = require('../helpers/networkHelper');
const { EMBED_NEXT_DATA, SPOTIFY_BARE_ID, SPOTIFY_HOSTNAME, SPOTIFY_ID, SPOTIFY_URI_SCHEME, spotifyPathPattern, spotifyUriPattern } = require('../helpers/patterns');

const spotifyApiBaseUrl = 'https://api.spotify.com/v1';

/** @returns {string} */
const getMarket = () => (process.env.SPOTIFY_MARKET || process.env.ITUNES_COUNTRY || 'FR').trim().toUpperCase();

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
    const init = {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    };
    const response = await fetchWithTimeout('https://accounts.spotify.com/api/token', init, 'Network error while refreshing the Spotify access token');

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
   * @private
   * @returns {Promise<Record<string, string>>}
   */
  async getAuthHeaders() {
    return { Authorization: await this.getAccessToken(), Accept: 'application/json' };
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
   * Check whether an input is a Spotify URI or `open.spotify.com` URL (bare IDs are not recognized).
   * @param {string} input
   * @returns {boolean}
   */
  isSpotifyUrl(input) {
    const trimmed = String(input || '').trim();
    return SPOTIFY_URI_SCHEME.test(trimmed) || urlHasHostname(trimmed, SPOTIFY_HOSTNAME);
  }

  /**
   * @param {string} input
   * @param {'track' | 'album' | 'playlist'} type
   * @returns {boolean} Whether `input` is a Spotify URI or URL of this resource type.
   */
  isSpotifyResource(input, type) {
    const trimmed = String(input || '').trim();
    if (spotifyUriPattern(type).test(trimmed)) {
      return true;
    }
    return urlHasHostname(trimmed, SPOTIFY_HOSTNAME) && spotifyPathPattern(type).test(new URL(trimmed).pathname);
  }

  /**
   * Parse a Spotify URL, URI, or bare ID of one resource type.
   * @param {string} input
   * @param {'track' | 'album' | 'playlist'} type
   * @returns {{ id: string, canonicalUrl: string }}
   */
  parseSpotifyUrl(input, type) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error(`Empty Spotify ${type} URL or ID.`);
    }
    const toResource = (id) => ({ id, canonicalUrl: `https://open.spotify.com/${type}/${id}` });

    const uriMatch = trimmed.match(spotifyUriPattern(type));
    if (uriMatch) {
      return toResource(uriMatch[1]);
    }
    if (SPOTIFY_BARE_ID.test(trimmed)) {
      return toResource(trimmed);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid Spotify ${type} URL or ID: "${trimmed}"`);
    }
    if (!SPOTIFY_HOSTNAME.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported Spotify hostname: "${parsedUrl.hostname}"`);
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    const typeIndex = segments.findIndex((seg) => seg.toLowerCase() === type);
    const id = typeIndex !== -1 ? segments[typeIndex + 1] : '';
    if (!id || !SPOTIFY_ID.test(id)) {
      throw new Error(`Could not extract a Spotify ${type} ID from URL: "${trimmed}"`);
    }
    return toResource(id);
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
    const response = await fetchWithTimeout(url, { method: 'GET', headers }, `Network error while contacting Spotify (${contextLabel})`);

    if (response.status === 429) {
      throw createNetworkError(`Spotify API rate limit reached (429) during ${contextLabel}. Please wait and retry.`, {
        status: response.status,
        isRateLimit: true,
      });
    }
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw createNetworkError(`Spotify API error during ${contextLabel} (${response.status} ${response.statusText}): ${errorBody}`, {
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
    const response = await fetchWithTimeout(oembedUrl, { method: 'GET', headers: { Accept: 'application/json' } }, 'Spotify oEmbed network error');
    if (!response.ok) {
      throw createNetworkError(`Spotify oEmbed lookup failed (${response.status} ${response.statusText}) and no Spotify API credentials are configured in src/services/spotify.secret.js`, { status: response.status });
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
    const { id: trackId, canonicalUrl } = this.parseSpotifyUrl(urlOrId, 'track');

    if (!clientId || !clientSecret) {
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to limited Spotify oEmbed metadata.');
      const fallback = await this.fetchTrackOembedFallback(canonicalUrl);
      return { id: trackId, sourceId: trackId, ...fallback };
    }

    const headers = await this.getAuthHeaders();
    const data = await this.fetchSpotifyJson(`${spotifyApiBaseUrl}/tracks/${trackId}?market=${encodeURIComponent(getMarket())}`, headers, `track ${trackId}`);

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
   * @returns {Promise<{ id: string, name: string, owner: string, canonicalUrl: string, source: 'embed', fallbackReason: string, skippedCount: number, tracks: Array<TrackMetadata & { id: string, spotifyUrl: string }> }>}
   */
  async fetchPlaylistEmbedFallback(playlistId, canonicalUrl, fallbackReason = '') {
    const embedUrl = `https://open.spotify.com/embed/playlist/${playlistId}`;
    const response = await fetchWithTimeout(embedUrl, { method: 'GET', headers: { Accept: 'text/html' } }, `Network error while fetching the Spotify playlist embed ${playlistId}`);
    if (!response.ok) {
      throw new Error(`Spotify playlist embed lookup failed (${response.status} ${response.statusText}) for playlist ${playlistId}`);
    }

    const html = await response.text();
    const nextDataMatch = html.match(EMBED_NEXT_DATA);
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
      const uriMatch = uri.match(spotifyUriPattern('track'));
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
    const { id: playlistId, canonicalUrl } = this.parseSpotifyUrl(urlOrId, 'playlist');

    if (!clientId || !clientSecret) {
      const reason = 'missing clientId/clientSecret in src/services/spotify.secret.js';
      console.warn('[WARN] Spotify clientId/clientSecret not configured in src/services/spotify.secret.js. Falling back to Spotify embed playlist data (max ~100 tracks, no ISRC).');
      return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, reason);
    }

    const headers = await this.getAuthHeaders();

    let playlistData;
    try {
      playlistData = await this.fetchSpotifyJson(`${spotifyApiBaseUrl}/playlists/${playlistId}?market=${encodeURIComponent(getMarket())}`, headers, `playlist ${playlistId}`);
    } catch (err) {
      if (err.status !== 404 && err.status !== 403) {
        throw err;
      }
      console.warn(`[WARN] Spotify API returned ${err.status} for playlist ${playlistId} (common for editorial/algorithmic playlists). Falling back to Spotify embed data.`);
      return this.fetchPlaylistEmbedFallback(playlistId, canonicalUrl, `Spotify API returned ${err.status}`);
    }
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
    const { id: albumId, canonicalUrl } = this.parseSpotifyUrl(urlOrId, 'album');
    if (!this.hasCredentials()) {
      throw new Error('Spotify albums require clientId/clientSecret in src/services/spotify.secret.js');
    }

    const market = encodeURIComponent(getMarket());
    const headers = await this.getAuthHeaders();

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

    const market = getMarket();
    const searchParams = new URLSearchParams({
      q: queryParts.join(' '),
      type: 'track',
      market,
      limit: String(SEARCH_LIMIT),
    });
    console.log('SpotifyService:searchForItem:', { query: queryParts.join(' '), market });

    const headers = await this.getAuthHeaders();
    const data = await this.fetchSpotifyJson(`${spotifyApiBaseUrl}/search?${searchParams.toString()}`, headers, 'search');

    const items = data.tracks?.items || [];
    return items.slice(0, SEARCH_LIMIT).map((rawItem) => this.formatTrackResponse(rawItem));
  }

  /**
   * Rank Spotify candidates against an optional reference duration (in ms), preserving relevance order within buckets.
   * @param {TrackMetadata[]} results
   * @param {number | null | undefined} referenceDurationMs
   * @param {string} [referenceLabel]
   * @returns {Array<{ result: TrackMetadata, originalIndex: number, delta: DurationComparison, bucket: number }>}
   */
  rankCandidates(results, referenceDurationMs = null, referenceLabel = 'source') {
    return rankByDuration(results, referenceDurationMs, referenceLabel);
  }
}

module.exports = {
  SpotifyService,
  spotifyService: SpotifyService.getInstance(),
};
