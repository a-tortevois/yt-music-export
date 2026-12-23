const { readFile } = require('node:fs/promises');
const path = require('node:path');

const { itunesService } = require('../services/itunesService');
const { spotifyService } = require('../services/spotifyService');
const { ytdlService } = require('../services/youtubeDownloadService');

const defaultOutputFolder = process.env.OUTPUT_DIR || 'D:\\Downloads';

const HELP_TEXT = `Usage: node ./src/index.js [options]

Input Selection (use --url OR one provider flag + matching identifier):
  --url <url>                Auto-detect provider (Spotify, Apple Music, YouTube) & resource type
  --spotify                  Use Spotify as input provider (requires --trackId, --albumId, or --playlistId)
  --apple                    Use Apple Music / iTunes as input provider (requires --trackId or --albumId)
  --youtube                  Use YouTube as input provider (requires --videoId)

Identifiers:
  --trackId <id>             Track ID (with --spotify or --apple)
  --albumId <id>             Album ID (with --spotify or --apple)
  --playlistId <id>          Playlist ID (with --spotify only)
  --videoId <id>             Video ID (with --youtube only)

Output & Metadata Modifiers:
  --video                    Download & keep .mp4 video alongside tagged .m4a (and .320k.m4a when lossless)
  --videoOnly                Download & keep only .mp4 video (skip .m4a conversion)
  --output <dir>             Output folder (default: OUTPUT_DIR env or D:\\Downloads)
  --auto                     Auto-select top-ranked candidates without interactive prompts
  --artist <name>            Override artist name
  --title <name>             Override track title
  --album <name>             Override album name
  --help                     Show this help message

Audio Output Strategy:
  - AAC source: remuxed losslessly (-c:a copy) to <name>.m4a (no companion file)
  - ALAC source: remuxed losslessly (-c:a copy) to <name>.m4a + AAC 320k companion <name>.320k.m4a
  - Other codecs (Opus/Vorbis/MP3...): encoded to ALAC 16-bit <name>.m4a + AAC 320k companion <name>.320k.m4a
  Both files share the same base name, tags, and cover artwork.

Fallback:
  Running with no CLI arguments reads ./src/info.json if it exists.
`;

const ALLOWED_FLAGS = new Set(['url', 'spotify', 'youtube', 'apple', 'trackId', 'albumId', 'playlistId', 'videoId', 'video', 'videoOnly', 'output', 'auto', 'artist', 'title', 'album', 'help']);

const BOOLEAN_FLAGS = new Set(['spotify', 'youtube', 'apple', 'video', 'videoOnly', 'auto', 'help']);
const VALUE_FLAGS = new Set(['url', 'trackId', 'albumId', 'playlistId', 'videoId', 'output', 'artist', 'title', 'album']);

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
 *   video: boolean,
 *   videoOnly: boolean,
 *   output: string,
 *   auto: boolean,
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
    video: false,
    videoOnly: false,
    output: '',
    auto: false,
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
 * Detect provider, resourceType, resourceId, and optional storefront from a `--url` value.
 * @param {string} rawUrl
 * @returns {{ provider: 'spotify' | 'apple' | 'youtube', resourceType: 'track' | 'album' | 'playlist' | 'video', resourceId: string, storefront?: string, searchHint?: string }}
 */
const parseUrlInput = (rawUrl) => {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Empty --url value.');
  }

  if (spotifyService.isSpotifyPlaylistInput(trimmed)) {
    const { playlistId } = spotifyService.parseSpotifyPlaylistUrl(trimmed);
    return { provider: 'spotify', resourceType: 'playlist', resourceId: playlistId };
  }
  if (spotifyService.isSpotifyAlbumInput(trimmed)) {
    const { albumId } = spotifyService.parseSpotifyAlbumUrl(trimmed);
    return { provider: 'spotify', resourceType: 'album', resourceId: albumId };
  }
  if (spotifyService.isSpotifyTrackInput(trimmed) && /^spotify:track:|open\.spotify\.com/i.test(trimmed)) {
    const { trackId } = spotifyService.parseSpotifyTrackUrl(trimmed);
    return { provider: 'spotify', resourceType: 'track', resourceId: trackId };
  }
  if (itunesService.isAppleMusicUrl(trimmed)) {
    const parsed = itunesService.parseItunesUrl(trimmed);
    if (parsed.resourceType === 'unknown') {
      throw new Error(`Could not determine whether Apple Music URL is a track or album: "${trimmed}"`);
    }
    return {
      provider: 'apple',
      resourceType: parsed.resourceType,
      resourceId: parsed.id,
      storefront: parsed.country,
      ...(parsed.searchHint ? { searchHint: parsed.searchHint } : {}),
    };
  }
  if (ytdlService.isYoutubeUrl(trimmed)) {
    const { videoId } = ytdlService.parseYoutubeVideoUrl(trimmed);
    return { provider: 'youtube', resourceType: 'video', resourceId: videoId };
  }

  throw new Error(`Unsupported or unrecognized --url: "${trimmed}"`);
};

/**
 * Validate parsed CLI / JSON parameters against the validation matrix and return a `NormalizedRequest`.
 * @param {Record<string, any>} input
 * @returns {import('../models/types').NormalizedRequest}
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
      throw new Error('Specify either --url or exactly one provider flag (--spotify, --apple, or --youtube).');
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
      if (idSpec.key === 'trackId') {
        resourceId = spotifyService.parseSpotifyTrackUrl(idSpec.value).trackId;
      } else if (idSpec.key === 'albumId') {
        resourceId = spotifyService.parseSpotifyAlbumUrl(idSpec.value).albumId;
      } else {
        resourceId = spotifyService.parseSpotifyPlaylistUrl(idSpec.value).playlistId;
      }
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
    options: {
      outputDir: String(input.output || defaultOutputFolder).trim(),
      video,
      videoOnly,
      auto: Boolean(input.auto),
      overrides: {
        artist: String(input.artist || '').trim(),
        title: String(input.title || '').trim(),
        album: String(input.album || '').trim(),
      },
    },
  };
};

/**
 * Validate raw JSON object (from `src/info.json`) against the same CLI rules (no unknown keys).
 * @param {Record<string, unknown>} rawJson
 * @returns {import('../models/types').NormalizedRequest}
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
 * @returns {Promise<{ help: boolean, request?: import('../models/types').NormalizedRequest }>}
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
  ALLOWED_FLAGS,
  HELP_TEXT,
  normalizeInfoJson,
  normalizeRequest,
  parseCliArgs,
  parseUrlInput,
  resolveCliRequest,
};
