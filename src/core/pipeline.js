const path = require('node:path');

const { getMediaDuration, validateMediaFile } = require('../helpers/ffmpegHelper');
const { createTempWorkspace, safeRemove, sanitizeFileName } = require('../helpers/fsHelper');
const { getDurationDelta } = require('../helpers/mediaHelper');
const { itunesService } = require('../services/itunesService');
const { spotifyService } = require('../services/spotifyService');
const { ytdlService } = require('../services/youtubeDownloadService');
const { publishTrackOutputs } = require('./filePublisher');
const { mergeTrackMetadata } = require('./metadataMerge');

const defaultCacheRoot = path.join(__dirname, '../../.cache');

/**
 * @typedef {import('../models/types').NormalizedRequest} NormalizedRequest
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 * @typedef {import('../models/types').TrackReport} TrackReport
 * @typedef {import('../models/types').BatchReport} BatchReport
 */

/**
 * @typedef {object} PromptAdapter
 * @property {(ctx: { rankedCandidates: any[], hasSpotifyCredentials: boolean, error: Error | null }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url', urlOrId: string } | { action: 'retry' | 'spotify_fallback' | 'keep_original' | 'skip_track' }>} selectItunesMatch
 * @property {(currentQuery: { artist: string, title: string, album: string }, includeAlbum?: boolean) => Promise<{ artist: string, title: string, album: string }>} promptRefineQuery
 * @property {(ctx: { rankedCandidates: any[], error: Error | null, allowKeepOriginal?: boolean, allowReturn?: boolean }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url', urlOrId: string } | { action: 'retry' | 'back' | 'keep_original' | 'skip_track' }>} selectSpotifyTrack
 * @property {(ctx: { candidates: any[], error: Error | null }) => Promise<{ action: 'select', candidate: any } | { action: 'manual_video', videoIdOrUrl: string } | { action: 'retry' | 'spotify_isrc_fallback' | 'skip_track' }>} selectYoutubeCandidate
 * @property {(ctx: { delta: import('../models/types').DurationComparison }) => Promise<'continue' | 'reselect_video' | 'skip_track'>} handleDurationMismatch
 * @property {(ctx: { errorMessage: string, hasSpotifyCoverFallback: boolean }) => Promise<'retry' | 'spotify_cover' | 'no_cover' | 'skip_track'>} handleCoverFailure
 */

/**
 * Headless / `--auto` adapter that makes deterministic top-ranked choices without interactive prompts.
 * @returns {PromptAdapter}
 */
const createAutoPromptAdapter = () => ({
  async selectItunesMatch({ rankedCandidates, error }) {
    if (error) {
      throw error;
    }
    if (rankedCandidates.length > 0) {
      return { action: 'select', item: rankedCandidates[0].result };
    }
    return { action: 'keep_original' };
  },
  async promptRefineQuery(currentQuery) {
    return currentQuery;
  },
  async selectSpotifyTrack({ rankedCandidates, error }) {
    if (error) {
      throw error;
    }
    if (rankedCandidates.length > 0) {
      return { action: 'select', item: rankedCandidates[0].result };
    }
    return { action: 'keep_original' };
  },
  async selectYoutubeCandidate({ candidates, error }) {
    if (error) {
      throw error;
    }
    if (candidates.length === 0) {
      throw new Error('No YouTube candidates found in --auto mode.');
    }
    return { action: 'select', candidate: candidates[0] };
  },
  async handleDurationMismatch() {
    return 'continue';
  },
  async handleCoverFailure({ hasSpotifyCoverFallback }) {
    return hasSpotifyCoverFallback ? 'spotify_cover' : 'no_cover';
  },
});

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
 * }} params
 */
const resolveSpotifyInteractive = async ({ initialQuery, referenceDurationMs, referenceLabel, promptAdapter, spotifySvc, allowKeepOriginal = true, allowReturn = false }) => {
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

    const rankedCandidates = spotifySvc.rankCandidates(results, referenceDurationMs, referenceLabel);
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
        console.warn('[WARN] Empty Spotify URL/ID entered.');
        continue;
      }
      try {
        const track = await spotifySvc.getTrackByUrlOrId(choice.urlOrId);
        return { status: 'selected', track };
      } catch (err) {
        console.warn(`[WARN] ${err?.message || err}`);
        continue;
      }
    }
    return { status: choice.action };
  }
};

