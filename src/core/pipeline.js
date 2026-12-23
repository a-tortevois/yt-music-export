const path = require('node:path');

const { validateMediaFile } = require('../helpers/ffmpegHelper');
const { createTempWorkspace, defaultCacheRoot, removeWorkspace, safeRemove, sanitizeFileName } = require('../helpers/fsHelper');
const { log, warn } = require('../helpers/logger');
const { estimateMatch, estimateVideoMatch, formatMatchScore } = require('../helpers/matchHelper');
const { DURATION_ASK_THRESHOLD_SEC, downloadCoverFromUrl, getDurationDelta } = require('../helpers/mediaHelper');
const { APPLE_ID } = require('../helpers/patterns');
const { PromptCancelledError } = require('../models/errors');
const { createTrackReport } = require('../models/trackReport');
const { itunesService } = require('../services/itunesService');
const { spotifyService } = require('../services/spotifyService');
const { ytdlService } = require('../services/youtubeDownloadService');
const { publishTrackOutputs } = require('./filePublisher');
const { mergeTrackMetadata } = require('./metadataMerge');
const { createPrefetcher } = require('./prefetch');
const { createSession } = require('./session');
const { toAppleLookup, toEnrichmentQuery, toItunesSearch, toYoutubeQuery, toYoutubeSourceMeta } = require('./trackQueries');

const CANCELLED_REASON = 'Cancelled by user';

/**
 * @typedef {import('../models/types').NormalizedRequest} NormalizedRequest
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 * @typedef {import('../models/types').TrackReport} TrackReport
 * @typedef {import('../models/types').BatchReport} BatchReport
 * @typedef {import('../models/types').RequestOptions} RequestOptions
 * @typedef {import('./session').Session} Session
 * @typedef {{ itunesSvc: typeof itunesService, spotifySvc: typeof spotifyService, ytdlSvc: typeof ytdlService }} Services
 */

/**
 * @typedef {object} Expansion
 * @property {Array<Partial<TrackMetadata> | null>} tracks
 * @property {Array<{ index: number, title: string, reason: string }>} unavailable
 * @property {string} subfolder Folder of an album or playlist inside each output folder
 * @property {string} [collectionName]
 * @property {{ collectionId?: string, albumName?: string } | null} editionPreference
 */

/**
 * @typedef {object} PipelineDeps
 * @property {PromptAdapter} [promptAdapter]
 * @property {string} [cacheRoot]
 * @property {{ itunesSvc?: typeof itunesService, spotifySvc?: typeof spotifyService, ytdlSvc?: typeof ytdlService }} [services]
 */

/**
 * @typedef {object} PromptAdapter
 * @property {(ctx: { rankedCandidates: any[], hasSpotifyCredentials: boolean, error: Error | null, allowBack?: boolean }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url' | 'cover_url', urlOrId: string } | { action: 'retry' | 'spotify_fallback' | 'back' | 'keep_original' | 'skip_track' }>} selectItunesMatch
 * @property {(currentQuery: { artist: string, title: string, album: string }, includeAlbum?: boolean) => Promise<{ artist: string, title: string, album: string }>} promptRefineQuery
 * @property {(ctx: { rankedCandidates: any[], error: Error | null, allowKeepOriginal?: boolean, allowReturn?: boolean }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url', urlOrId: string } | { action: 'retry' | 'back' | 'keep_original' | 'skip_track' }>} selectSpotifyTrack
 * @property {(ctx: { candidates: any[], error: Error | null }) => Promise<{ action: 'select', candidate: any } | { action: 'manual_video', videoIdOrUrl: string } | { action: 'retry' | 'spotify_isrc_fallback' | 'skip_track' }>} selectYoutubeCandidate
 * @property {(ctx: { delta: import('../models/types').DurationComparison, canRematch?: boolean, matchScore: number | null, videoMatchScore: number | null, isDownloaded: boolean }) => Promise<'continue' | 'rematch' | 'reselect_video' | 'skip_track'>} handleDurationMismatch
 * @property {(ctx: { errorMessage: string, hasSpotifyCoverFallback: boolean, delta: import('../models/types').DurationComparison | null, matchScore: number | null }) => Promise<'retry' | 'spotify_cover' | 'no_cover' | 'skip_track'>} handleCoverFailure
 * @property {(ctx: { invalidLines: import('../models/types').ParsedInputLine[], validCount: number }) => Promise<boolean>} confirmInvalidLines
 */

/**
 * What candidates are compared to. The full artist list is dropped once the user changes the artist.
 * @returns {import('../helpers/matchHelper').MatchReference}
 */
const toMatchReference = (query, sourceArtist, allArtists, durationMs) => ({
  title: query.title,
  artist: query.artist,
  allArtists: query.artist === sourceArtist ? allArtists : undefined,
  durationMs,
});

/**
 * Print the duration delta and match estimate of an entry typed by URL/ID, which no list displayed.
 * @param {string} name
 * @param {string} deltaText
 * @param {number | null} matchScore
 */
const logTypedEntry = (name, deltaText, matchScore) => log(`-- Using ${name} (${deltaText}) - ${formatMatchScore(matchScore)}`);

/**
 * Resolve Spotify track via search or manual URL/ID, always showing duration delta against `referenceDurationMs`.
 * @param {{
 *   initialQuery: { artist: string, title: string, album: string },
 *   referenceDurationMs?: number,
 *   referenceLabel: string,
 *   promptAdapter: PromptAdapter,
 *   spotifySvc: typeof spotifyService,
 *   allowKeepOriginal?: boolean,
 *   allowReturn?: boolean,
 *   allArtists?: string[],
 * }} params
 */
