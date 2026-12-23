const { mkdir } = require('node:fs/promises');
const path = require('node:path');

const { COMPACT_BITRATE_BPS, COMPACT_SUBDIR, RAW_SUBDIR } = require('../config');
const { chooseAudioStrategy, convertM4aFile, detectAacEncoder, probeMediaFile, validateMediaFile, validateProducedAudio, writeTagsToAudioFile } = require('../helpers/ffmpegHelper');
const { publishUniqueFiles } = require('../helpers/fsHelper');
const { buildOutputStem, toFfmpegMetadata } = require('./metadataMerge');

/**
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 * @typedef {import('../models/types').AudioReport} AudioReport
 * @typedef {import('../models/types').TrackOutcomeStatus} TrackOutcomeStatus
 * @typedef {import('../helpers/ffmpegHelper').MediaProbeResult} MediaProbeResult
 */

const processAudioTarget = async ({ sourceInput, rawPath, taggedPath, audioArgs, expectedCodec, checkBitrate320k, showProgress, progressLabel, durationSec, coverFile, ffmpegTags, convertFn, tagFn, validateFn }) => {
  await convertFn({ input: sourceInput, output: rawPath, audioArgs, showProgress, progressLabel, durationSec });

  const postConvert = await validateFn(rawPath, { expectedCodec, sourceDurationSec: durationSec, checkBitrate320k });
  if (!postConvert.valid) {
    throw new Error(postConvert.error || `Post-conversion validation failed for ${rawPath}`);
  }

  await tagFn(rawPath, coverFile, ffmpegTags, taggedPath);

  const postTag = await validateFn(taggedPath, { expectedCodec, sourceDurationSec: durationSec, checkBitrate320k });
  if (!postTag.valid) {
    throw new Error(postTag.error || `Post-tagging validation failed for ${taggedPath}`);
  }

  return { taggedPath, warnings: postTag.warnings };
};

/**
 * Convert, validate, tag (via `-codec copy`), re-validate, and publish the same file name in `raw/` and `320k/`.
 * An AAC source is already compact: its only version goes to both folders.
 */
const produceAndPublishAudioOutputs = async ({ workDir, outputDir, subfolder, stem, ffmpegTags, coverFile, sourceInput, audioProbe = null, sourceFormatId = null, deps = {} }) => {
  const convertFn = deps.convertM4aFile || convertM4aFile;
  const tagFn = deps.writeTagsToAudioFile || writeTagsToAudioFile;
  const validateFn = deps.validateProducedAudio || validateProducedAudio;
  const detectEncoderFn = deps.detectAacEncoder || detectAacEncoder;
  const probeFn = deps.probeMediaFile || probeMediaFile;

  const rawDir = path.join(outputDir, RAW_SUBDIR, subfolder);
  const compactDir = path.join(outputDir, COMPACT_SUBDIR, subfolder);
  const errors = [];
  const warnings = [];
  /** @type {AudioReport | null} */
  let audioReport = null;

  if (!sourceInput) {
    errors.push('M4A export failed: No audio source available to create .m4a output.');
    return { audioFile: null, compactAudioFile: null, audioReport, errors, warnings };
  }

  const probe = audioProbe || (await probeFn(sourceInput));
  // The .mp4 video track can outlast its audio track: compare outputs to the audio stream when its duration is known.
  const sourceDurationSec = Number.parseFloat(probe.audioStream?.duration ?? '') || probe.durationSec;
  const aacEncoder = await detectEncoderFn();
  const strategy = chooseAudioStrategy(probe, { aacEncoder });

  audioReport = {
    sourceCodec: strategy.sourceCodec,
    sourceFormatId: sourceFormatId ?? null,
    sourceBitrate: probe.audioStream?.bit_rate ?? probe.formatBitrate ?? null,
    sourceSampleRate: probe.audioStream?.sample_rate ?? null,
    main: { strategy: strategy.main.mode, outputCodec: strategy.main.outputCodec, file: null },
    compact: strategy.compact ? { outputCodec: 'aac', bitrate: COMPACT_BITRATE_BPS, file: null } : null,
    ...(strategy.compact === null ? { compactSkippedReason: 'source_already_aac' } : {}),
  };

  await mkdir(workDir, { recursive: true });
  const mainRaw = path.join(workDir, 'main.raw.m4a');
  const mainTagged = path.join(workDir, 'main.tagged.m4a');
  const compactRaw = path.join(workDir, 'compact.raw.m4a');
  const compactTagged = path.join(workDir, 'compact.tagged.m4a');

  const tasks = [
    processAudioTarget({
      sourceInput,
      rawPath: mainRaw,
      taggedPath: mainTagged,
      audioArgs: strategy.main.audioArgs,
      expectedCodec: strategy.main.outputCodec,
      checkBitrate320k: false,
      showProgress: strategy.main.mode === 'encode' && !strategy.compact,
      progressLabel: strategy.main.mode === 'encode' ? `Encoding ${strategy.main.outputCodec.toUpperCase()}` : 'Remuxing audio',
      durationSec: sourceDurationSec,
      coverFile,
      ffmpegTags,
      convertFn,
      tagFn,
      validateFn,
    }),
  ];

  if (strategy.compact) {
    tasks.push(
      processAudioTarget({
        sourceInput,
        rawPath: compactRaw,
        taggedPath: compactTagged,
        audioArgs: strategy.compact.audioArgs,
        expectedCodec: strategy.compact.outputCodec,
        checkBitrate320k: true,
        showProgress: true,
        progressLabel: 'Encoding AAC 320k',
        durationSec: sourceDurationSec,
        coverFile,
        ffmpegTags,
        convertFn,
        tagFn,
        validateFn,
      }),
    );
  }

  const settled = await Promise.allSettled(tasks);
  const mainResult = settled[0];
  const compactResult = strategy.compact ? settled[1] : null;

  if (mainResult.status === 'rejected') {
    errors.push(`M4A export failed: ${mainResult.reason?.message || String(mainResult.reason)}`);
    return { audioFile: null, compactAudioFile: null, audioReport, errors, warnings };
  }

  warnings.push(...mainResult.value.warnings);

  if (compactResult?.status !== 'rejected') {
    warnings.push(...(compactResult?.value.warnings ?? []));
    const [publishedMain, publishedCompact] = await publishUniqueFiles(
      [
        { sourceFile: mainResult.value.taggedPath, dir: rawDir, ext: '.m4a' },
        { sourceFile: (compactResult ?? mainResult).value.taggedPath, dir: compactDir, ext: '.m4a' },
      ],
      stem,
    );
    audioReport.main.file = publishedMain;
    if (audioReport.compact) {
      audioReport.compact.file = publishedCompact;
    }
    return { audioFile: publishedMain, compactAudioFile: publishedCompact, audioReport, errors, warnings };
  }

  const [publishedMain] = await publishUniqueFiles([{ sourceFile: mainResult.value.taggedPath, dir: rawDir, ext: '.m4a' }], stem);
  audioReport.main.file = publishedMain;
  errors.push(`Compact AAC 320k export failed: ${compactResult.reason?.message || String(compactResult.reason)}`);

  return { audioFile: publishedMain, compactAudioFile: null, audioReport, errors, warnings };
};

