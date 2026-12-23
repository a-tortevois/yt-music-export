const { itunesService } = require('../services/itunesService');
const { spotifyService } = require('../services/spotifyService');
const { ytdlService } = require('../services/youtubeDownloadService');

/**
 * Detect provider, resourceType, resourceId, and optional storefront from a URL or URI.
 * @param {string} rawUrl
 * @returns {{ provider: 'spotify' | 'apple' | 'youtube', resourceType: 'track' | 'album' | 'playlist' | 'video', resourceId: string, storefront?: string, searchHint?: string }}
 */
const parseUrlInput = (rawUrl) => {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Empty --url value.');
  }

  if (spotifyService.isSpotifyPlaylistInput(trimmed)) {
    const { playlistId } = spotifyService.parseSpotifyPlaylistUrl(trimmed);
    return { provider: 'spotify', resourceType: 'playlist', resourceId: playlistId };
  }
  if (spotifyService.isSpotifyAlbumInput(trimmed)) {
    const { albumId } = spotifyService.parseSpotifyAlbumUrl(trimmed);
    return { provider: 'spotify', resourceType: 'album', resourceId: albumId };
  }
  if (spotifyService.isSpotifyTrackInput(trimmed) && /^spotify:track:|open\.spotify\.com/i.test(trimmed)) {
    const { trackId } = spotifyService.parseSpotifyTrackUrl(trimmed);
    return { provider: 'spotify', resourceType: 'track', resourceId: trackId };
  }
  if (itunesService.isAppleMusicUrl(trimmed)) {
    const parsed = itunesService.parseItunesUrl(trimmed);
    if (parsed.resourceType === 'unknown') {
      throw new Error(`Could not determine whether Apple Music URL is a track or album: "${trimmed}"`);
    }
    return {
      provider: 'apple',
      resourceType: parsed.resourceType,
      resourceId: parsed.id,
      storefront: parsed.country,
      ...(parsed.searchHint ? { searchHint: parsed.searchHint } : {}),
    };
  }
  if (ytdlService.isYoutubeUrl(trimmed)) {
    const { videoId } = ytdlService.parseYoutubeVideoUrl(trimmed);
    return { provider: 'youtube', resourceType: 'video', resourceId: videoId };
  }

  throw new Error(`Unsupported or unrecognized --url: "${trimmed}"`);
};

module.exports = { parseUrlInput };