const resolveSpotifyInteractive = async ({ initialQuery, referenceDurationMs, referenceLabel, promptAdapter, spotifySvc, allowKeepOriginal = true, allowReturn = false, allArtists }) => {
  let query = { ...initialQuery };

  while (true) {
    let results = [];
    let searchError = null;

    if (spotifySvc.hasCredentials() && (query.artist || query.title || query.album)) {
      try {
        await spotifySvc.init();
        results = await spotifySvc.searchForItem({
          artist: query.artist,
          album: query.album,
          track: query.title,
        });
      } catch (err) {
        searchError = err;
      }
    }

    const reference = toMatchReference(query, initialQuery.artist, allArtists, referenceDurationMs);
    const rankedCandidates = spotifySvc.rankCandidates(results, referenceDurationMs, referenceLabel, reference);
    const choice = await promptAdapter.selectSpotifyTrack({
      rankedCandidates,
      error: searchError,
      allowKeepOriginal,
      allowReturn,
    });

    if (choice.action === 'select') {
      return { status: 'selected', track: choice.item };
    }
    if (choice.action === 'retry') {
      query = await promptAdapter.promptRefineQuery(query, true);
      continue;
    }
    if (choice.action === 'manual_url') {
      if (!choice.urlOrId) {
        warn('[WARN] Empty Spotify URL/ID entered.');
        continue;
      }
      try {
        const track = await spotifySvc.getTrackByUrlOrId(choice.urlOrId);
        logTypedEntry(`${track.title} - ${track.artist || 'Unknown'}`, getDurationDelta(track.durationMs / 1000, referenceDurationMs, referenceLabel).displayText, estimateMatch(track, reference).score);
        return { status: 'selected', track };
      } catch (err) {
        warn(`[WARN] ${err?.message || err}`);
        continue;
      }
    }
    return { status: choice.action };
  }
};

/**
 * Find the cover of an Apple Music / iTunes or Spotify track or album, given its URL or ID.
 * @param {string} urlOrId An all-digits ID is an iTunes one, any other bare ID a Spotify track
 * @param {Pick<Services, 'itunesSvc' | 'spotifySvc'>} services
 * @returns {Promise<string>}
 */
const resolveCoverUrl = async (urlOrId, { itunesSvc, spotifySvc }) => {
  if (!urlOrId) {
    throw new Error('Empty cover URL or ID.');
  }
  let tracks;
  if (APPLE_ID.test(urlOrId) || itunesSvc.isAppleMusicUrl(urlOrId)) {
    ({ tracks } = await itunesSvc.lookupResource(urlOrId));
  } else {
    await spotifySvc.init();
    tracks = spotifySvc.isSpotifyResource(urlOrId, 'album') ? (await spotifySvc.getAlbumByUrlOrId(urlOrId)).tracks : [await spotifySvc.getTrackByUrlOrId(urlOrId)];
  }
  const coverUrl = tracks.find((track) => track.coverUrl)?.coverUrl;
  if (!coverUrl) {
    throw new Error(`No cover found for "${urlOrId}".`);
  }
  return coverUrl;
};

/**
 * Enrich an original track metadata entry via iTunes (Step 5), with Spotify fallback & Keep-original options.
 * A re-match ranks candidates against `reference` instead of the source duration, and `allowBack`
 * lets the user keep the current entry (`{ back: true }`).
 */
