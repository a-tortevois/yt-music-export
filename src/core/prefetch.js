const { replay, runInBackground } = require('../helpers/logger');
const { mergeTrackMetadata } = require('./metadataMerge');
const { toAppleLookup, toEnrichmentQuery, toItunesSearch, toYoutubeQuery, toYoutubeSourceMeta } = require('./trackQueries');

/**
 * Number of upcoming tracks prepared while the user answers a menu. Independent of `--jobs`, which limits
 * downloads and encodings: these are light searches, paced by the answers and by the iTunes rate limit.
 */
const LOOKAHEAD = 3;

const CACHED_METHODS = {
  itunesSvc: new Set(['lookupResource', 'searchForItem']),
  spotifySvc: new Set(['getTrackByUrlOrId']),
  ytdlSvc: new Set(['probeVideoMetadata', 'searchYoutubeCandidates']),
};

/**
 * @typedef {object} UpcomingTrack
 * @property {import('../models/types').NormalizedRequest} request
 * @property {Partial<import('../models/types').TrackMetadata> | null} [sourceTrack] Known for the tracks of an album or playlist
 */

/**
 * Prepare the first lookups of the upcoming tracks. The returned `services` behave like the originals, but
 * a call that was prepared returns its result. Each result serves once (a retry searches again), and a
 * failure is forgotten: the normal call then runs and reports it.
 * @param {{ itunesSvc: any, spotifySvc: any, ytdlSvc: any }} services
 */
const createPrefetcher = (services) => {
  const cache = new Map();
  const seen = new Set();

  const keyOf = (serviceName, method, args) => JSON.stringify([serviceName, method, args]);

  /** @returns {Promise<any>} The value, or undefined when the call failed */
  const warm = async (serviceName, method, ...args) => {
    const key = keyOf(serviceName, method, args);
    if (!cache.has(key)) {
      const logs = [];
      const run = async () => services[serviceName][method](...args);
      cache.set(
        key,
        runInBackground(logs, run).then(
          (value) => ({ ok: true, value, logs }),
          () => ({ ok: false, value: undefined, logs }),
        ),
      );
    }
    return (await cache.get(key)).value;
  };

  const wrap = (serviceName) =>
    new Proxy(services[serviceName], {
      get(target, method) {
        const member = target[method];
        if (typeof member !== 'function') {
          return member;
        }
        if (!CACHED_METHODS[serviceName].has(method)) {
          return member.bind(target);
        }
        return async (...args) => {
          const key = keyOf(serviceName, method, args);
          const prepared = cache.get(key);
          if (prepared) {
            cache.delete(key);
            const { ok, value, logs } = await prepared;
            if (ok) {
              replay(logs);
              return value;
            }
          }
          return target[method](...args);
        };
      },
    });

  const warmItunesSearch = async (sourceMeta, { storefront, options }) => {
    const query = toEnrichmentQuery(sourceMeta, options.overrides);
    if (query.artist || query.title || query.album) {
      await warm('itunesSvc', 'searchForItem', toItunesSearch(query, storefront));
    }
  };

  const warmTrack = async ({ request, sourceTrack }) => {
    const { videoOnly, overrides } = request.options;
    if (request.provider === 'youtube') {
      const probe = await warm('ytdlSvc', 'probeVideoMetadata', request.resourceId);
      if (probe && !videoOnly) {
        await warmItunesSearch(toYoutubeSourceMeta(probe, overrides), request);
      }
      return;
    }

    let track = sourceTrack;
    if (!track && request.provider === 'apple') {
      const resource = await warm('itunesSvc', 'lookupResource', ...toAppleLookup(request));
      track = resource?.tracks.find(({ sourceId }) => sourceId === request.resourceId);
    } else if (!track) {
      track = await warm('spotifySvc', 'getTrackByUrlOrId', request.resourceId);
    }
    if (!track) {
      return;
    }
    if (request.provider === 'spotify' && !videoOnly) {
      await warmItunesSearch(track, request);
      return;
    }
    const isMatched = !videoOnly;
    await warm('ytdlSvc', 'searchYoutubeCandidates', toYoutubeQuery(mergeTrackMetadata(isMatched ? track : null, track, overrides), isMatched));
  };

  return {
    services: { itunesSvc: wrap('itunesSvc'), spotifySvc: wrap('spotifySvc'), ytdlSvc: wrap('ytdlSvc') },
    /**
     * Start preparing the next tracks, without waiting for them.
     * @param {UpcomingTrack[]} upcoming In processing order
     */
    prepare(upcoming) {
      for (const item of upcoming.slice(0, LOOKAHEAD)) {
        const id = item.sourceTrack || `${item.request.provider}:${item.request.resourceId}`;
        if (!seen.has(id)) {
          seen.add(id);
          // Preparing is optional: the normal calls report any problem.
          warmTrack(item).catch(() => {});
        }
      }
    },
  };
};

module.exports = { LOOKAHEAD, createPrefetcher };
