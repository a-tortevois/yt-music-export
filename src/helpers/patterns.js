/**
 * Regexes used by the app, plus the `VERSION_WORDS` set, grouped by category and sorted by name.
 * None uses the `g` flag with `.test()`, so they are safe to reuse.
 */

// --- Text and lines ---

const ANY_LINE_BREAK = /\r\n|\n|\r/;
const BYTE_ORDER_MARK = /^\uFEFF/;
const LINE_BREAK = /\r?\n/;
/** Global: for `.replace()` only. */
const WHITESPACE_RUN = /\s+/g;

// --- File names (Windows) ---

/** Global: for `.replace()` only. */
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

// --- URLs ---

const HTTPS_URL = /^https:/i;
const HTTP_PROTOCOL = /^https?:$/;

// --- Apple Music / iTunes ---

const APPLE_HOSTNAME = /(^|\.)(music|itunes)\.apple\.com$/i;
/** Apple Music / iTunes ID, with or without the `id` prefix, capturing the digits. */
const APPLE_ID = /^(?:id)?(\d+)$/i;
/** Batch input line `apple:<type>:<id>`, capturing both. */
const APPLE_PREFIX = /^apple:(track|album):(.*)$/i;
const ARTWORK_SIZE_SUFFIX = /\/\d+x\d+bb\.(jpg|jpeg|png)$/i;
const NUMERIC_ID = /^\d+$/;
const RELEASE_TYPE_SUFFIX = /\s+-\s+(single|ep)$/i;
/** Global: for `.replace()` only. */
const SLUG_SEPARATOR = /-+/g;
const STOREFRONT_CODE = /^[a-z]{2}$/i;

// --- Spotify ---

/** Spotify embed page payload, capturing the JSON. */
const EMBED_NEXT_DATA = /<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/i;
/** A bare ID given explicitly (`--trackId`, `--albumId`, `--playlistId`). */
const SPOTIFY_BARE_ID = /^[a-zA-Z0-9]{15,30}$/;
const SPOTIFY_HOSTNAME = /(^|\.)open\.spotify\.com$/i;
const SPOTIFY_ID = /^[a-zA-Z0-9]+$/;
const SPOTIFY_URI_SCHEME = /^spotify:/i;
/** `/<type>/<id>` inside a Spotify URL path. */
const spotifyPathPattern = (type) => new RegExp(`/${type}/[a-zA-Z0-9]+`, 'i');
/** `spotify:<type>:<id>`, capturing the ID. */
const spotifyUriPattern = (type) => new RegExp(`^spotify:${type}:([a-zA-Z0-9]+)$`, 'i');

// --- YouTube: URLs and IDs ---

const YOUTUBE_HOSTNAME = /(^|\.)(youtube\.com|youtu\.be)$/i;
/** Batch input line `youtube:<id>`, capturing the ID. */
const YOUTUBE_PREFIX = /^youtube:(.*)$/i;
/** More lenient form accepted for an ID extracted from a YouTube URL. */
const YOUTUBE_URL_VIDEO_ID = /^[a-zA-Z0-9_-]{6,20}$/;
const YOUTUBE_VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;
const YOUTU_BE_HOSTNAME = /youtu\.be$/i;

// --- YouTube: channel and title cleanup ---

const ARTIST_DASH_TITLE = /^(.+?)\s+[-–—]\s+(.+)$/;
/** Global: for `.replace()` only. */
const BRACKETED_TITLE_NOISE = /\s*[[(](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visualizer)|clip\s*officiel|lyric(?:s)?|audio|hd|4k|hq|mv)[\])]/gi;
const TOPIC_CHANNEL = /\s-\sTopic$/i;
const TOPIC_SUFFIX = /\s*-\s*Topic$/i;
const TRAILING_TITLE_NOISE = /\s+(?:official\s*(?:music\s*)?(?:video|audio)|clip\s*officiel)$/i;
const VEVO_SUFFIX = /\s+VEVO$/i;

// --- Match estimate ---

/** Global: for `.replace()` only. */
const APOSTROPHES = /['’‘`´]/g;
/** Global: for `.split()` only. */
const ARTIST_SEPARATOR = /\s*[,;&/]\s*|\s+(?:and|x|vs\.?|feat\.?|ft\.?|featuring)\s+/gi;
/** Global: for `.replace()` only. */
const COMBINING_MARKS = /\p{M}+/gu;
/** Global: for `.replace()` only. */
const FEATURED_ARTIST = /[([]\s*(?:feat|ft|featuring)\b[^)\]]*[)\]]|\s(?:feat|ft|featuring)\b.*?(?=\s[-–—]\s|[([]|$)/gi;
const LATIN_LETTER = /\p{Script=Latin}/u;
const NEUTRAL_VERSION = /remaster/i;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
/** Global: for `.replace()` only. */
const NON_WORD_CHARS = /[^\p{L}\p{N}]+/gu;
/** Bracketed parts, and everything after a spaced dash. Global: for `.match()` and `.replace()` only. */
const TITLE_SUFFIX = /\([^)]*\)|\[[^\]]*\]|\s[-–—]\s.*$/g;
const VERSION_WORDS = new Set(['live', 'remix', 'karaoke', 'instrumental', 'acoustic', 'extended', 'demo', 'cover', 'unplugged', 'nightcore', 'slowed', 'sped']);

// --- Tool and log output ---

const LIBFDK_AAC_ENCODER = /\blibfdk_aac\b/i;
const WARN_PREFIX = /^\[WARN\]\s*/;
const YTDLP_WARNING_LINE = /^warning:/i;

module.exports = {
  // Text and lines
  ANY_LINE_BREAK,
  BYTE_ORDER_MARK,
  LINE_BREAK,
  WHITESPACE_RUN,

  // File names (Windows)
  INVALID_FILENAME_CHARS,
  TRAILING_DOTS_AND_SPACES,
  WINDOWS_RESERVED_NAMES,

  // URLs
  HTTPS_URL,
  HTTP_PROTOCOL,

  // Apple Music / iTunes
  APPLE_HOSTNAME,
  APPLE_ID,
  APPLE_PREFIX,
  ARTWORK_SIZE_SUFFIX,
  NUMERIC_ID,
  RELEASE_TYPE_SUFFIX,
  SLUG_SEPARATOR,
  STOREFRONT_CODE,

  // Spotify
  EMBED_NEXT_DATA,
  SPOTIFY_BARE_ID,
  SPOTIFY_HOSTNAME,
  SPOTIFY_ID,
  SPOTIFY_URI_SCHEME,
  spotifyPathPattern,
  spotifyUriPattern,

  // YouTube: URLs and IDs
  YOUTUBE_HOSTNAME,
  YOUTUBE_PREFIX,
  YOUTUBE_URL_VIDEO_ID,
  YOUTUBE_VIDEO_ID,
  YOUTU_BE_HOSTNAME,

  // YouTube: channel and title cleanup
  ARTIST_DASH_TITLE,
  BRACKETED_TITLE_NOISE,
  TOPIC_CHANNEL,
  TOPIC_SUFFIX,
  TRAILING_TITLE_NOISE,
  VEVO_SUFFIX,

  // Match estimate
  APOSTROPHES,
  ARTIST_SEPARATOR,
  COMBINING_MARKS,
  FEATURED_ARTIST,
  LATIN_LETTER,
  NEUTRAL_VERSION,
  NON_LATIN_LETTER,
  NON_WORD_CHARS,
  TITLE_SUFFIX,
  VERSION_WORDS,

  // Tool and log output
  LIBFDK_AAC_ENCODER,
  WARN_PREFIX,
  YTDLP_WARNING_LINE,
};