const resolveTrackEnrichment = async ({ sourceMeta, isAlreadyItunes, storefront, overrides, auto, promptAdapter, itunesSvc, spotifySvc, editionPreference = null, reference = null, allowBack = false }) => {
  const warnings = [];
  let spotifyTrackMeta = sourceMeta.source === 'spotify' ? sourceMeta : null;
  let spotifyCoverUrl = spotifyTrackMeta?.coverUrl || null;
  const keepOriginalResult = (warnMsg) => {
    if (warnMsg) {
      warnings.push(warnMsg);
    }
    return {
      skipped: false,
      itunesMatched: false,
      matchScore: null,
      enrichedMeta: mergeTrackMetadata(null, sourceMeta, overrides),
      spotifyCoverUrl,
      spotifyTrackMeta,
      warnings,
    };
  };
  const matchedResult = (entry, itunesMatched, matchScore) => ({
    skipped: false,
    itunesMatched,
    matchScore,
    enrichedMeta: mergeTrackMetadata(entry, sourceMeta, overrides),
    spotifyCoverUrl,
    spotifyTrackMeta,
    warnings,
  });
  const skippedResult = () => ({
    skipped: true,
    itunesMatched: false,
    enrichedMeta: mergeTrackMetadata(null, sourceMeta, overrides),
    spotifyCoverUrl,
    spotifyTrackMeta,
    warnings,
  });

  if (isAlreadyItunes && sourceMeta.title && sourceMeta.artist) {
    // The entry was requested by ID: there is nothing to compare it to.
    return matchedResult(sourceMeta, true, null);
  }

  let query = toEnrichmentQuery(sourceMeta, overrides);
  const referenceDurationMs = reference?.durationMs ?? sourceMeta.durationMs;
  const referenceLabel = reference?.label ?? (sourceMeta.source === 'spotify' ? 'Spotify entry' : sourceMeta.source === 'youtube' ? 'YouTube probe' : 'source');

  /** Kept between menus: null when the query has to be searched. */
  let candidates = null;
  let searchError = null;

  while (true) {
    if (!candidates) {
      candidates = [];
      searchError = null;
      if (query.artist || query.title || query.album) {
        try {
          candidates = await itunesSvc.searchForItem(toItunesSearch(query, storefront));
        } catch (err) {
          searchError = err;
          warnings.push(err?.message || String(err));
        }
      }
    }

    const matchReference = toMatchReference(query, sourceMeta.artist, sourceMeta.allArtists, referenceDurationMs);
    const scoreOf = (entry) => estimateMatch(entry, matchReference).score;
    const rankedCandidates = itunesSvc.rankCandidates(candidates, referenceDurationMs, referenceLabel, editionPreference, matchReference);

    if (auto) {
      if (searchError) {
        warn(`[WARN] ${searchError.message} Continuing with original metadata (--auto).`);
        return keepOriginalResult();
      }
      if (rankedCandidates.length > 0) {
        const { result, match } = rankedCandidates[0];
        if (match?.clearlyWrong) {
          const warning = `Closest iTunes entry "${result.title} - ${result.artist}" is clearly another track (${formatMatchScore(match.score)}); kept original metadata.`;
          warn(`[WARN] ${warning}`);
          return keepOriginalResult(warning);
        }
        return matchedResult(result, true, scoreOf(result));
      }
      return keepOriginalResult('No iTunes match found in --auto mode; kept original metadata without Apple match validation.');
    }

    const decision = await promptAdapter.selectItunesMatch({
      rankedCandidates,
      hasSpotifyCredentials: spotifySvc.hasCredentials(),
      error: searchError,
      allowBack,
    });

    if (decision.action === 'select') {
      return matchedResult(decision.item, true, scoreOf(decision.item));
    }
    if (decision.action === 'skip_track') {
      return skippedResult();
    }
    if (decision.action === 'back') {
      return { back: true };
    }
    if (decision.action === 'keep_original') {
      return keepOriginalResult('iTunes enrichment skipped by user; using original metadata (not validated against Apple match).');
    }
    if (decision.action === 'cover_url') {
      try {
        const coverUrl = await resolveCoverUrl(decision.urlOrId, { itunesSvc, spotifySvc });
        const kept = keepOriginalResult('No iTunes match selected; using original metadata with the cover of another entry.');
        return { ...kept, enrichedMeta: { ...kept.enrichedMeta, coverUrl } };
      } catch (err) {
        warn(`[WARN] ${err?.message || err}`);
        continue;
      }
    }
    if (decision.action === 'retry') {
      query = await promptAdapter.promptRefineQuery(query, true);
      candidates = null;
      continue;
    }
    if (decision.action === 'manual_url') {
      if (!decision.urlOrId) {
        warn('[WARN] Empty Apple Music / iTunes URL or ID.');
        continue;
      }
      try {
        const lookupTracks = (await itunesSvc.lookupResource(decision.urlOrId)).tracks;
        if (lookupTracks.length === 0) {
          warn('[WARN] No songs found on iTunes for that URL/ID.');
          continue;
        }
        if (lookupTracks.length === 1) {
          const [entry] = lookupTracks;
          logTypedEntry(`${entry.title} - ${entry.artist}`, getDurationDelta(entry.durationMs / 1000, referenceDurationMs, referenceLabel).displayText, scoreOf(entry));
          return matchedResult(entry, true, scoreOf(entry));
        }
        // An album: its tracks become the candidates of the same menu.
        candidates = lookupTracks;
        searchError = null;
      } catch (err) {
        warn(`[WARN] ${err?.message || err}`);
      }
      continue;
    }
    if (decision.action === 'spotify_fallback') {
      const spResult = await resolveSpotifyInteractive({
        initialQuery: query,
        allArtists: matchReference.allArtists,
        referenceDurationMs,
        referenceLabel,
        promptAdapter,
        spotifySvc,
        allowKeepOriginal: true,
        allowReturn: true,
      });
      if (spResult.status === 'selected') {
        spotifyTrackMeta = spResult.track;
        spotifyCoverUrl = spResult.track.coverUrl || spotifyCoverUrl;
        warnings.push('Using Spotify metadata fallback (not validated against Apple match).');
        return matchedResult(spResult.track, false, scoreOf(spResult.track));
      }
      if (spResult.status === 'keep_original') {
        return keepOriginalResult('Using original metadata (not validated against Apple match).');
      }
      if (spResult.status === 'skip_track') {
        return skippedResult();
      }
    }
  }
};

/**
 * Select a YouTube video candidate (Step 6), including on-demand Spotify ISRC fallback while preserving iTunes/Apple metadata.
 * @param {{
 *   metadata: TrackMetadata,
 *   itunesMatched: boolean,
 *   auto: boolean,
 *   promptAdapter: PromptAdapter,
 *   ytdlSvc: typeof ytdlService,
 *   spotifySvc: typeof spotifyService,
 * }} params
 */
