const { execCommand } = require('./processHelper');
const { createProgressBar } = require('./progressHelper');

const COMPACT_BITRATE_BPS = 320_000;
const COMPACT_BITRATE_WARN_MIN = 240_000;
const COMPACT_BITRATE_WARN_MAX = 400_000;
const DURATION_TOLERANCE_SEC = 0.1;

let cachedAacEncoderPromise = null;

class NoAudioStreamError extends Error {
  constructor(message = 'No audio stream found in media file.') {
    super(message);
    this.name = 'NoAudioStreamError';
  }
}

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
 * @typedef {object} AudioStreamProbe
 * @property {'audio'} codec_type
 * @property {string} codec_name
 * @property {number | null} sample_rate
 * @property {number | null} channels
 * @property {number | null} bit_rate
 * @property {string | null} sample_fmt
 * @property {string} [duration] Raw ffprobe stream duration, absent in some containers (e.g. webm)
 */

/**
 * @typedef {object} MediaProbeResult
 * @property {number | null} durationSec
 * @property {number | null} formatBitrate
 * @property {Array<Record<string, any>>} streams
 * @property {AudioStreamProbe | null} audioStream
 * @property {Record<string, any> | null} videoStream
 * @property {string | null} audioCodec
 * @property {string | null} videoCodec
 */

/**
 * Parse a positive integer from ffprobe string/number output.
 * @param {unknown} raw
 * @returns {number | null}
 */
const parsePositiveInt = (raw) => {
  const num = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(num) && num > 0 ? num : null;
};

/**
 * Probe a media file once via ffprobe and expose format duration/bitrate plus audio/video stream details.
 * @param {string} inputFile
 * @returns {Promise<MediaProbeResult>}
 */
const probeMediaFile = async (inputFile) => {
  const stdout = await execCommand('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration,bit_rate:stream=codec_type,codec_name,sample_rate,channels,bit_rate,sample_fmt,duration:stream_disposition=attached_pic',
    '-of',
    'json',
    inputFile,
  ]);
  const parsed = JSON.parse(stdout || '{}');
  const rawStreams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const streams = rawStreams.map((stream) => {
    if (stream?.codec_type === 'audio') {
      return {
        ...stream,
        codec_name: stream.codec_name ? String(stream.codec_name).toLowerCase() : null,
        sample_rate: parsePositiveInt(stream.sample_rate),
        channels: parsePositiveInt(stream.channels),
        bit_rate: parsePositiveInt(stream.bit_rate),
        sample_fmt: stream.sample_fmt ? String(stream.sample_fmt) : null,
      };
    }
    return {
      ...stream,
      codec_name: stream?.codec_name ? String(stream.codec_name).toLowerCase() : null,
    };
  });

  const audioStream = /** @type {AudioStreamProbe | null} */ (streams.find((s) => s?.codec_type === 'audio') || null);
  const videoStream = streams.find((s) => s?.codec_type === 'video' && s?.disposition?.attached_pic !== 1) || null;
  const rawDuration = Number.parseFloat(String(parsed.format?.duration ?? ''));
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
  const formatBitrate = parsePositiveInt(parsed.format?.bit_rate);

  return {
    durationSec,
    formatBitrate,
    streams,
    audioStream,
    videoStream,
    audioCodec: audioStream?.codec_name ?? null,
    videoCodec: videoStream?.codec_name ?? null,
  };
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
 * @returns {Promise<MediaProbeResult & { valid: boolean }>}
 */
const validateMediaFile = async (inputFile, options = {}) => {
  const { requireAudio = true, requireVideo = false } = options;
  const probe = await probeMediaFile(inputFile);
  const hasRequiredAudio = !requireAudio || Boolean(probe.audioStream);
  const hasRequiredVideo = !requireVideo || Boolean(probe.videoStream);

  return {
    ...probe,
    valid: hasRequiredAudio && hasRequiredVideo && probe.durationSec !== null,
  };
};

/**
 * Detect whether optional `libfdk_aac` encoder is compiled into ffmpeg, falling back to native `aac`.
 * @returns {Promise<'libfdk_aac' | 'aac'>}
 */
const detectAacEncoder = () => {
  if (!cachedAacEncoderPromise) {
    cachedAacEncoderPromise = execCommand('ffmpeg', ['-hide_banner', '-encoders'])
      .then((stdout) => (/\blibfdk_aac\b/i.test(stdout) ? 'libfdk_aac' : 'aac'))
      .catch(() => 'aac');
  }
  return cachedAacEncoderPromise;
};

/**
 * Pure function selecting the dynamic lossless-relative-to-source conversion strategy.
 * - `aac`: remux (`-c:a copy`), no companion file
 * - `alac`: remux (`-c:a copy`), companion AAC 320k
 * - other (`opus`, `vorbis`, `mp3`, ...): ALAC encode (`-c:a alac -sample_fmt s16p`), companion AAC 320k
 * @param {{ streams?: Array<{ codec_type?: string, codec_name?: string | null }> }} probe
 * @param {{ aacEncoder?: 'aac' | 'libfdk_aac' }} [options]
 * @returns {{
 *   sourceCodec: string,
 *   main: { mode: 'remux' | 'encode', outputCodec: string, audioArgs: string[] },
 *   compact: { outputCodec: 'aac', suffix: '.320k', audioArgs: string[] } | null,
 * }}
 */