/**
 * Produce, validate, tag (M4A only), and publish the `.m4a` files (`raw/` and `320k/`) and/or the `.mp4`.
 * Status matrix:
 * - `succeeded`: all expected files valid (main, compact if expected, `.mp4` if `--video`)
 * - `partial`: main valid but compact failed, or one of `.mp4`/`.m4a` failed in `--video` mode
 * - `failed`: main `.m4a` failed (and no `.mp4` in `--video` mode); never publishes the 320k version alone
 * @param {{
 *   workDir: string,
 *   outputDir: string,
 *   subfolder?: string,
 *   metadata: TrackMetadata,
 *   coverFile: string | null,
 *   rawAudioFile: string | null,
 *   rawVideoFile: string | null,
 *   audioProbe?: MediaProbeResult | null,
 *   sourceFormatId?: string | null,
 *   video: boolean,
 *   videoOnly: boolean,
 *   deps?: Record<string, any>,
 * }} params
 * @returns {Promise<{
 *   audioFile: string | null,
 *   compactAudioFile: string | null,
 *   videoFile: string | null,
 *   audio: AudioReport | null,
 *   status: TrackOutcomeStatus,
 *   errors: string[],
 *   warnings: string[],
 * }>}
 */
const publishTrackOutputs = async ({ workDir, outputDir, subfolder = '', metadata, coverFile, rawAudioFile, rawVideoFile, audioProbe = null, sourceFormatId = null, video, videoOnly, deps = {} }) => {
  const stem = buildOutputStem(metadata);
  const ffmpegTags = toFfmpegMetadata(metadata);

  let audioFile = null;
  let compactAudioFile = null;
  let videoFile = null;
  /** @type {AudioReport | null} */
  let audio = null;
  const errors = [];
  const warnings = [];

  if (!videoOnly) {
    try {
      const audioRes = await produceAndPublishAudioOutputs({
        workDir,
        outputDir,
        subfolder,
        stem,
        ffmpegTags,
        coverFile,
        sourceInput: rawAudioFile || rawVideoFile,
        audioProbe,
        sourceFormatId,
        deps,
      });
      audioFile = audioRes.audioFile;
      compactAudioFile = audioRes.compactAudioFile;
      audio = audioRes.audioReport;
      errors.push(...audioRes.errors);
      warnings.push(...audioRes.warnings);
    } catch (err) {
      errors.push(`M4A export failed: ${err?.message || String(err)}`);
    }
  }

  if (video || videoOnly) {
    try {
      if (!rawVideoFile) {
        throw new Error('No video file downloaded.');
      }
      const validation = await validateMediaFile(rawVideoFile, { requireAudio: false, requireVideo: true });
      if (!validation.valid) {
        throw new Error('Downloaded .mp4 file failed ffprobe validation.');
      }

      [videoFile] = await publishUniqueFiles([{ sourceFile: rawVideoFile, dir: path.join(outputDir, subfolder), ext: '.mp4' }], stem);
    } catch (err) {
      errors.push(`MP4 export failed: ${err?.message || String(err)}`);
    }
  }

  const wantsAudio = !videoOnly;
  const wantsVideo = video || videoOnly;
  const expectsCompact = Boolean(wantsAudio && audio?.compact);

  const mainOk = !wantsAudio || Boolean(audioFile);
  const compactOk = !expectsCompact || Boolean(compactAudioFile);
  const videoOk = !wantsVideo || Boolean(videoFile);

  /** @type {TrackOutcomeStatus} */
  let status = 'failed';
  if (mainOk && compactOk && videoOk) {
    status = 'succeeded';
  } else if ((wantsAudio && audioFile) || (wantsVideo && videoFile)) {
    status = 'partial';
  }

  return {
    audioFile,
    compactAudioFile,
    videoFile,
    audio,
    status,
    errors,
    warnings,
  };
};

module.exports = {
  publishTrackOutputs,
};