const resolveYoutubeCandidate = async ({ metadata, itunesMatched, auto, promptAdapter, ytdlSvc, spotifySvc }) => {
  let ytQuery = toYoutubeQuery(metadata, itunesMatched);

  /** Kept between menus: null when the query has to be searched. */
  let candidates = null;
  let searchError = null;

  while (true) {
    if (!candidates) {
      candidates = [];
      searchError = null;
      try {
        candidates = await ytdlSvc.searchYoutubeCandidates(ytQuery);
      } catch (err) {
        searchError = err;
      }
    }

    if (auto) {
      if (searchError) {
        throw searchError;
      }
      if (candidates.length === 0) {
        throw new Error(`No YouTube results found for "${ytQuery.artist} - ${ytQuery.title}".`);
      }
      return { skipped: false, candidate: candidates[0] };
    }

    const decision = await promptAdapter.selectYoutubeCandidate({ candidates, error: searchError });

    if (decision.action === 'select') {
      return { skipped: false, candidate: decision.candidate };
    }
    if (decision.action === 'skip_track') {
      return { skipped: true, candidate: null };
    }
    if (decision.action === 'retry') {
      const refined = await promptAdapter.promptRefineQuery({ artist: ytQuery.artist, title: ytQuery.title, album: '' }, false);
      ytQuery = {
        ...ytQuery,
        artist: refined.artist,
        title: refined.title,
        allArtists: refined.artist ? [refined.artist] : [],
        isrc: '',
      };
      candidates = null;
      continue;
    }
    if (decision.action === 'manual_video') {
      if (!decision.videoIdOrUrl) {
        warn('[WARN] Empty YouTube video ID or URL.');
        continue;
      }
      try {
        const parsed = ytdlSvc.parseYoutubeVideoUrl(decision.videoIdOrUrl);
        logTypedEntry(`YouTube video ${parsed.videoId}`, getDurationDelta(null, ytQuery.durationMs, ytQuery.referenceLabel).displayText, null);
        return {
          skipped: false,
          candidate: {
            id: parsed.videoId,
            url: parsed.canonicalUrl,
            title: parsed.videoId,
            channel: 'Manual entry',
            durationSec: null,
            isArtTrack: false,
            isManual: true,
          },
        };
      } catch (err) {
        warn(`[WARN] ${err?.message || err}`);
        continue;
      }
    }
    if (decision.action === 'spotify_isrc_fallback') {
      const spResult = await resolveSpotifyInteractive({
        initialQuery: {
          artist: ytQuery.artist,
          title: ytQuery.title,
          album: metadata.album || '',
        },
        allArtists: ytQuery.allArtists,
        referenceDurationMs: metadata.durationMs,
        referenceLabel: ytQuery.referenceLabel,
        promptAdapter,
        spotifySvc,
        allowKeepOriginal: false,
        allowReturn: true,
      });

      if (spResult.status === 'skip_track') {
        return { skipped: true, candidate: null };
      }
      if (spResult.status === 'selected') {
        ytQuery = {
          ...ytQuery,
          isrc: spResult.track.isrc || '',
          allArtists: spResult.track.allArtists?.length ? spResult.track.allArtists : ytQuery.allArtists,
        };
        candidates = null;
        if (!spResult.track.isrc) {
          warn('[WARN] Selected Spotify track does not expose an ISRC; re-searching YouTube with updated artist list.');
        }
      }
    }
  }
};

/**
 * Download cover artwork with Spotify cover fallback when iTunes artwork is unavailable or fails.
 */
const downloadCoverWithFallback = async ({ workDir, primaryCoverUrl, spotifyCoverUrl, auto, askOnFailure, delta = null, matchScore = null }) => {
  const coverDest = path.join(workDir, 'cover.jpg');
  let currentUrl = primaryCoverUrl || spotifyCoverUrl || null;

  while (currentUrl) {
    try {
      const downloaded = await downloadCoverFromUrl(coverDest, currentUrl);
      return { skipped: false, coverFile: downloaded };
    } catch (err) {
      const errorMessage = err?.message || String(err);
      warn(`[WARN] Cover artwork download failed: ${errorMessage}`);
      const hasSpotifyCoverFallback = Boolean(spotifyCoverUrl && spotifyCoverUrl !== currentUrl);

      if (auto) {
        if (hasSpotifyCoverFallback) {
          currentUrl = spotifyCoverUrl;
          continue;
        }
        return { skipped: false, coverFile: null };
      }

      const action = await askOnFailure({ errorMessage, hasSpotifyCoverFallback, delta, matchScore });
      if (action === 'retry') {
        continue;
      }
      if (action === 'spotify_cover' && spotifyCoverUrl) {
        currentUrl = spotifyCoverUrl;
        continue;
      }
      if (action === 'no_cover') {
        return { skipped: false, coverFile: null };
      }
      if (action === 'skip_track') {
        return { skipped: true, coverFile: null };
      }
    }
  }

  return { skipped: false, coverFile: null };
};

/**
 * What the background part of a track needs once the user has chosen its metadata and video.
 * @typedef {object} TrackJob
 * @property {TrackReport} report
 * @property {string} label
 * @property {RequestOptions} options
 * @property {string} subfolder
 * @property {string} cacheRoot
 * @property {TrackMetadata} metadata
 * @property {boolean} itunesMatched
 * @property {string | null} spotifyCoverUrl
 * @property {((reference: { durationMs: number, label: string }) => Promise<any>) | null} rematch
 * @property {any} candidate Selected YouTube video, or null when one has to be chosen
 * @property {number | null} answeredDurationSec Video duration the user accepted despite the mismatch
 * @property {boolean} needsDownload The selected video is not the downloaded one
 * @property {PromptAdapter} promptAdapter
 * @property {Session} session
 * @property {Services} services
 */

const toLabel = (metadata) => `${metadata?.artist || 'Unknown'} - ${metadata?.title || 'Unknown'}`;

/** Mark a report as skipped. */
const skip = (report, reason) => {
  report.status = 'skipped';
  report.reason = reason;
};

const isBeyondAskThreshold = ({ deltaSec }) => deltaSec !== null && Math.abs(deltaSec) > DURATION_ASK_THRESHOLD_SEC;

/** Compare a video duration to the selected entry, and note the result in the report. */
const compareDuration = (job, durationSec, isDownloaded) => {
  const { report, metadata, candidate } = job;
  const referenceLabel = job.itunesMatched ? 'iTunes entry' : 'source';
  const delta = getDurationDelta(durationSec, metadata.durationMs, referenceLabel);
  report.selectedVideo.preDownloadDelta = getDurationDelta(candidate.durationSec, metadata.durationMs, referenceLabel);
  if (isDownloaded) {
    report.durationCheck = { expectedDurationMs: metadata.durationMs ?? null, actualDurationSec: durationSec, delta };
    const warning = `Post-download ffprobe duration mismatch (${delta.displayText})`;
    if (isBeyondAskThreshold(delta) && !report.warnings.includes(warning)) {
      warn(`[WARN] ${warning}`);
      report.warnings.push(warning);
    }
  }
  return delta;
};

/**
 * Ask what to do while the video duration is too far from the selected entry. An iTunes re-match keeps the
 * video and compares it to the new entry.
 * @param {TrackJob} job
 * @param {number | null} durationSec Announced by YouTube, or measured by ffprobe when `isDownloaded`
 * @param {boolean} isDownloaded
 * @returns {Promise<'continue' | 'reselect_video' | 'skip_track'>}
 */
