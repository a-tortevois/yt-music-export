const { readFile } = require('node:fs/promises');
const path = require('node:path');

const { DEFAULT_CONCURRENT_JOBS, DEFAULT_OUTPUT_DIR, MAX_CONCURRENT_JOBS } = require('../config');
const { parseUrlInput } = require('../core/urlInput');
const { itunesService } = require('../services/itunesService');
const { spotifyService } = require('../services/spotifyService');
const { ytdlService } = require('../services/youtubeDownloadService');

const HELP_TEXT = `Usage: node ./src/index.js [options]

Input Selection (use --url OR one provider flag + matching identifier OR --file):
  --url <url>                Auto-detect provider (Spotify, Apple Music, YouTube) & resource type
  --spotify                  Use Spotify as input provider (requires --trackId, --albumId, or --playlistId)
  --apple                    Use Apple Music / iTunes as input provider (requires --trackId or --albumId)
  --youtube                  Use YouTube as input provider (requires --videoId)
  --file <path>              Batch: one URL or prefixed ID per line (blank, # and // lines are ignored)

Identifiers:
  --trackId <id>             Track ID (with --spotify or --apple)
  --albumId <id>             Album ID (with --spotify or --apple)
  --playlistId <id>          Playlist ID (with --spotify only)
  --videoId <id>             Video ID (with --youtube only)

Output & Metadata Modifiers:
  --video                    Download & keep .mp4 video alongside the tagged .m4a files
  --videoOnly                Download & keep only .mp4 video (skip .m4a conversion)
  --output <dir>             Output folder (default: OUTPUT_DIR env or D:\\Downloads)
  --auto                     Auto-select top-ranked candidates without interactive prompts
  --jobs <n>                 Tracks downloaded and encoded at the same time, 1 to ${MAX_CONCURRENT_JOBS} (default: ${DEFAULT_CONCURRENT_JOBS})
  --force                    With --file: export again the tracks already exported to the output folder
  --artist <name>            Override artist name
  --title <name>             Override track title
  --album <name>             Override album name
  --help                     Show this help message

Batch File:
  Accepts Spotify, Apple Music / iTunes and YouTube URLs, plus spotify:<type>:<id>, youtube:<id>,
  apple:track:<id> and apple:album:<id>. Bare IDs are rejected. Not allowed with --artist/--title/--album.
  Example: node ./src/index.js --file "examples/mixed.txt" --auto

Audio Output Strategy:
  Every track is written as raw/<name>.m4a and 320k/<name>.m4a, with the same tags and cover artwork.
  - AAC source: remuxed losslessly (-c:a copy), same file in both folders
  - ALAC source: remuxed losslessly (-c:a copy) in raw/, AAC 320k in 320k/
  - Other codecs (Opus/Vorbis/MP3...): ALAC 16-bit in raw/, AAC 320k in 320k/

Fallback:
  Running with no CLI arguments reads ./src/info.json if it exists.
`;

const ALLOWED_FLAGS = new Set(['url', 'spotify', 'youtube', 'apple', 'trackId', 'albumId', 'playlistId', 'videoId', 'file', 'video', 'videoOnly', 'output', 'auto', 'jobs', 'force', 'artist', 'title', 'album', 'help']);

const BOOLEAN_FLAGS = new Set(['spotify', 'youtube', 'apple', 'video', 'videoOnly', 'auto', 'force', 'help']);
const VALUE_FLAGS = new Set(['url', 'trackId', 'albumId', 'playlistId', 'videoId', 'file', 'output', 'jobs', 'artist', 'title', 'album']);

/**
 * Parse raw CLI arguments strictly according to the CLI specification.
 * Rejects unknown flags and positional arguments.
 * @param {string[]} argv
 * @returns {{
 *   hasCliArgs: boolean,
 *   help: boolean,
 *   url: string,
 *   spotify: boolean,
 *   youtube: boolean,
 *   apple: boolean,
 *   trackId: string,
 *   albumId: string,
 *   playlistId: string,
 *   videoId: string,
 *   file: string,
 *   video: boolean,
 *   videoOnly: boolean,
 *   output: string,
 *   auto: boolean,
 *   jobs: string,
 *   force: boolean,
 *   artist: string,
 *   title: string,
 *   album: string,
 * }}
 */
