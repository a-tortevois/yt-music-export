const path = require('node:path');

const { extractAudioFromVideo, validateMediaFile, writeTagsToAudioFile } = require('../helpers/ffmpegHelper');
const { publishUniqueFile, safeRemove } = require('../helpers/fsHelper');
const { buildOutputStem, toFfmpegMetadata } = require('./metadataMerge');

/**
 * @typedef {import('../models/types').TrackMetadata} TrackMetadata
 */

/**
 * Produce, validate, tag (M4A only), and publish `.m4a` and/or `.mp4` outputs from temporary workspace media.
 * In `--video` mode, explicitly reports partial status if only one of the two outputs succeeds.
 * @param {{
 *   workDir: string,
 *   outputDir: string,
 *   metadata: TrackMetadata,
 *   coverFile: string | null,
 *   rawAudioFile: string | null,
 *   rawVideoFile: string | null,
 *   video: boolean,
 *   videoOnly: boolean,
 * }} params
 * @returns {Promise<{ audioFile: string | null, videoFile: string | null, partial: boolean, errors: string[] }>}
 */
const publishTrackOutputs = async ({ workDir, outputDir, metadata, coverFile, rawAudioFile, rawVideoFile, video, videoOnly }) => {
  const stem = buildOutputStem(metadata);
  const ffmpegTags = toFfmpegMetadata(metadata);

  let audioFile = null;
  let videoFile = null;
  const errors = [];

  if (!videoOnly) {
    try {
      let preparedAudio = rawAudioFile;
      if (!preparedAudio && rawVideoFile) {
        preparedAudio = path.join(workDir, 'extracted.m4a');
        await extractAudioFromVideo(rawVideoFile, preparedAudio);
      }
      if (!preparedAudio) {
        throw new Error('No audio source available to create .m4a output.');
      }

      const taggedAudio = path.join(workDir, 'tagged.m4a');
      await writeTagsToAudioFile(preparedAudio, coverFile, ffmpegTags, taggedAudio);
      const validation = await validateMediaFile(taggedAudio, { requireAudio: true, requireVideo: false });
      if (!validation.valid) {
        throw new Error('Produced .m4a file failed ffprobe validation.');
      }

      audioFile = await publishUniqueFile(taggedAudio, outputDir, stem, '.m4a');
      await safeRemove(taggedAudio);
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

      videoFile = await publishUniqueFile(rawVideoFile, outputDir, stem, '.mp4');
    } catch (err) {
      errors.push(`MP4 export failed: ${err?.message || String(err)}`);
    }
  }

  const wantsAudio = !videoOnly;
  const wantsVideo = video || videoOnly;
  const partial = Boolean(wantsAudio && wantsVideo && ((audioFile && !videoFile) || (!audioFile && videoFile)));

  if (!audioFile && !videoFile) {
    throw new Error(errors.join('; ') || 'No output files were produced.');
  }

  return {
    audioFile,
    videoFile,
    partial,
    errors,
  };
};

module.exports = {
  publishTrackOutputs,
};