const checkDuration = async (job, durationSec, isDownloaded) => {
  const { report, candidate } = job;
  while (true) {
    const delta = compareDuration(job, durationSec, isDownloaded);
    if (job.options.auto || !isBeyondAskThreshold(delta)) {
      return 'continue';
    }
    // Estimated here because a re-match changes the entry the video is compared to.
    const videoMatchScore = candidate.isManual ? null : estimateVideoMatch(candidate, job.metadata).score;
    const action = await job.promptAdapter.handleDurationMismatch({ delta, canRematch: Boolean(job.rematch), matchScore: report.matchScore, videoMatchScore, isDownloaded });
    if (action === 'continue') {
      job.answeredDurationSec = durationSec;
    } else if (action === 'skip_track') {
      skip(report, `Skipped due to ${isDownloaded ? 'post-download ' : ''}duration mismatch.`);
    }
    if (action !== 'rematch') {
      return action;
    }

    const result = await job.rematch({ durationMs: Math.round(durationSec * 1000), label: isDownloaded ? 'downloaded file' : 'YouTube video' });
    if (result.action === 'skip') {
      skip(report, 'Skipped at metadata enrichment step.');
      return 'skip_track';
    }
    if (result.action === 'updated') {
      job.metadata = result.metadata;
      job.itunesMatched = result.itunesMatched;
      job.spotifyCoverUrl = result.spotifyCoverUrl || job.spotifyCoverUrl;
    }
  }
};

/**
 * Choose the YouTube video, and settle a duration mismatch from the duration YouTube announces.
 * @param {TrackJob} job
 * @returns {Promise<boolean>} False when the track is skipped
 */
const decideVideo = async (job) => {
  const { report, promptAdapter, services } = job;
  while (true) {
    if (!job.candidate) {
      const { metadata, itunesMatched } = job;
      const { skipped, candidate } = await resolveYoutubeCandidate({ metadata, itunesMatched, auto: job.options.auto, promptAdapter, ytdlSvc: services.ytdlSvc, spotifySvc: services.spotifySvc });
      if (skipped) {
        skip(report, 'Skipped at YouTube video selection step.');
        return false;
      }
      job.candidate = candidate;
    }

    const { id, url, title, channel, durationSec, isArtTrack } = job.candidate;
    report.selectedVideo = { id, url, title, channel, durationSec, isArtTrack };
    job.answeredDurationSec = null;
    const action = await checkDuration(job, durationSec, false);
    if (action !== 'reselect_video') {
      return action !== 'skip_track';
    }
    job.candidate = null;
  }
};

/**
 * Check the downloaded file. The user is asked again only about something new: a mismatch YouTube did not
 * announce, or a file whose duration is not the one they accepted.
 * @param {TrackJob} job
 * @param {number} actualDurationSec
 * @returns {Promise<'continue' | 'download_again' | 'skip_track'>}
 */
const checkDownloadedDuration = async (job, actualDurationSec) => {
  const delta = compareDuration(job, actualDurationSec, true);
  const isAccepted = job.answeredDurationSec !== null && Math.abs(actualDurationSec - job.answeredDurationSec) <= DURATION_ASK_THRESHOLD_SEC;
  if (job.options.auto || isAccepted || !isBeyondAskThreshold(delta)) {
    return 'continue';
  }

  const action = await job.session.ask(job.label, 'continue', async () => {
    const answer = await checkDuration(job, actualDurationSec, true);
    if (answer !== 'reselect_video') {
      return answer;
    }
    job.needsDownload = true;
    job.candidate = null;
    return (await decideVideo(job)) ? 'download_again' : 'skip_track';
  });
  if (action === 'continue' && job.needsDownload) {
    // The run was cancelled while choosing another video: the downloaded one was refused.
    skip(job.report, CANCELLED_REASON);
    return 'skip_track';
  }
  return action;
};

/**
 * Download the selected video into `workDir` and validate it via ffprobe.
 * @param {TrackJob} job
 * @param {string} workDir
 */
const downloadMedia = async ({ candidate, options: { video, videoOnly }, report, services: { ytdlSvc } }, workDir) => {
  const wantsVideo = video || videoOnly;
  const download = wantsVideo ? await ytdlSvc.downloadVideoFromVideoId(candidate.url, { workDir }) : await ytdlSvc.downloadAudioFromVideoId(candidate.url, { workDir });
  if (!download.ytDlpMetadata.isArtTrack && !videoOnly) {
    report.warnings.push(`Selected ${wantsVideo ? 'video' : 'audio'} does not appear to be a YouTube Music Art Track.`);
  }
  const probe = await validateMediaFile(download.filePath, { requireAudio: !videoOnly, requireVideo: wantsVideo });
  if (!probe.valid) {
    throw new Error(`Downloaded media failed ffprobe validation: ${download.filePath}`);
  }
  return { filePath: download.filePath, sourceFormatId: download.sourceFormatId ?? null, probe };
};

/**
 * Background part of a track: download, check, cover, conversion, tags and publication, in an isolated
 * temporary workspace.
 * @param {TrackJob} job
 * @returns {Promise<TrackReport>} Never rejects
 */
