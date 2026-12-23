const path = require('node:path');

const { validateMediaFile } = require('../helpers/ffmpegHelper');
const { createTempWorkspace, safeRemove, sanitizeFileName } = require('../helpers/fsHelper');
const { downloadCoverFromUrl, getDurationDelta } = require('../helpers/mediaHelper');
const { createTrackReport } = require('../models/trackReport');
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
 * @typedef {object} Expansion
 * @property {Array<Partial<TrackMetadata> | null>} tracks
 * @property {Array<{ index: number, title: string, reason: string }>} unavailable
 * @property {string} outputDir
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
 * @property {(ctx: { rankedCandidates: any[], hasSpotifyCredentials: boolean, error: Error | null, allowBack?: boolean }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url', urlOrId: string } | { action: 'retry' | 'spotify_fallback' | 'back' | 'keep_original' | 'skip_track' }>} selectItunesMatch
 * @property {(currentQuery: { artist: string, title: string, album: string }, includeAlbum?: boolean) => Promise<{ artist: string, title: string, album: string }>} promptRefineQuery
 * @property {(ctx: { rankedCandidates: any[], error: Error | null, allowKeepOriginal?: boolean, allowReturn?: boolean }) => Promise<{ action: 'select', item: TrackMetadata } | { action: 'manual_url', urlOrId: string } | { action: 'retry' | 'back' | 'keep_original' | 'skip_track' }>} selectSpotifyTrack
 * @property {(ctx: { candidates: any[], error: Error | null }) => Promise<{ action: 'select', candidate: any } | { action: 'manual_video', videoIdOrUrl: string } | { action: 'retry' | 'spotify_isrc_fallback' | 'skip_track' }>} selectYoutubeCandidate
 * @property {(ctx: { delta: import('../models/types').DurationComparison, canRematch?: boolean }) => Promise<'continue' | 'rematch' | 'reselect_video' | 'skip_track'>} handleDurationMismatch
 * @property {(ctx: { errorMessage: string, hasSpotifyCoverFallback: boolean }) => Promise<'retry' | 'spotify_cover' | 'no_cover' | 'skip_track'>} handleCoverFailure
 * @property {(ctx: { invalidLines: import('../models/types').ParsedInputLine[], validCount: number }) => Promise<boolean>} confirmInvalidLines
 */

/**
 * Headless / `--auto` adapter that makes deterministic top-ranked choices without interactive prompts.
 * @returns {PromptAdapter}
 */
const createAutoPromptAdapter = () => ({
  async confirmInvalidLines() {
    return true;
  },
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
  const referenceDurationMs = reference?.durationMs ?? sourceMeta.durationMs;
  const referenceLabel = reference?.label ?? (sourceMeta.source === 'spotify' ? 'Spotify entry' : sourceMeta.source === 'youtube' ? 'YouTube probe' : 'source');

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

    const rankedCandidates = itunesSvc.rankCandidates(candidates, referenceDurationMs, referenceLabel, editionPreference);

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
      allowBack,
    });

    if (decision.action === 'select') {
      return matchedResult(decision.item, true);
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
        const lookupTracks = (await itunesSvc.lookupResource(decision.urlOrId)).tracks;
        if (lookupTracks.length === 0) {
          console.warn('[WARN] No songs found on iTunes for that URL/ID.');
          continue;
        }
        if (lookupTracks.length === 1) {
          return matchedResult(lookupTracks[0], true);
        }
        const manualRanked = itunesSvc.rankCandidates(lookupTracks, referenceDurationMs, referenceLabel, editionPreference);
        const subDecision = await promptAdapter.selectItunesMatch({ rankedCandidates: manualRanked, hasSpotifyCredentials: spotifySvc.hasCredentials(), error: null, allowBack });
        if (subDecision.action === 'select') {
          return matchedResult(subDecision.item, true);
        }
        if (subDecision.action === 'skip_track') {
          return skippedResult();
        }
        if (subDecision.action === 'back') {
          return { back: true };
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
const downloadCoverWithFallback = async ({ workDir, primaryCoverUrl, spotifyCoverUrl, auto, promptAdapter }) => {
  const coverDest = path.join(workDir, 'cover.jpg');
  let currentUrl = primaryCoverUrl || spotifyCoverUrl || null;

  while (currentUrl) {
    try {
      const downloaded = await downloadCoverFromUrl(coverDest, currentUrl);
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
 * Download media, validate via ffprobe, handle a duration mismatch (iTunes re-match or video re-selection),
 * download cover, and publish files.
 */
const downloadValidateAndPublish = async ({
  workDir,
  outputDir,
  finalMetadata: initialMetadata,
  itunesMatched: initialItunesMatched,
  spotifyCoverUrl: initialSpotifyCoverUrl,
  rematch = null,
  initialCandidate,
  video,
  videoOnly,
  auto,
  promptAdapter,
  report,
  services: { spotifySvc, ytdlSvc },
}) => {
  let finalMetadata = initialMetadata;
  let itunesMatched = initialItunesMatched;
  let spotifyCoverUrl = initialSpotifyCoverUrl;
  let selectedCandidate = initialCandidate;
  let rawAudioFile = null;
  let rawVideoFile = null;
  let sourceFormatId = null;
  let validation = null;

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

    report.selectedVideo = {
      id: selectedCandidate.id,
      url: selectedCandidate.url,
      title: selectedCandidate.title,
      channel: selectedCandidate.channel,
      durationSec: selectedCandidate.durationSec,
      isArtTrack: selectedCandidate.isArtTrack,
    };

    await safeRemove(rawAudioFile);
    await safeRemove(rawVideoFile);
    rawAudioFile = null;
    rawVideoFile = null;
    sourceFormatId = null;

    if (video || videoOnly) {
      const videoDl = await ytdlSvc.downloadVideoFromVideoId(selectedCandidate.url, finalMetadata.artist, finalMetadata.title, { workDir });
      rawVideoFile = videoDl.filePath;
      sourceFormatId = videoDl.sourceFormatId ?? null;
      if (!videoDl.ytDlpMetadata.isArtTrack && !videoOnly) {
        report.warnings.push('Selected video does not appear to be a YouTube Music Art Track.');
      }
    } else {
      const audioDl = await ytdlSvc.downloadAudioFromVideoId(selectedCandidate.url, finalMetadata.artist, finalMetadata.title, { workDir });
      rawAudioFile = audioDl.filePath;
      sourceFormatId = audioDl.sourceFormatId ?? null;
      if (!audioDl.ytDlpMetadata.isArtTrack) {
        report.warnings.push('Selected audio does not appear to be a YouTube Music Art Track.');
      }
    }

    const downloadedFile = rawAudioFile || rawVideoFile;
    validation = await validateMediaFile(downloadedFile, { requireAudio: !videoOnly, requireVideo: video || videoOnly });
    if (!validation.valid) {
      throw new Error(`Downloaded media failed ffprobe validation: ${downloadedFile}`);
    }

    const actualDurationSec = /** @type {number} */ (validation.durationSec);
    let action = null;
    // Each re-match re-evaluates the same downloaded file against the new entry.
    while (true) {
      const referenceLabel = itunesMatched ? 'iTunes entry' : 'source';
      report.selectedVideo.preDownloadDelta = getDurationDelta(selectedCandidate.durationSec, finalMetadata.durationMs, referenceLabel);
      const postDelta = getDurationDelta(actualDurationSec, finalMetadata.durationMs, referenceLabel);
      report.durationCheck = { expectedDurationMs: finalMetadata.durationMs ?? null, actualDurationSec, delta: postDelta };
      if (!postDelta.isMismatch) {
        break;
      }

      const warnMsg = `Post-download ffprobe duration mismatch (${postDelta.displayText})`;
      console.warn(`[WARN] ${warnMsg}`);
      if (!report.warnings.includes(warnMsg)) {
        report.warnings.push(warnMsg);
      }
      if (auto) {
        break;
      }
      action = await promptAdapter.handleDurationMismatch({ delta: postDelta, canRematch: Boolean(rematch) });
      if (action !== 'rematch') {
        break;
      }

      const result = await rematch(actualDurationSec);
      if (result.action === 'skip') {
        report.status = 'skipped';
        report.reason = 'Skipped at metadata enrichment step.';
        return report;
      }
      if (result.action === 'updated') {
        ({ finalMetadata, itunesMatched } = result);
        spotifyCoverUrl = result.spotifyCoverUrl || spotifyCoverUrl;
      }
    }

    if (action === 'reselect_video') {
      selectedCandidate = null;
      continue;
    }
    if (action === 'skip_track') {
      report.status = 'skipped';
      report.reason = 'Skipped due to post-download duration mismatch.';
      return report;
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
    });
    if (coverResult.skipped) {
      report.status = 'skipped';
      report.reason = 'Skipped at cover download step.';
      return report;
    }
    coverFile = coverResult.coverFile;
  }

  const published = await publishTrackOutputs({
    workDir,
    outputDir,
    metadata: finalMetadata,
    coverFile,
    rawAudioFile,
    rawVideoFile,
    audioProbe: validation,
    sourceFormatId,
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
 * `editionPreference` is shared by the tracks of one album and receives the first matched collection.
 */
const processTrackItem = async ({ index, request, sourceTrack, outputDir, promptAdapter, cacheRoot = defaultCacheRoot, services = {}, editionPreference = null }) => {
  const itunesSvc = services.itunesSvc || itunesService;
  const spotifySvc = services.spotifySvc || spotifyService;
  const ytdlSvc = services.ytdlSvc || ytdlService;
  const { video, videoOnly, auto, overrides } = request.options;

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

    const enrichmentParams = { sourceMeta: effectiveSourceMeta, storefront: request.storefront, overrides, auto, promptAdapter, itunesSvc, spotifySvc };
    // Whether this track chose the album edition that the following tracks prefer.
    let pinnedEdition = false;
    const pinEdition = (matched, metadata) => {
      if (editionPreference && matched && (pinnedEdition || !editionPreference.collectionId)) {
        editionPreference.collectionId = metadata.collectionId;
        pinnedEdition = true;
      }
    };
    const toSelectedMetadata = ({ source, sourceId, storefront, title, artist, album, durationMs }) => ({ source, sourceId, storefront, title, artist, album, durationMs });

    if (!videoOnly) {
      const enrichment = await resolveTrackEnrichment({
        ...enrichmentParams,
        isAlreadyItunes: request.provider === 'apple' && effectiveSourceMeta.source === 'itunes',
        editionPreference,
      });

      report.warnings.push(...enrichment.warnings);
      if (enrichment.skipped) {
        report.status = 'skipped';
        report.reason = 'Skipped at metadata enrichment step.';
        return report;
      }
      report.itunesMatched = enrichment.itunesMatched;
      finalMetadata = enrichment.enrichedMeta;
      // Pin the first matched iTunes collection so the rest of the album stays on that edition.
      pinEdition(enrichment.itunesMatched, finalMetadata);
      spotifyCoverUrl = enrichment.spotifyCoverUrl;
    }

    report.selectedMetadata = toSelectedMetadata(finalMetadata);

    /** Search iTunes again, ranking entries against the duration of the downloaded file. */
    const rematch = async (actualDurationSec) => {
      const enrichment = await resolveTrackEnrichment({
        ...enrichmentParams,
        isAlreadyItunes: false,
        reference: { durationMs: Math.round(actualDurationSec * 1000), label: 'downloaded file' },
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
      report.warnings.push(...enrichment.warnings);
      report.itunesMatched = enrichment.itunesMatched;
      report.selectedMetadata = toSelectedMetadata(enrichment.enrichedMeta);
      pinEdition(enrichment.itunesMatched, enrichment.enrichedMeta);
      return { action: 'updated', finalMetadata: enrichment.enrichedMeta, itunesMatched: enrichment.itunesMatched, spotifyCoverUrl: enrichment.spotifyCoverUrl };
    };

    const initialCandidate = directVideoId
      ? {
          id: directVideoId,
          url: ytdlSvc.parseYoutubeVideoUrl(directVideoId).canonicalUrl,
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
      rematch: videoOnly ? null : rematch,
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

  const resource = await itunesSvc.lookupResource(resourceId, { resourceType: isAlbum ? 'album' : 'track', country: storefront });
  const found = resource.tracks.filter(matchesRequest);
  if (found.length > 0) {
    return { ...resource, tracks: found };
  }

  if (searchHint) {
    console.warn(`[WARN] iTunes lookup returned nothing for ${resourceType} ${resourceId}; searching for "${searchHint}" instead.`);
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
  const expansion = { tracks: [], unavailable: [], outputDir: request.options.outputDir, collectionName: undefined, editionPreference: null };
  const useSubfolder = (name, fallback) => {
    expansion.outputDir = path.join(request.options.outputDir, sanitizeFileName(name) || fallback);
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
 * Process the tracks of an expanded request one at a time. Report `index` is the position in the resource.
 * @param {{
 *   request: NormalizedRequest,
 *   expansion: Expansion,
 *   promptAdapter: PromptAdapter,
 *   cacheRoot: string,
 *   services: { itunesSvc: typeof itunesService, spotifySvc: typeof spotifyService, ytdlSvc: typeof ytdlService },
 *   duplicateOf?: (sourceTrack: Partial<TrackMetadata> | null) => string | null,
 * }} params
 * @returns {Promise<TrackReport[]>}
 */
const runTracks = async ({ request, expansion, promptAdapter, cacheRoot, services, duplicateOf }) => {
  const { tracks, unavailable, outputDir, editionPreference } = expansion;
  const reports = unavailable.map((entry) => unavailableReport(request, entry));
  // Unavailable entries keep their album/playlist position; playable tracks fill the remaining ones.
  const takenPositions = new Set(reports.map((r) => r.index));
  let trackIndex = 0;
  for (const sourceTrack of tracks) {
    do {
      trackIndex += 1;
    } while (takenPositions.has(trackIndex));

    const duplicateReason = duplicateOf?.(sourceTrack);
    if (duplicateReason) {
      reports.push({
        ...unavailableReport(request, { index: trackIndex, title: '', reason: duplicateReason }),
        selectedMetadata: sourceTrack ? { title: sourceTrack.title, artist: sourceTrack.artist } : null,
        reason: duplicateReason,
      });
      continue;
    }

    if (tracks.length > 1 && sourceTrack) {
      console.log(`\n=== [${trackIndex}/${tracks.length + takenPositions.size}] ${sourceTrack.artist || 'Unknown'} - ${sourceTrack.title || 'Unknown'} ===`);
    }
    reports.push(
      await processTrackItem({
        index: trackIndex,
        request,
        sourceTrack,
        outputDir,
        promptAdapter,
        cacheRoot,
        services,
        editionPreference,
      }),
    );
  }
  return reports.sort((a, b) => a.index - b.index);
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
 * Apply the service overrides and pick the prompt adapter shared by single runs and file batches.
 * @param {{ auto: boolean }} options
 * @param {PipelineDeps} deps
 */
const resolveDeps = (options, deps) => ({
  services: {
    itunesSvc: deps.services?.itunesSvc || itunesService,
    spotifySvc: deps.services?.spotifySvc || spotifyService,
    ytdlSvc: deps.services?.ytdlSvc || ytdlService,
  },
  promptAdapter: options.auto ? createAutoPromptAdapter() : deps.promptAdapter || createAutoPromptAdapter(),
  cacheRoot: deps.cacheRoot || defaultCacheRoot,
});

/**
 * Execute a normalized request (single track/video or ordered album/playlist batch) and return a structured `BatchReport`.
 * @param {NormalizedRequest} request
 * @param {PipelineDeps} [deps]
 * @returns {Promise<BatchReport>}
 */
const runPipeline = async (request, deps = {}) => {
  const { services, promptAdapter, cacheRoot } = resolveDeps(request.options, deps);
  const expansion = await expandRequest(request, services);
  const reports = await runTracks({ request, expansion, promptAdapter, cacheRoot, services });

  return {
    request,
    collectionName: expansion.collectionName,
    total: reports.length,
    tracks: reports,
    summary: buildSummary(reports),
  };
};

module.exports = {
  buildSummary,
  createAutoPromptAdapter,
  downloadCoverWithFallback,
  expandRequest,
  processTrackItem,
  resolveSpotifyInteractive,
  resolveTrackEnrichment,
  resolveDeps,
  resolveYoutubeCandidate,
  runPipeline,
  runTracks,
};
