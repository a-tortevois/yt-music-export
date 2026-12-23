/**
 * Regexes used by the app. None uses the `g` flag with `.test()`, so they are safe to reuse.
 */

const LINE_BREAK = /\r?\n/;
const ANY_LINE_BREAK = /\r\n|\n|\r/;
/** Global: for `.replace()` only. */
const WHITESPACE_RUN = /\s+/g;

const BYTE_ORDER_MARK = /^\uFEFF/;

/** Filename sanitizing. `INVALID_FILENAME_CHARS` is global: for `.replace()` only. */
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;

const HTTP_PROTOCOL = /^https?:$/;
const HTTPS_URL = /^https:/i;

const SPOTIFY_HOSTNAME = /(^|\.)open\.spotify\.com$/i;
const APPLE_HOSTNAME = /(^|\.)(music|itunes)\.apple\.com$/i;
const YOUTUBE_HOSTNAME = /(^|\.)(youtube\.com|youtu\.be)$/i;
const YOUTU_BE_HOSTNAME = /youtu\.be$/i;

/** Batch input line prefixes. */
const YOUTUBE_PREFIX = /^youtube:(.*)$/i;
const APPLE_PREFIX = /^apple:(track|album):(.*)$/i;

const SPOTIFY_URI_SCHEME = /^spotify:/i;
const SPOTIFY_ID = /^[a-zA-Z0-9]+$/;
/** A bare ID given explicitly (`--trackId`, `--albumId`, `--playlistId`). */
const SPOTIFY_BARE_ID = /^[a-zA-Z0-9]{15,30}$/;

/** `spotify:<type>:<id>`, capturing the ID. */
const spotifyUriPattern = (type) => new RegExp(`^spotify:${type}:([a-zA-Z0-9]+)$`, 'i');
/** `/<type>/<id>` inside a Spotify URL path. */
const spotifyPathPattern = (type) => new RegExp(`/${type}/[a-zA-Z0-9]+`, 'i');

/** Spotify embed page payload, capturing the JSON. */
const EMBED_NEXT_DATA = /<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/i;

const YOUTUBE_VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;
/** More lenient form accepted for an ID extracted from a YouTube URL. */
const YOUTUBE_URL_VIDEO_ID = /^[a-zA-Z0-9_-]{6,20}$/;

/** Apple Music / iTunes ID, with or without the `id` prefix, capturing the digits. */
const APPLE_ID = /^(?:id)?(\d+)$/i;

const NUMERIC_ID = /^\d+$/;
const STOREFRONT_CODE = /^[a-z]{2}$/i;
/** Global: for `.replace()` only. */
const SLUG_SEPARATOR = /-+/g;
const ARTWORK_SIZE_SUFFIX = /\/\d+x\d+bb\.(jpg|jpeg|png)$/i;
const RELEASE_TYPE_SUFFIX = /\s+-\s+(single|ep)$/i;

/** YouTube channel and title cleanup. `BRACKETED_TITLE_NOISE` is global: for `.replace()` only. */
const TOPIC_CHANNEL = /\s-\sTopic$/i;
const TOPIC_SUFFIX = /\s*-\s*Topic$/i;
const VEVO_SUFFIX = /\s+VEVO$/i;
const BRACKETED_TITLE_NOISE = /\s*[[(](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visualizer)|clip\s*officiel|lyric(?:s)?|audio|hd|4k|hq|mv)[\])]/gi;
const TRAILING_TITLE_NOISE = /\s+(?:official\s*(?:music\s*)?(?:video|audio)|clip\s*officiel)$/i;
const ARTIST_DASH_TITLE = /^(.+?)\s+[-–—]\s+(.+)$/;

/** External tool and log output. */
const YTDLP_WARNING_LINE = /^warning:/i;
const LIBFDK_AAC_ENCODER = /\blibfdk_aac\b/i;
const WARN_PREFIX = /^\[WARN\]\s*/;

module.exports = {
  ANY_LINE_BREAK,
  APPLE_HOSTNAME,
  APPLE_ID,
  APPLE_PREFIX,
  ARTIST_DASH_TITLE,
  ARTWORK_SIZE_SUFFIX,
  BRACKETED_TITLE_NOISE,
  BYTE_ORDER_MARK,
  EMBED_NEXT_DATA,
  HTTPS_URL,
  HTTP_PROTOCOL,
  INVALID_FILENAME_CHARS,
  LIBFDK_AAC_ENCODER,
  LINE_BREAK,
  NUMERIC_ID,
  RELEASE_TYPE_SUFFIX,
  SLUG_SEPARATOR,
  SPOTIFY_BARE_ID,
  SPOTIFY_HOSTNAME,
  SPOTIFY_ID,
  SPOTIFY_URI_SCHEME,
  STOREFRONT_CODE,
  TOPIC_CHANNEL,
  TOPIC_SUFFIX,
  TRAILING_DOTS_AND_SPACES,
  TRAILING_TITLE_NOISE,
  VEVO_SUFFIX,
  WARN_PREFIX,
  WHITESPACE_RUN,
  WINDOWS_RESERVED_NAMES,
  YOUTUBE_HOSTNAME,
  YOUTUBE_PREFIX,
  YOUTUBE_URL_VIDEO_ID,
  YOUTUBE_VIDEO_ID,
  YOUTU_BE_HOSTNAME,
  YTDLP_WARNING_LINE,
  spotifyPathPattern,
  spotifyUriPattern,
};
