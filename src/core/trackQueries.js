/**
 * Search arguments built from track metadata. Shared by the pipeline and the prefetcher, which must send
 * exactly the same ones.
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 */

/**
 * Source metadata of a YouTube input.
 * @returns {Partial<TrackMetadata>}
 */
const toYoutubeSourceMeta = (probe, overrides) => ({
  title: overrides.title || probe.merged.title || '',
  artist: overrides.artist || probe.merged.artist || '',
  album: overrides.album || probe.merged.album || undefined,
  durationMs: probe.durationMs,
  source: 'youtube',
  sourceId: probe.videoId,
});

const toEnrichmentQuery = (sourceMeta, overrides) => ({
  artist: overrides.artist || sourceMeta.artist || '',
  title: overrides.title || sourceMeta.title || '',
  album: overrides.album || sourceMeta.album || '',
});

const toItunesSearch = (query, storefront) => ({ artist: query.artist, album: query.album, track: query.title, country: storefront });

const toYoutubeQuery = (metadata, itunesMatched) => ({
  artist: metadata.artist || '',
  title: metadata.title || '',
  allArtists: metadata.allArtists || [],
  isrc: metadata.isrc || '',
  durationMs: metadata.durationMs || 0,
  referenceLabel: itunesMatched ? 'iTunes entry' : metadata.source === 'spotify' ? 'Spotify entry' : 'reference',
});

/** @returns {[string, { resourceType: 'album' | 'track', country?: string }]} */
const toAppleLookup = ({ resourceId, resourceType, storefront }) => [resourceId, { resourceType: resourceType === 'album' ? 'album' : 'track', country: storefront }];

module.exports = { toAppleLookup, toEnrichmentQuery, toItunesSearch, toYoutubeQuery, toYoutubeSourceMeta };