/**
 * Enrich an original track metadata entry via iTunes (Step 5), with Spotify fallback & Keep-original options.
 */
const resolveTrackEnrichment = async ({ sourceMeta, isAlreadyItunes, storefront, overrides, auto, promptAdapter, itunesSvc, spotifySvc }) => {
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
      enrichedMeta: mergeTrackMetadata(null, sourceMeta, overrides),
      spotifyCoverUrl,
      spotifyTrackMeta,
      warnings,
    };
  };
  const matchedResult = (entry, itunesMatched = true) => ({
    skipped: false,
    itunesMatched,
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
    return matchedResult(sourceMeta, true);
  }

  let query = {
    artist: overrides.artist || sourceMeta.artist || '',
    title: overrides.title || sourceMeta.title || '',
    album: overrides.album || sourceMeta.album || '',
  };
  const referenceDurationMs = sourceMeta.durationMs;
  const referenceLabel = sourceMeta.source === 'spotify' ? 'Spotify entry' : sourceMeta.source === 'youtube' ? 'YouTube probe' : 'source';

  while (true) {
    let candidates = [];
    let searchError = null;

    if (query.artist || query.title || query.album) {
      try {
        candidates = await itunesSvc.searchForItem({ artist: query.artist, album: query.album, track: query.title, country: storefront });
      } catch (err) {
        searchError = err;
        warnings.push(err?.message || String(err));
      }
    }

    const rankedCandidates = itunesSvc.rankCandidates(candidates, referenceDurationMs, referenceLabel);

    if (auto) {
      if (searchError) {
        console.warn(`[WARN] ${searchError.message} Continuing with original metadata (--auto).`);
        return keepOriginalResult();
      }
      if (rankedCandidates.length > 0) {
        return matchedResult(rankedCandidates[0].result, true);
      }
      return keepOriginalResult('No iTunes match found in --auto mode; kept original metadata without Apple match validation.');
    }

    const decision = await promptAdapter.selectItunesMatch({
      rankedCandidates,
      hasSpotifyCredentials: spotifySvc.hasCredentials(),
      error: searchError,
    });

    if (decision.action === 'select') {
      return matchedResult(decision.item, true);
    }
    if (decision.action === 'skip_track') {
      return skippedResult();
    }
    if (decision.action === 'keep_original') {
      return keepOriginalResult('iTunes enrichment skipped by user; using original metadata (not validated against Apple match).');
    }
    if (decision.action === 'retry') {
      query = await promptAdapter.promptRefineQuery(query, true);
      continue;
    }
    if (decision.action === 'manual_url') {
      if (!decision.urlOrId) {
        console.warn('[WARN] Empty Apple Music / iTunes URL or ID.');
        continue;
      }
      try {
        const lookupTracks = await itunesSvc.lookupByUrlOrId(decision.urlOrId);
        if (lookupTracks.length === 0) {
          console.warn('[WARN] No songs found on iTunes for that URL/ID.');
          continue;
        }
        if (lookupTracks.length === 1) {
          return matchedResult(lookupTracks[0], true);
        }
        const manualRanked = itunesSvc.rankCandidates(lookupTracks, referenceDurationMs, referenceLabel);
        const subDecision = await promptAdapter.selectItunesMatch({ rankedCandidates: manualRanked, hasSpotifyCredentials: spotifySvc.hasCredentials(), error: null });
        if (subDecision.action === 'select') {
          return matchedResult(subDecision.item, true);
        }
        if (subDecision.action === 'skip_track') {
          return skippedResult();
        }
      } catch (err) {
        console.warn(`[WARN] ${err?.message || err}`);
      }
      continue;
    }
    if (decision.action === 'spotify_fallback') {
      const spResult = await resolveSpotifyInteractive({
        initialQuery: query,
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
        return matchedResult(spResult.track, false);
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
  let ytQuery = {
    artist: metadata.artist || '',
    title: metadata.title || '',
    allArtists: metadata.allArtists || [],
    isrc: metadata.isrc || '',
    durationMs: metadata.durationMs || 0,
    referenceLabel: itunesMatched ? 'iTunes entry' : metadata.source === 'spotify' ? 'Spotify entry' : 'reference',
  };

  while (true) {
    let candidates = [];
    let searchError = null;

    try {
      candidates = await ytdlSvc.searchYoutubeCandidates(ytQuery);
    } catch (err) {
      searchError = err;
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
      continue;
    }
    if (decision.action === 'manual_video') {
      if (!decision.videoIdOrUrl) {
        console.warn('[WARN] Empty YouTube video ID or URL.');
        continue;
      }
      try {
        const parsed = ytdlSvc.parseYoutubeVideoUrl(decision.videoIdOrUrl);
        return {
          skipped: false,
          candidate: {
            id: parsed.videoId,
            url: parsed.canonicalUrl,
            title: parsed.videoId,
            channel: 'Manual entry',
            durationSec: null,
            isArtTrack: false,
          },
        };
      } catch (err) {
        console.warn(`[WARN] ${err?.message || err}`);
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
        if (!spResult.track.isrc) {
          console.warn('[WARN] Selected Spotify track does not expose an ISRC; re-searching YouTube with updated artist list.');
        }
      }
    }
  }
};

/**
 * Download cover artwork with Spotify cover fallback when iTunes artwork is unavailable or fails.
 */
const downloadCoverWithFallback = async ({ workDir, primaryCoverUrl, spotifyCoverUrl, auto, promptAdapter, itunesSvc }) => {
  const coverDest = path.join(workDir, 'cover.jpg');
  let currentUrl = primaryCoverUrl || spotifyCoverUrl || null;

  while (currentUrl) {
    try {
      const downloaded = await itunesSvc.downloadCoverFromUrl(coverDest, currentUrl);
      return { skipped: false, coverFile: downloaded };
    } catch (err) {
      const errorMessage = err?.message || String(err);
      console.warn(`[WARN] Cover artwork download failed: ${errorMessage}`);
      const hasSpotifyCoverFallback = Boolean(spotifyCoverUrl && spotifyCoverUrl !== currentUrl);

      if (auto) {
        if (hasSpotifyCoverFallback) {
          currentUrl = spotifyCoverUrl;
          continue;
        }
        return { skipped: false, coverFile: null };
      }

      const action = await promptAdapter.handleCoverFailure({ errorMessage, hasSpotifyCoverFallback });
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
 * Download media, validate via ffprobe, handle duration mismatch re-selection, download cover, and publish files.
 */
const downloadValidateAndPublish = async ({
  workDir,
  outputDir,
  finalMetadata,
  itunesMatched,
  spotifyCoverUrl,
  directVideoId,
  initialCandidate,
  video,
  videoOnly,
  auto,
  promptAdapter,
  report,
  services: { itunesSvc, spotifySvc, ytdlSvc },
}) => {
  let selectedCandidate = initialCandidate;
  let rawAudioFile = null;
  let rawVideoFile = null;

  while (true) {
    if (!selectedCandidate) {
      const ytRes = await resolveYoutubeCandidate({
        metadata: finalMetadata,
        itunesMatched,
        auto,
        promptAdapter,
        ytdlSvc,
        spotifySvc,
      });
      if (ytRes.skipped) {
        report.status = 'skipped';
        report.reason = 'Skipped at YouTube video selection step.';
        return report;
      }
      selectedCandidate = ytRes.candidate;
    }

    const preDelta = getDurationDelta(selectedCandidate.durationSec, finalMetadata.durationMs, itunesMatched ? 'iTunes entry' : 'source');
    report.selectedVideo = {
      id: selectedCandidate.id,
      url: selectedCandidate.url,
      title: selectedCandidate.title,
      channel: selectedCandidate.channel,
      durationSec: selectedCandidate.durationSec,
      isArtTrack: selectedCandidate.isArtTrack,
      preDownloadDelta: preDelta,
    };

    await safeRemove(rawAudioFile);
    await safeRemove(rawVideoFile);
    rawAudioFile = null;
    rawVideoFile = null;

    if (video || videoOnly) {
      const videoDl = await ytdlSvc.downloadVideoFromVideoId(selectedCandidate.url, finalMetadata.artist, finalMetadata.title, { workDir });
      rawVideoFile = videoDl.filePath;
      if (!videoDl.ytDlpMetadata.isArtTrack && !videoOnly) {
        report.warnings.push('Selected video does not appear to be a YouTube Music Art Track.');
      }
    } else {
      const audioDl = await ytdlSvc.downloadAudioFromVideoId(selectedCandidate.url, finalMetadata.artist, finalMetadata.title, { workDir });
      rawAudioFile = audioDl.filePath;
      if (!audioDl.ytDlpMetadata.isArtTrack) {
        report.warnings.push('Selected audio does not appear to be a YouTube Music Art Track.');
      }
    }

    const downloadedFile = rawAudioFile || rawVideoFile;
    const validation = await validateMediaFile(downloadedFile, { requireAudio: !videoOnly, requireVideo: video || videoOnly });
    if (!validation.valid) {
      throw new Error(`Downloaded media failed ffprobe validation: ${downloadedFile}`);
    }

    const actualDurationSec = validation.durationSec ?? (await getMediaDuration(downloadedFile));
    const postDelta = getDurationDelta(actualDurationSec, finalMetadata.durationMs, itunesMatched ? 'iTunes entry' : 'source');
    report.durationCheck = { expectedDurationMs: finalMetadata.durationMs ?? null, actualDurationSec, delta: postDelta };

    if (postDelta.isMismatch) {
      const warnMsg = `Post-download ffprobe duration mismatch (${postDelta.displayText})`;
      console.warn(`[WARN] ${warnMsg}`);
      report.warnings.push(warnMsg);
      if (!auto && !directVideoId) {
        const action = await promptAdapter.handleDurationMismatch({ delta: postDelta });
        if (action === 'reselect_video') {
          selectedCandidate = null;
          continue;
        }
        if (action === 'skip_track') {
          report.status = 'skipped';
          report.reason = 'Skipped due to post-download duration mismatch.';
          return report;
        }
      }
    }
    break;
  }

  let coverFile = null;
  if (!videoOnly) {
    const coverResult = await downloadCoverWithFallback({
      workDir,
      primaryCoverUrl: finalMetadata.coverUrl || null,
      spotifyCoverUrl,
      auto,
      promptAdapter,
      itunesSvc,
    });
    if (coverResult.skipped) {
      report.status = 'skipped';
      report.reason = 'Skipped at cover download step.';
      return report;
    }
    coverFile = coverResult.coverFile;
  }

  const published = await publishTrackOutputs({ workDir, outputDir, metadata: finalMetadata, coverFile, rawAudioFile, rawVideoFile, video, videoOnly });
  report.producedFiles = { audioFile: published.audioFile, videoFile: published.videoFile };
  report.warnings.push(...published.errors);
  report.status = published.partial ? 'partial' : 'succeeded';
  if (published.partial) {
    report.reason = published.errors.join('; ') || 'Only one of M4A/MP4 outputs succeeded in --video mode.';
  }
  return report;
};

/**
 * Process a single track through the 10-step workflow inside an isolated temporary workspace.
 * @param {{
 *   index: number,
 *   request: NormalizedRequest,
 *   sourceTrack: Partial<TrackMetadata> | null,
 *   outputDir: string,
 *   promptAdapter: PromptAdapter,
 *   cacheRoot?: string,
 *   services?: { itunesSvc?: typeof itunesService, spotifySvc?: typeof spotifyService, ytdlSvc?: typeof ytdlService },
 * }} params
 * @returns {Promise<TrackReport>}
 */
const processTrackItem = async ({ index, request, sourceTrack, outputDir, promptAdapter, cacheRoot = defaultCacheRoot, services = {} }) => {
  const itunesSvc = services.itunesSvc || itunesService;
  const spotifySvc = services.spotifySvc || spotifyService;
  const ytdlSvc = services.ytdlSvc || ytdlService;
  const { video, videoOnly, auto, overrides } = request.options;

  /** @type {TrackReport} */
  const report = {
    index,
    input: {
      provider: request.provider,
      resourceType: request.resourceType,
      resourceId: request.resourceId,
      ...(sourceTrack?.sourceId ? { trackId: sourceTrack.sourceId } : {}),
      ...(request.storefront ? { storefront: request.storefront } : {}),
    },
    status: 'failed',
    itunesMatched: false,
    selectedMetadata: null,
    selectedVideo: null,
    durationCheck: { expectedDurationMs: null, actualDurationSec: null, delta: null },
    producedFiles: { audioFile: null, videoFile: null },
    warnings: [],
    reason: null,
  };

  if (sourceTrack?.isPlayable === false) {
    report.status = 'skipped';
    report.reason = sourceTrack.unavailableReason || 'Track is unavailable or unplayable.';
    return report;
  }

  let workDir = '';
  try {
    workDir = await createTempWorkspace(cacheRoot, `track-${index}-`);

    let effectiveSourceMeta = sourceTrack ? { ...sourceTrack } : {};
    const directVideoId = request.provider === 'youtube' ? request.resourceId : '';
    let directVideoProbe = null;

    if (request.provider === 'youtube') {
      console.log('-- Probing YouTube video metadata (pre-download)');
      directVideoProbe = await ytdlSvc.probeVideoMetadata(request.resourceId);
      report.warnings.push(...directVideoProbe.merged.warnings);
      effectiveSourceMeta = {
        title: overrides.title || directVideoProbe.merged.title || '',
        artist: overrides.artist || directVideoProbe.merged.artist || '',
        album: overrides.album || directVideoProbe.merged.album || undefined,
        durationMs: directVideoProbe.durationMs,
        source: 'youtube',
        sourceId: directVideoProbe.videoId,
      };
    }

    let finalMetadata = mergeTrackMetadata(null, effectiveSourceMeta, overrides);
    let spotifyCoverUrl = effectiveSourceMeta.source === 'spotify' ? effectiveSourceMeta.coverUrl || null : null;

    if (!videoOnly) {
      const enrichment = await resolveTrackEnrichment({
        sourceMeta: effectiveSourceMeta,
        isAlreadyItunes: request.provider === 'apple',
        storefront: request.storefront,
        overrides,
        auto,
        promptAdapter,
        itunesSvc,
        spotifySvc,
      });

      report.warnings.push(...enrichment.warnings);
      if (enrichment.skipped) {
        report.status = 'skipped';
        report.reason = 'Skipped at metadata enrichment step.';
        return report;
      }
      report.itunesMatched = enrichment.itunesMatched;
      finalMetadata = enrichment.enrichedMeta;
      spotifyCoverUrl = enrichment.spotifyCoverUrl;
    }

    report.selectedMetadata = {
      source: finalMetadata.source,
      sourceId: finalMetadata.sourceId,
      storefront: finalMetadata.storefront,
      title: finalMetadata.title,
      artist: finalMetadata.artist,
      album: finalMetadata.album,
      durationMs: finalMetadata.durationMs,
    };

    const initialCandidate = directVideoId
      ? {
          id: directVideoId,
          url: ytdlSvc.normalizeVideoUrl(directVideoId),
          title: directVideoProbe?.merged.title || finalMetadata.title || directVideoId,
          channel: directVideoProbe?.oembed.authorName || '',
          durationSec: directVideoProbe?.durationSec ?? null,
          isArtTrack: Boolean(directVideoProbe?.ytDlp.isArtTrack),
        }
      : null;

    return await downloadValidateAndPublish({
      workDir,
      outputDir,
      finalMetadata,
      itunesMatched: report.itunesMatched,
      spotifyCoverUrl,
      directVideoId,
      initialCandidate,
      video,
      videoOnly,
      auto,
      promptAdapter,
      report,
      services: { itunesSvc, spotifySvc, ytdlSvc },
    });
  } catch (err) {
    report.status = 'failed';
    report.reason = err?.message || String(err);
    return report;
  } finally {
    await safeRemove(workDir);
  }
};

/**
 * Execute a normalized request (single track/video or ordered album/playlist batch) and return a structured `BatchReport`.
 * @param {NormalizedRequest} request
 * @param {{ promptAdapter?: PromptAdapter, cacheRoot?: string, services?: { itunesSvc?: typeof itunesService, spotifySvc?: typeof spotifyService, ytdlSvc?: typeof ytdlService } }} [deps]
 * @returns {Promise<BatchReport>}
 */
const runPipeline = async (request, deps = {}) => {
  const itunesSvc = deps.services?.itunesSvc || itunesService;
  const spotifySvc = deps.services?.spotifySvc || spotifyService;
  const ytdlSvc = deps.services?.ytdlSvc || ytdlService;
  const promptAdapter = request.options.auto ? createAutoPromptAdapter() : deps.promptAdapter || createAutoPromptAdapter();
  const cacheRoot = deps.cacheRoot || defaultCacheRoot;

  let collectionName;
  let targetOutputDir = request.options.outputDir;
  /** @type {Array<Partial<TrackMetadata> | null>} */
  let tracksToProcess = [];
  /** @type {TrackReport[]} */
  const preSkippedReports = [];

  if (request.provider === 'spotify') {
    await spotifySvc.init();
    if (request.resourceType === 'track') {
      const track = await spotifySvc.getTrackByUrlOrId(request.resourceId);
      tracksToProcess = [track];
    } else if (request.resourceType === 'album') {
      const album = await spotifySvc.getAlbumByUrlOrId(request.resourceId);
      collectionName = album.name;
      targetOutputDir = path.join(request.options.outputDir, sanitizeFileName(`${album.artist} - ${album.name}`) || 'spotify-album');
      tracksToProcess = album.tracks;
    } else if (request.resourceType === 'playlist') {
      const playlist = await spotifySvc.getPlaylistByUrlOrId(request.resourceId);
      collectionName = playlist.name;
      targetOutputDir = path.join(request.options.outputDir, sanitizeFileName(playlist.name) || 'spotify-playlist');
      for (const unavailable of playlist.unavailableTracks || []) {
        preSkippedReports.push({
          index: unavailable.index,
          input: { provider: 'spotify', resourceType: 'playlist', resourceId: request.resourceId },
          status: 'skipped',
          itunesMatched: false,
          selectedMetadata: { title: unavailable.title },
          selectedVideo: null,
          durationCheck: { expectedDurationMs: null, actualDurationSec: null, delta: null },
          producedFiles: { audioFile: null, videoFile: null },
          warnings: [],
          reason: `Unavailable playlist entry (${unavailable.reason})`,
        });
      }
      tracksToProcess = playlist.tracks;
    }
  } else if (request.provider === 'apple') {
    await itunesSvc.init();
    const resource = await itunesSvc.lookupResource(request.resourceId, {
      resourceType: request.resourceType === 'album' ? 'album' : 'track',
      country: request.storefront,
    });
    if (resource.tracks.length === 0) {
      throw new Error(`No Apple Music / iTunes tracks found for ${request.resourceType} ID ${request.resourceId}.`);
    }
    if (request.resourceType === 'album') {
      collectionName = resource.albumName;
      targetOutputDir = path.join(request.options.outputDir, sanitizeFileName(`${resource.artistName || ''} - ${resource.albumName || 'apple-album'}`) || 'apple-album');
      tracksToProcess = resource.tracks;
    } else {
      tracksToProcess = [resource.tracks[0]];
    }
  } else if (request.provider === 'youtube') {
    tracksToProcess = [null];
  }

  const reports = [...preSkippedReports];
  for (let i = 0; i < tracksToProcess.length; i += 1) {
    const sourceTrack = tracksToProcess[i];
    const trackIndex = i + 1;
    if (tracksToProcess.length > 1 && sourceTrack) {
      console.log(`\n=== [${trackIndex}/${tracksToProcess.length}] ${sourceTrack.artist || 'Unknown'} - ${sourceTrack.title || 'Unknown'} ===`);
    }
    const trackReport = await processTrackItem({
      index: trackIndex,
      request,
      sourceTrack,
      outputDir: targetOutputDir,
      promptAdapter,
      cacheRoot,
      services: { itunesSvc, spotifySvc, ytdlSvc },
    });
    reports.push(trackReport);
  }

  const summary = {
    succeeded: reports.filter((r) => r.status === 'succeeded'),
    partial: reports.filter((r) => r.status === 'partial'),
    skipped: reports.filter((r) => r.status === 'skipped'),
    failed: reports.filter((r) => r.status === 'failed'),
  };

  return {
    request,
    collectionName,
    total: reports.length,
    tracks: reports,
    summary,
  };
};

module.exports = {
  createAutoPromptAdapter,
  downloadCoverWithFallback,
  processTrackItem,
  resolveSpotifyInteractive,
  resolveTrackEnrichment,
  resolveYoutubeCandidate,
  runPipeline,
};
