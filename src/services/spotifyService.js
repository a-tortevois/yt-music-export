const { readFile } = require('node:fs/promises');
const path = require('node:path');

const prompts = require('prompts');

const { clientId, clientSecret } = require('./spotify.secret');
const { isFileExists, writeFile } = require('../helpers/fsHelper');

const spotifyCacheFile = path.join(__dirname, '../../.cache/spotify.json');
const spotifyResultsFile = path.join(__dirname, '../../.cache/spotifyResults.json');
const spotifyApiBaseUrl = 'https://api.spotify.com/v1';
const DURATION_WARN_THRESHOLD_SEC = 2.5;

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
    const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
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
   * @returns {Promise<void>}
   */
  async init() {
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

    const searchParams = new URLSearchParams({
      q: queryParts.join(' '),
      type: 'track',
      market: 'FR',
      limit: '25',
    });
    console.log('SpotifyService:searchForItem:', { query: queryParts.join(' ') });

    const accessToken = await this.getAccessToken();
    const response = await fetch(`${spotifyApiBaseUrl}/search?${searchParams.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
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
    if (!Number.isFinite(audioDurationSec) || audioDurationSec <= 0 || !Number.isFinite(trackDurationMs) || trackDurationMs <= 0) {
      return { deltaSec: null, isMismatch: false, label: '' };
    }
    const deltaSec = audioDurationSec - trackDurationMs / 1000;
    const sign = deltaSec >= 0 ? '+' : '';
    const isMismatch = Math.abs(deltaSec) > DURATION_WARN_THRESHOLD_SEC;
    return {
      deltaSec,
      isMismatch,
      label: `Δ ${sign}${deltaSec.toFixed(1)}s${isMismatch ? ' [!]' : ''}`,
    };
  }

  /**
   * @param {SpotifyTags[]} results
   * @param {{ audioDurationSec?: number | null }} [options]
   * @returns {Promise<SpotifyTags>}
   */
  async selectTagsFromResults(results, options = {}) {
    if (!results || results.length === 0) {
      throw new Error('No tracks found on Spotify for the given query.');
    }

    const { audioDurationSec = null } = options;
    const rankedResults = [...results]
      .map((result, originalIndex) => {
        const delta = this.getDurationDelta(audioDurationSec, result.durationMs);
        const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
        return { result, originalIndex, delta, bucket };
      })
      .sort((a, b) => a.bucket - b.bucket || a.originalIndex - b.originalIndex);

    const choices = rankedResults.map(({ result, delta }, index) => {
      const deltaInfo = delta.label ? ` (${delta.label})` : '';
      return {
        title: `#${String(index + 1).padStart(2, '0')}: ${result.title} - ${result.artist} - ${result.album} - ${result.releaseYear ?? 'N/A'} - #${result.trackNumber} - ${result.duration}${deltaInfo}`,
        value: index,
      };
    });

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
    if (!coverUrl) {
      return null;
    }

    const response = await fetch(coverUrl);
    if (!response.ok) {
      throw new Error(`Failed to download cover image (${response.status} ${response.statusText})`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    await writeFile(coverFile, buffer);
    console.log('Cover image downloaded successfully');
    return coverFile;
  }
}

module.exports = {
  SpotifyService,
  spotifyService: SpotifyService.getInstance(),
};
