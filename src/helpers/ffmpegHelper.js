const { execCommand } = require('./processHelper');
const { createProgressBar } = require('./progressHelper');

const MP4_COMPATIBLE_AUDIO_CODECS = new Set(['aac', 'alac']);

/**
 * @typedef {object} ffmpegMetadata
 * @property {string} [title]
 * @property {string} [artist]
 * @property {string} [album_artist]
 * @property {string} [album]
 * @property {number | string} [date]
 * @property {number | string} [track]
 * @property {number | string} [disc]
 * @property {string} [genre]
 */

/**
 * Detect the first audio stream codec name via ffprobe (e.g. 'aac', 'opus', 'vorbis').
 * @param {string} inputFile
 * @returns {Promise<string | null>}
 */
const getAudioCodec = async (inputFile) => {
  const stdout = await execCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'default=noprint_wrappers=1:nokey=1', inputFile]);
  const codec = stdout.trim().toLowerCase();
  return codec || null;
};

/**
 * Detect media duration in seconds via ffprobe.
 * @param {string} inputFile
 * @returns {Promise<number | null>}
 */
const getMediaDuration = async (inputFile) => {
  const stdout = await execCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', inputFile]);
  const duration = Number.parseFloat(stdout.trim());
  return Number.isFinite(duration) && duration > 0 ? duration : null;
};

/**
 * Validate a downloaded/converted media file using ffprobe before publishing.
 * Ensures at least one stream (audio and optionally video) exists and duration is readable.
 * @param {string} inputFile
 * @param {{ requireAudio?: boolean, requireVideo?: boolean }} [options]
 * @returns {Promise<{ valid: boolean, durationSec: number | null, audioCodec: string | null, videoCodec: string | null }>}
 */
const validateMediaFile = async (inputFile, options = {}) => {
  const { requireAudio = true, requireVideo = false } = options;
  const stdout = await execCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name', '-of', 'json', inputFile]);
  const parsed = JSON.parse(stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audioStream = streams.find((s) => s?.codec_type === 'audio');
  const videoStream = streams.find((s) => s?.codec_type === 'video' && s?.disposition?.attached_pic !== 1);
  const rawDuration = Number.parseFloat(String(parsed.format?.duration ?? ''));
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;

  const hasRequiredAudio = !requireAudio || Boolean(audioStream);
  const hasRequiredVideo = !requireVideo || Boolean(videoStream);

  return {
    valid: hasRequiredAudio && hasRequiredVideo && durationSec !== null,
    durationSec,
    audioCodec: audioStream?.codec_name ? String(audioStream.codec_name).toLowerCase() : null,
    videoCodec: videoStream?.codec_name ? String(videoStream.codec_name).toLowerCase() : null,
  };
};

/**
 * @param {ffmpegMetadata} metadata
 * @returns {string[]}
 */
const buildMetadataArgs = (metadata) => {
  const args = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    args.push('-metadata', `${key}=${value}`);
  }
  return args;
};

/**
 * Extract/convert audio to .m4a without re-encoding if already AAC/ALAC,
 * or encode at 320 kbps AAC when source is Opus/Vorbis/other (with progress bar).
 * @param {string} inputMediaFile
 * @param {string} outputAudioFile
 * @returns {Promise<string>}
 */
const extractAudioFromVideo = async (inputMediaFile, outputAudioFile) => {
  const codec = await getAudioCodec(inputMediaFile);
  const needsReencode = !(codec && MP4_COMPATIBLE_AUDIO_CODECS.has(codec));
  const audioCodecArgs = needsReencode ? ['-c:a', 'aac', '-b:a', '320k'] : ['-c:a', 'copy'];

  if (!needsReencode) {
    const args = ['-y', '-i', inputMediaFile, '-vn', ...audioCodecArgs, '-movflags', '+faststart', outputAudioFile];
    return execCommand('ffmpeg', args);
  }

  const durationSec = await getMediaDuration(inputMediaFile);
  if (!durationSec) {
    const args = ['-y', '-i', inputMediaFile, '-vn', ...audioCodecArgs, '-movflags', '+faststart', outputAudioFile];
    return execCommand('ffmpeg', args);
  }

  const durationUs = durationSec * 1_000_000;
  const progressBar = createProgressBar('Converting to AAC');
  let currentSpeed = '';

  const args = ['-y', '-i', inputMediaFile, '-vn', ...audioCodecArgs, '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outputAudioFile];

  try {
    const stdout = await execCommand('ffmpeg', args, {
      onStdoutLine: (line) => {
        const sepIndex = line.indexOf('=');
        if (sepIndex === -1) {
          return;
        }
        const key = line.slice(0, sepIndex).trim();
        const value = line.slice(sepIndex + 1).trim();

        if (key === 'speed' && value && value !== 'N/A') {
          currentSpeed = value;
        } else if (key === 'out_time_us') {
          const outTimeUs = Number.parseInt(value, 10);
          if (Number.isFinite(outTimeUs) && outTimeUs >= 0) {
            const percent = Math.min(100, (outTimeUs / durationUs) * 100);
            progressBar.update(percent, currentSpeed ? `speed ${currentSpeed}` : '');
          }
        } else if (key === 'progress' && value === 'end') {
          progressBar.complete(currentSpeed ? `speed ${currentSpeed}` : '');
        }
      },
    });
    progressBar.complete(currentSpeed ? `speed ${currentSpeed}` : '');
    return stdout;
  } finally {
    progressBar.stop();
  }
};

/**
 * Write metadata tags and optional cover art into an .m4a audio file.
 * @param {string} inputAudioFile
 * @param {string | null} coverFile
 * @param {ffmpegMetadata} metadata
 * @param {string} outputAudioFile
 * @returns {Promise<string>}
 */
const writeTagsToAudioFile = async (inputAudioFile, coverFile, metadata, outputAudioFile) => {
  const args = ['-y', '-i', inputAudioFile];
  if (coverFile) {
    args.push('-i', coverFile, '-map', '0:a', '-map', '1:v', '-codec', 'copy', '-disposition:v:0', 'attached_pic');
  } else {
    args.push('-map', '0:a', '-codec', 'copy');
  }
  args.push(...buildMetadataArgs(metadata), '-movflags', '+faststart', outputAudioFile);
  return execCommand('ffmpeg', args);
};

/**
 * Write metadata tags (and optional cover art attachment) into an .mp4 video file without re-encoding.
 * @param {string} inputVideoFile
 * @param {string | null} coverFile
 * @param {ffmpegMetadata} metadata
 * @param {string} outputVideoFile
 * @returns {Promise<string>}
 */
const writeTagsToVideoFile = async (inputVideoFile, coverFile, metadata, outputVideoFile) => {
  const args = ['-y', '-i', inputVideoFile];
  if (coverFile) {
    args.push('-i', coverFile, '-map', '0:v:0', '-map', '0:a:0?', '-map', '1:v:0', '-codec', 'copy', '-disposition:v:1', 'attached_pic');
  } else {
    args.push('-map', '0', '-codec', 'copy');
  }
  args.push(...buildMetadataArgs(metadata), '-movflags', '+faststart', outputVideoFile);
  return execCommand('ffmpeg', args);
};

module.exports = {
  buildMetadataArgs,
  extractAudioFromVideo,
  getAudioCodec,
  getMediaDuration,
  validateMediaFile,
  writeTagsToAudioFile,
  writeTagsToVideoFile,
};