const parseCliArgs = (argv) => {
  const result = {
    hasCliArgs: argv.length > 0,
    help: false,
    url: '',
    spotify: false,
    youtube: false,
    apple: false,
    trackId: '',
    albumId: '',
    playlistId: '',
    videoId: '',
    file: '',
    video: false,
    videoOnly: false,
    output: '',
    auto: false,
    jobs: '',
    force: false,
    artist: '',
    title: '',
    album: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected parameter "${arg}". Use --help for valid options.`);
    }

    const eqIndex = arg.indexOf('=');
    const key = eqIndex === -1 ? arg.slice(2) : arg.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);

    if (!ALLOWED_FLAGS.has(key)) {
      throw new Error(`Unknown CLI parameter "--${key}". Use --help for valid options.`);
    }

    if (BOOLEAN_FLAGS.has(key)) {
      if (inlineValue !== undefined) {
        if (inlineValue !== 'true' && inlineValue !== 'false') {
          throw new Error(`Invalid boolean value for "--${key}": "${inlineValue}". Expected true or false.`);
        }
        result[key] = inlineValue === 'true';
      } else {
        result[key] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      let value = inlineValue;
      if (value === undefined) {
        const nextArg = argv[i + 1];
        if (nextArg === undefined || nextArg.startsWith('--')) {
          throw new Error(`Missing value for CLI parameter "--${key}".`);
        }
        value = nextArg;
        i += 1;
      }
      if (!String(value).trim()) {
        throw new Error(`Empty value provided for CLI parameter "--${key}".`);
      }
      result[key] = String(value).trim();
    }
  }

  return result;
};

/**
 * Validate parsed CLI / JSON parameters against the validation matrix and return a `NormalizedRequest`,
 * or a `FileRequest` for `--file` (the file itself is read later).
 * @param {Record<string, any>} input
 * @returns {any} `NormalizedRequest | FileRequest`
 */
const normalizeRequest = (input) => {
  const video = Boolean(input.video);
  const videoOnly = Boolean(input.videoOnly);
  if (video && videoOnly) {
    throw new Error('--video and --videoOnly are mutually exclusive.');
  }

  const hasUrl = Boolean(String(input.url || '').trim());
  const selectedProviders = [input.spotify ? 'spotify' : null, input.apple ? 'apple' : null, input.youtube ? 'youtube' : null].filter(Boolean);
  const identifiers = [
    input.trackId ? { key: 'trackId', resourceType: 'track', value: String(input.trackId).trim() } : null,
    input.albumId ? { key: 'albumId', resourceType: 'album', value: String(input.albumId).trim() } : null,
    input.playlistId ? { key: 'playlistId', resourceType: 'playlist', value: String(input.playlistId).trim() } : null,
    input.videoId ? { key: 'videoId', resourceType: 'video', value: String(input.videoId).trim() } : null,
  ].filter(Boolean);

  const jobs = Number(input.jobs || DEFAULT_CONCURRENT_JOBS);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_CONCURRENT_JOBS) {
    throw new Error(`--jobs must be a whole number from 1 to ${MAX_CONCURRENT_JOBS} (got "${input.jobs}").`);
  }

  const options = {
    outputDir: String(input.output || DEFAULT_OUTPUT_DIR).trim(),
    video,
    videoOnly,
    auto: Boolean(input.auto),
    jobs,
    force: Boolean(input.force),
    overrides: {
      artist: String(input.artist || '').trim(),
      title: String(input.title || '').trim(),
      album: String(input.album || '').trim(),
    },
  };

  const file = String(input.file || '').trim();
  if (file) {
    if (hasUrl || selectedProviders.length > 0 || identifiers.length > 0) {
      throw new Error('--file cannot be combined with --url, provider flags (--spotify, --apple, --youtube) or explicit ID flags (--trackId, --albumId, --playlistId, --videoId).');
    }
    if (Object.values(options.overrides).some(Boolean)) {
      throw new Error('--file cannot be combined with --artist, --title or --album: one override would apply to every track.');
    }
    return { file: path.resolve(file), options };
  }

  if (options.force) {
    throw new Error('--force only applies to --file: other inputs are always exported.');
  }

  let provider;
  let resourceType;
  let resourceId;
  let storefront;
  let searchHint;

  if (hasUrl) {
    if (selectedProviders.length > 0 || identifiers.length > 0) {
      throw new Error('--url cannot be combined with provider flags (--spotify, --apple, --youtube) or explicit ID flags (--trackId, --albumId, --playlistId, --videoId).');
    }
    const resolved = parseUrlInput(input.url);
    provider = resolved.provider;
    resourceType = resolved.resourceType;
    resourceId = resolved.resourceId;
    storefront = resolved.storefront;
    searchHint = resolved.searchHint;
  } else {
    if (selectedProviders.length !== 1) {
      throw new Error('Specify either --url, --file, or exactly one provider flag (--spotify, --apple, or --youtube).');
    }
    provider = selectedProviders[0];

    if (identifiers.length !== 1) {
      throw new Error(`Provider --${provider} requires exactly one identifier flag.`);
    }
    const idSpec = identifiers[0];

    if (provider === 'spotify') {
      if (!['trackId', 'albumId', 'playlistId'].includes(idSpec.key)) {
        throw new Error(`--spotify only allows --trackId, --albumId, or --playlistId (got --${idSpec.key}).`);
      }
      resourceId = spotifyService.parseSpotifyUrl(idSpec.value, idSpec.resourceType).id;
      resourceType = idSpec.resourceType;
    } else if (provider === 'apple') {
      if (!['trackId', 'albumId'].includes(idSpec.key)) {
        throw new Error(`--apple only allows --trackId or --albumId (got --${idSpec.key}).`);
      }
      const parsedApple = itunesService.parseItunesUrl(idSpec.value);
      resourceId = parsedApple.id;
      storefront = parsedApple.country;
      searchHint = parsedApple.searchHint;
      resourceType = idSpec.resourceType;
    } else if (provider === 'youtube') {
      if (idSpec.key !== 'videoId') {
        throw new Error(`--youtube only allows --videoId (got --${idSpec.key}).`);
      }
      resourceId = ytdlService.parseYoutubeVideoUrl(idSpec.value).videoId;
      resourceType = 'video';
    }
  }

  return {
    provider,
    resourceType,
    resourceId,
    ...(storefront ? { storefront } : {}),
    ...(searchHint ? { searchHint } : {}),
    options,
  };
};

/**
 * Validate raw JSON object (from `src/info.json`) against the same CLI rules (no unknown keys).
 * @param {Record<string, unknown>} rawJson
 * @returns {any} `NormalizedRequest | FileRequest`
 */
const normalizeInfoJson = (rawJson) => {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    throw new Error('src/info.json must contain a JSON object.');
  }

  for (const key of Object.keys(rawJson)) {
    if (!ALLOWED_FLAGS.has(key) || key === 'help') {
      throw new Error(`Unknown key "${key}" in src/info.json.`);
    }
  }

  return normalizeRequest(rawJson);
};

/**
 * Resolve either CLI args or (when invoked with no parameters) `src/info.json`.
 * @param {string[]} [argv]
 * @param {string} [infoJsonPath]
 * @returns {Promise<{ help: boolean, request?: any }>}
 */
const resolveCliRequest = async (argv = process.argv.slice(2), infoJsonPath = path.join(__dirname, '../info.json')) => {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    return { help: true };
  }

  if (parsed.hasCliArgs) {
    return { help: false, request: normalizeRequest(parsed) };
  }

  let rawContent;
  try {
    rawContent = await readFile(infoJsonPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error('No CLI parameters provided and src/info.json was not found. Use --help for usage.');
    }
    throw err;
  }

  const parsedJson = JSON.parse(rawContent);
  return { help: false, request: normalizeInfoJson(parsedJson) };
};

module.exports = {
  HELP_TEXT,
  normalizeInfoJson,
  normalizeRequest,
  parseCliArgs,
  parseUrlInput,
  resolveCliRequest,
};