const finalizeTrack = async (job) => {
  const { report, session, label, options } = job;
  const { video, videoOnly, auto, outputDir } = options;
  let workDir = '';
  try {
    workDir = await createTempWorkspace(job.cacheRoot, report.index);

    let media = null;
    let action = 'download_again';
    while (action === 'download_again') {
      await safeRemove(media?.filePath);
      job.needsDownload = false;
      media = await downloadMedia(job, workDir);
      action = await checkDownloadedDuration(job, /** @type {number} */ (media.probe.durationSec));
    }
    if (action === 'skip_track') {
      return report;
    }

    let coverFile = null;
    if (!videoOnly) {
      const cover = await downloadCoverWithFallback({
        workDir,
        primaryCoverUrl: job.metadata.coverUrl || null,
        spotifyCoverUrl: job.spotifyCoverUrl,
        auto,
        askOnFailure: (context) => session.ask(label, 'no_cover', () => job.promptAdapter.handleCoverFailure(context)),
        delta: report.durationCheck.delta,
        matchScore: report.matchScore,
      });
      if (cover.skipped) {
        skip(report, 'Skipped at cover download step.');
        return report;
      }
      coverFile = cover.coverFile;
    }

    const wantsVideo = video || videoOnly;
    const published = await publishTrackOutputs({
      workDir,
      outputDir,
      subfolder: job.subfolder,
      metadata: job.metadata,
      coverFile,
      rawAudioFile: wantsVideo ? null : media.filePath,
      rawVideoFile: wantsVideo ? media.filePath : null,
      audioProbe: media.probe,
      sourceFormatId: media.sourceFormatId,
      video,
      videoOnly,
    });
    report.audio = published.audio;
    report.producedFiles = {
      audioFile: published.audioFile,
      compactAudioFile: published.compactAudioFile,
      videoFile: published.videoFile,
    };
    report.warnings.push(...published.warnings, ...published.errors);
    report.status = published.status;
    if (published.status !== 'succeeded') {
      report.reason = published.errors.join('; ') || 'Track export did not produce all expected outputs.';
    }
  } catch (err) {
    report.status = 'failed';
    report.reason = err?.message || String(err);
  } finally {
    await removeWorkspace(workDir);
  }
  return report;
};

/**
 * Foreground part of a track: every choice the user has to make (metadata, video, duration mismatch).
 * @param {{
 *   index: number,
 *   request: NormalizedRequest,
 *   sourceTrack: Partial<TrackMetadata> | null,
 *   subfolder: string,
 *   promptAdapter: PromptAdapter,
 *   cacheRoot: string,
 *   session: Session,
 *   services: Services,
 *   editionPreference?: Expansion['editionPreference'],
 * }} params
 * @returns {Promise<{ report: TrackReport, job: TrackJob | null }>} No job when the track stops here.
 * Rejects only with a `PromptCancelledError`.
 * `editionPreference` is shared by the tracks of one album and receives the first matched collection.
 */
const decideTrack = async ({ index, request, sourceTrack, subfolder, promptAdapter, cacheRoot, session, services, editionPreference = null }) => {
  const { itunesSvc, spotifySvc, ytdlSvc } = services;
  const { videoOnly, auto, overrides } = request.options;

  const report = createTrackReport({
    index,
    input: {
      provider: request.provider,
      resourceType: request.resourceType,
      resourceId: request.resourceId,
      ...(sourceTrack?.sourceId ? { trackId: sourceTrack.sourceId } : {}),
      ...(request.storefront ? { storefront: request.storefront } : {}),
    },
  });

  try {
    let sourceMeta = sourceTrack ? { ...sourceTrack } : {};
    let probe = null;
    if (request.provider === 'youtube') {
      log('-- Probing YouTube video metadata (pre-download)');
      probe = await ytdlSvc.probeVideoMetadata(request.resourceId);
      report.warnings.push(...probe.merged.warnings);
      sourceMeta = toYoutubeSourceMeta(probe, overrides);
    }

    let metadata = mergeTrackMetadata(null, sourceMeta, overrides);
    let spotifyCoverUrl = sourceMeta.source === 'spotify' ? sourceMeta.coverUrl || null : null;

    const enrichmentParams = { sourceMeta, storefront: request.storefront, overrides, auto, promptAdapter, itunesSvc, spotifySvc };
    // Whether this track chose the album edition that the following tracks prefer.
    let pinnedEdition = false;
    const applyEnrichment = (enrichment) => {
      report.warnings.push(...enrichment.warnings);
      report.itunesMatched = enrichment.itunesMatched;
      report.matchScore = enrichment.matchScore;
      const { source, sourceId, storefront, title, artist, album, durationMs } = enrichment.enrichedMeta;
      report.selectedMetadata = { source, sourceId, storefront, title, artist, album, durationMs };
      // Pin the first matched iTunes collection so the rest of the album stays on that edition.
      if (editionPreference && enrichment.itunesMatched && (pinnedEdition || !editionPreference.collectionId)) {
        editionPreference.collectionId = enrichment.enrichedMeta.collectionId;
        pinnedEdition = true;
      }
    };

    if (videoOnly) {
      applyEnrichment({ warnings: [], itunesMatched: false, matchScore: null, enrichedMeta: metadata });
    } else {
      const enrichment = await resolveTrackEnrichment({
        ...enrichmentParams,
        isAlreadyItunes: request.provider === 'apple' && sourceMeta.source === 'itunes',
        editionPreference,
      });
      if (enrichment.skipped) {
        report.warnings.push(...enrichment.warnings);
        skip(report, 'Skipped at metadata enrichment step.');
        return { report, job: null };
      }
      applyEnrichment(enrichment);
      metadata = enrichment.enrichedMeta;
      spotifyCoverUrl = enrichment.spotifyCoverUrl;
    }

    /** Search iTunes again, ranking entries against the duration of the video. */
    const rematch = async (reference) => {
      const enrichment = await resolveTrackEnrichment({
        ...enrichmentParams,
        isAlreadyItunes: false,
        reference,
        allowBack: true,
        // An edition pinned by this track is the one being questioned: do not rank it first.
        editionPreference: pinnedEdition ? { ...editionPreference, collectionId: undefined } : editionPreference,
      });
      if (enrichment.back) {
        return { action: 'back' };
      }
      if (enrichment.skipped) {
        return { action: 'skip' };
      }
      applyEnrichment(enrichment);
      return { action: 'updated', metadata: enrichment.enrichedMeta, itunesMatched: enrichment.itunesMatched, spotifyCoverUrl: enrichment.spotifyCoverUrl };
    };

    const candidate = probe
      ? {
          id: request.resourceId,
          url: ytdlSvc.parseYoutubeVideoUrl(request.resourceId).canonicalUrl,
          title: probe.merged.title || metadata.title || request.resourceId,
          channel: probe.oembed.authorName || '',
          durationSec: probe.durationSec ?? null,
          isArtTrack: Boolean(probe.ytDlp.isArtTrack),
        }
      : null;

    /** @type {TrackJob} */
    const job = {
      report,
      label: '',
      options: request.options,
      subfolder,
      cacheRoot,
      metadata,
      itunesMatched: report.itunesMatched,
      spotifyCoverUrl,
      rematch: videoOnly ? null : rematch,
      candidate,
      answeredDurationSec: null,
      needsDownload: true,
      promptAdapter,
      session,
      services,
    };
    const isDecided = await decideVideo(job);
    job.label = toLabel(job.metadata);
    return { report, job: isDecided ? job : null };
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      throw err;
    }
    report.status = 'failed';
    report.reason = err?.message || String(err);
    warn(`[WARN] Track failed: ${report.reason}`);
    return { report, job: null };
  }
};