const chooseAudioStrategy = (probe, options = {}) => {
  const stream = probe?.streams?.find((s) => s?.codec_type === 'audio');
  if (!stream?.codec_name) {
    throw new NoAudioStreamError();
  }
  const codec = String(stream.codec_name).toLowerCase();
  const aacEncoder = options.aacEncoder || 'aac';

  const main = codec === 'aac' || codec === 'alac' ? { mode: 'remux', outputCodec: codec, audioArgs: ['-c:a', 'copy'] } : { mode: 'encode', outputCodec: 'alac', audioArgs: ['-c:a', 'alac', '-sample_fmt', 's16p'] };

  const compact = main.outputCodec === 'alac' ? { outputCodec: 'aac', suffix: '.320k', audioArgs: ['-c:a', aacEncoder, '-b:a', '320k'] } : null;

  return { sourceCodec: codec, main, compact };
};

/**
 * Build ffmpeg arguments to remux or encode an audio stream into an `.m4a` container.
 * @param {{ input: string, output: string, audioArgs: string[] }} params
 * @returns {string[]}
 */
const buildM4aArgs = ({ input, output, audioArgs }) => ['-y', '-i', input, '-map', '0:a:0', '-vn', ...audioArgs, '-movflags', '+faststart', output];

/**
 * Run ffmpeg conversion/remux to produce an `.m4a` output in the workspace, with optional progress reporting.
 * @param {{
 *   input: string,
 *   output: string,
 *   audioArgs: string[],
 *   showProgress?: boolean,
 *   progressLabel?: string,
 *   durationSec?: number | null,
 * }} params
 * @returns {Promise<string>}
 */
const convertM4aFile = async ({ input, output, audioArgs, showProgress = false, progressLabel = 'Converting audio', durationSec = null }) => {
  const baseArgs = buildM4aArgs({ input, output, audioArgs });
  if (!showProgress || !Number.isFinite(durationSec) || durationSec <= 0) {
    return execCommand('ffmpeg', baseArgs);
  }

  const durationUs = durationSec * 1_000_000;
  const progressBar = createProgressBar(progressLabel);
  let currentSpeed = '';
  const argsWithProgress = [...baseArgs.slice(0, -1), '-progress', 'pipe:1', '-nostats', output];

  try {
    const stdout = await execCommand('ffmpeg', argsWithProgress, {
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
 * Validate a produced `.m4a` file against expected codec, duration tolerance (±0.1s), and optional ~320k bitrate.
 * @param {string} filePath
 * @param {{
 *   expectedCodec: string,
 *   sourceDurationSec?: number | null,
 *   checkBitrate320k?: boolean,
 *   durationToleranceSec?: number,
 * }} options
 * @returns {Promise<{ valid: boolean, error: string | null, probe: MediaProbeResult, warnings: string[] }>}
 */
const validateProducedAudio = async (filePath, options) => {
  const { expectedCodec, sourceDurationSec = null, checkBitrate320k = false, durationToleranceSec = DURATION_TOLERANCE_SEC } = options;
  const probe = await probeMediaFile(filePath);
  const warnings = [];

  if (!probe.audioStream) {
    return { valid: false, error: `Produced file has no audio stream: ${filePath}`, probe, warnings };
  }
  if (probe.audioCodec !== expectedCodec.toLowerCase()) {
    return { valid: false, error: `Expected codec "${expectedCodec}" but got "${probe.audioCodec}" in ${filePath}`, probe, warnings };
  }
  if (probe.durationSec === null) {
    return { valid: false, error: `Produced file has invalid duration: ${filePath}`, probe, warnings };
  }
  if (Number.isFinite(sourceDurationSec) && sourceDurationSec > 0) {
    const delta = Math.abs(probe.durationSec - sourceDurationSec);
    if (delta > durationToleranceSec) {
      return {
        valid: false,
        error: `Duration mismatch (${probe.durationSec.toFixed(3)}s vs source ${sourceDurationSec.toFixed(3)}s, delta ${delta.toFixed(3)}s > ${durationToleranceSec}s) in ${filePath}`,
        probe,
        warnings,
      };
    }
  }

  if (checkBitrate320k) {
    const bitrate = probe.audioStream.bit_rate ?? probe.formatBitrate;
    if (Number.isFinite(bitrate) && (bitrate < COMPACT_BITRATE_WARN_MIN || bitrate > COMPACT_BITRATE_WARN_MAX)) {
      warnings.push(`Compact AAC bitrate (${Math.round(bitrate / 1000)} kbps) differs from target ${COMPACT_BITRATE_BPS / 1000} kbps.`);
    }
  }

  return { valid: true, error: null, probe, warnings };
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

module.exports = {
  COMPACT_BITRATE_BPS,
  DURATION_TOLERANCE_SEC,
  NoAudioStreamError,
  buildM4aArgs,
  buildMetadataArgs,
  chooseAudioStrategy,
  convertM4aFile,
  detectAacEncoder,
  getMediaDuration,
  probeMediaFile,
  validateMediaFile,
  validateProducedAudio,
  writeTagsToAudioFile,
};