/**
 * Resolve an Apple Music / iTunes input: ID lookup in the URL storefront first, then a text search built
 * from the URL slug when the lookup does not return the requested ID.
 * @param {NormalizedRequest} request
 * @param {typeof itunesService} itunesSvc
 */
const resolveAppleInput = async (request, itunesSvc) => {
  const { resourceId, resourceType, storefront, searchHint } = request;
  const isAlbum = resourceType === 'album';
  const matchesRequest = (track) => {
    const id = isAlbum ? track.collectionId : track.sourceId;
    return id === undefined || id === resourceId;
  };

  const resource = await itunesSvc.lookupResource(...toAppleLookup(request));
  const found = resource.tracks.filter(matchesRequest);
  if (found.length > 0) {
    return { ...resource, tracks: found };
  }

  if (searchHint) {
    warn(`[WARN] iTunes lookup returned nothing for ${resourceType} ${resourceId}; searching for "${searchHint}" instead.`);
    const query = isAlbum ? { album: searchHint } : { track: searchHint };
    const results = await itunesSvc.searchForItem({ ...query, country: storefront });
    const matched = results.filter((track) => (isAlbum ? track.collectionId : track.sourceId) === resourceId);
    if (matched.length > 0) {
      return { albumName: matched[0].album, artistName: matched[0].albumArtist, tracks: matched };
    }
    // Let the user pick an entry from a search on the slug; --auto must not guess.
    if (!isAlbum && !request.options.auto) {
      return { tracks: [{ title: searchHint, artist: '', source: 'manual' }] };
    }
  }

  throw new Error(`No Apple Music / iTunes tracks found for ${resourceType} ID ${resourceId}.`);
};

/**
 * Report entry for an album/playlist position that cannot be processed.
 * @param {NormalizedRequest} request
 * @param {{ index: number, title: string, reason: string }} unavailable
 * @returns {TrackReport}
 */
const unavailableReport = (request, unavailable) =>
  createTrackReport({
    index: unavailable.index,
    input: { provider: request.provider, resourceType: request.resourceType, resourceId: request.resourceId },
    status: 'skipped',
    selectedMetadata: { title: unavailable.title },
    reason: `Unavailable ${request.resourceType} entry (${unavailable.reason})`,
  });

/**
 * Fetch the tracks behind a normalized request (one track/video, or every entry of an album/playlist).
 * @param {NormalizedRequest} request
 * @param {{ itunesSvc: typeof itunesService, spotifySvc: typeof spotifyService }} services
 * @returns {Promise<Expansion>}
 */
const expandRequest = async (request, { itunesSvc, spotifySvc }) => {
  /** @type {Expansion} */
  const expansion = { tracks: [], unavailable: [], subfolder: '', collectionName: undefined, editionPreference: null };
  const useSubfolder = (name, fallback) => {
    expansion.subfolder = sanitizeFileName(name) || fallback;
  };

  if (request.provider === 'spotify') {
    await spotifySvc.init();
    if (request.resourceType === 'track') {
      expansion.tracks = [await spotifySvc.getTrackByUrlOrId(request.resourceId)];
    } else if (request.resourceType === 'album') {
      const album = await spotifySvc.getAlbumByUrlOrId(request.resourceId);
      expansion.collectionName = album.name;
      useSubfolder(`${album.artist} - ${album.name}`, 'spotify-album');
      expansion.tracks = album.tracks;
      expansion.unavailable = album.unavailableTracks || [];
      expansion.editionPreference = { albumName: album.name };
    } else if (request.resourceType === 'playlist') {
      const playlist = await spotifySvc.getPlaylistByUrlOrId(request.resourceId);
      expansion.collectionName = playlist.name;
      useSubfolder(playlist.name, 'spotify-playlist');
      expansion.tracks = playlist.tracks;
      expansion.unavailable = playlist.unavailableTracks || [];
    }
  } else if (request.provider === 'apple') {
    await itunesSvc.init();
    const resource = await resolveAppleInput(request, itunesSvc);
    if (request.resourceType === 'album') {
      expansion.collectionName = resource.albumName;
      useSubfolder(`${resource.artistName || ''} - ${resource.albumName || 'apple-album'}`, 'apple-album');
      expansion.tracks = resource.tracks;
    } else {
      expansion.tracks = [resource.tracks[0]];
    }
  } else if (request.provider === 'youtube') {
    expansion.tracks = [null];
  }

  return expansion;
};

/**
 * Decide the tracks of an expanded request one at a time, and queue their background part. Report `index`
 * is the position in the resource. When the user cancels a prompt, the current and remaining tracks are
 * reported as skipped; the tracks already decided are still exported.
 * @param {{
 *   request: NormalizedRequest,
 *   expansion: Expansion,
 *   promptAdapter: PromptAdapter,
 *   cacheRoot: string,
 *   session: Session,
 *   prefetcher: ReturnType<typeof createPrefetcher>,
 *   services: Services,
 *   getSkipReason?: (sourceTrack: Partial<TrackMetadata> | null) => Promise<string | null>,
 *   following?: import('./prefetch').UpcomingTrack[],
 * }} params `following`: tracks processed after this request
 * @returns {Promise<Array<Promise<TrackReport>>>} One report per entry, in order. Returned without waiting for them.
 */
const runTracks = async ({ request, expansion, promptAdapter, cacheRoot, session, prefetcher, services, getSkipReason, following = [] }) => {
  const { tracks, unavailable, subfolder, editionPreference } = expansion;
  const entries = unavailable.map((entry) => ({ index: entry.index, report: Promise.resolve(unavailableReport(request, entry)) }));
  // Unavailable entries keep their album/playlist position; playable tracks fill the remaining ones.
  const takenPositions = new Set(entries.map((entry) => entry.index));
  const skippedReport = (index, sourceTrack, reason) => ({
    ...unavailableReport(request, { index, title: '', reason }),
    selectedMetadata: sourceTrack ? { title: sourceTrack.title, artist: sourceTrack.artist } : null,
    reason,
  });

  /** @returns {Promise<{ report: Promise<TrackReport> }>} An object, so that awaiting it does not wait for the job */
  const startTrack = async (index, sourceTrack) => {
    try {
      const decided = await session.decide(sourceTrack ? toLabel(sourceTrack) : request.resourceId, async () => {
        if (session.cancelled) {
          return null;
        }
        if (tracks.length > 1 && sourceTrack) {
          log(`\n=== [${index}/${tracks.length + takenPositions.size}] ${toLabel(sourceTrack)} ===`);
        }
        return decideTrack({ index, request, sourceTrack, subfolder, promptAdapter, cacheRoot, session, services, editionPreference });
      });
      if (decided) {
        const { job, report } = decided;
        return { report: job ? session.runJob(job.label, () => finalizeTrack(job)) : Promise.resolve(report) };
      }
    } catch (err) {
      if (!(err instanceof PromptCancelledError)) {
        throw err;
      }
      warn(`\n[WARN] ${err.message} Stopping.`);
    }
    return { report: Promise.resolve(skippedReport(index, sourceTrack, CANCELLED_REASON)) };
  };

  let trackIndex = 0;
  for (const [position, sourceTrack] of tracks.entries()) {
    do {
      trackIndex += 1;
    } while (takenPositions.has(trackIndex));

    const skipReason = session.cancelled ? CANCELLED_REASON : await getSkipReason?.(sourceTrack);
    if (skipReason) {
      entries.push({ index: trackIndex, report: Promise.resolve(skippedReport(trackIndex, sourceTrack, skipReason)) });
      continue;
    }
    if (request.options.auto) {
      // Without menus to slow it down, the loop would search every track at once.
      await session.whenFree();
    }
    prefetcher.prepare([...tracks.slice(position + 1).map((track) => ({ request, sourceTrack: track })), ...following]);
    entries.push({ index: trackIndex, ...(await startTrack(trackIndex, sourceTrack)) });
  }
  return entries.sort((a, b) => a.index - b.index).map((entry) => entry.report);
};

/**
 * @param {TrackReport[]} reports
 * @returns {BatchReport['summary']}
 */
const buildSummary = (reports) => ({
  succeeded: reports.filter((r) => r.status === 'succeeded'),
  partial: reports.filter((r) => r.status === 'partial'),
  skipped: reports.filter((r) => r.status === 'skipped'),
  failed: reports.filter((r) => r.status === 'failed'),
});

/**
 * Set up what single runs and file batches share: services, background session and prompts.
 * @param {RequestOptions} options
 * @param {PipelineDeps} deps
 */
const resolveDeps = (options, deps) => {
  if (!options.auto && !deps.promptAdapter) {
    throw new Error('A promptAdapter is required unless the "auto" option is set.');
  }
  const prefetcher = createPrefetcher({
    itunesSvc: deps.services?.itunesSvc || itunesService,
    spotifySvc: deps.services?.spotifySvc || spotifyService,
    ytdlSvc: deps.services?.ytdlSvc || ytdlService,
  });
  return {
    services: prefetcher.services,
    prefetcher,
    session: createSession(options),
    promptAdapter: deps.promptAdapter,
    cacheRoot: deps.cacheRoot || defaultCacheRoot,
  };
};

/**
 * Execute a normalized request (single track/video or ordered album/playlist batch) and return a structured `BatchReport`.
 * @param {NormalizedRequest} request
 * @param {PipelineDeps} [deps]
 * @returns {Promise<BatchReport>}
 */
const runPipeline = async (request, deps = {}) => {
  const run = resolveDeps(request.options, deps);
  const expansion = await expandRequest(request, run.services);
  const pendingReports = await runTracks({ request, expansion, ...run });
  run.session.announceWait();
  const reports = await Promise.all(pendingReports);
  if (reports.length === 0) {
    throw new Error(`No tracks found in this ${request.resourceType}.`);
  }

  return {
    request,
    collectionName: expansion.collectionName,
    total: reports.length,
    tracks: reports,
    summary: buildSummary(reports),
    cancelled: run.session.cancelled,
  };
};

module.exports = {
  CANCELLED_REASON,
  buildSummary,
  expandRequest,
  resolveDeps,
  resolveTrackEnrichment,
  resolveYoutubeCandidate,
  runPipeline,
  runTracks,
};
