/**
 * Constants of the app, grouped by category. Regexes are in `models/patterns.js`.
 */

const path = require('node:path');

// --- Files and folders ---

/** Used when no output folder is given. */
const DEFAULT_OUTPUT_DIR = process.env.OUTPUT_DIR || 'D:\\Downloads';
/** Output subfolders: best quality, and compact AAC version. */
const RAW_SUBDIR = 'raw';
const COMPACT_SUBDIR = '320k';
/** Written to the output folder, to recognize the tracks already exported. */
const EXPORT_HISTORY_FILENAME = '.yt-music-export.json';
/** Default root of the temporary workspaces. */
const CACHE_ROOT_DIR = path.join(__dirname, '../.cache');
const WORKSPACE_DIR_PREFIX = 'track-';

// --- Concurrency ---

/** Tracks downloaded and encoded at the same time (`--jobs`). */
const DEFAULT_CONCURRENT_JOBS = 3;
const MAX_CONCURRENT_JOBS = 8;
/**
 * Number of upcoming tracks prepared while the user answers a menu. Independent of `--jobs`, which limits
 * downloads and encodings: these are light searches, paced by the answers and by the iTunes rate limit.
 */
const PREFETCH_TRACK_COUNT = 3;

// --- Network ---

const REQUEST_TIMEOUT_MS = 15_000;
/** Waits before each retry. Rate limits need longer ones when the server gives no `Retry-After`. */
const RETRY_DELAYS_MS = [1_000, 3_000];
const RATE_LIMIT_RETRY_DELAYS_MS = [5_000, 20_000];
/** A longer `Retry-After` is not waited for: the request fails. */
const MAX_RETRY_AFTER_MS = 30_000;

// --- Services ---

/** Used when neither `ITUNES_COUNTRY` nor `SPOTIFY_MARKET` is set. */
const DEFAULT_COUNTRY_CODE = 'FR';
const ITUNES_API_BASE_URL = 'https://itunes.apple.com';
/** iTunes answers 403 as well as 429 when it is called too often. */
const ITUNES_RATE_LIMIT_STATUSES = [403, 429];
const SPOTIFY_API_BASE_URL = 'https://api.spotify.com/v1';
const YOUTUBE_BASE_URL = 'https://www.youtube.com';
const YTDLP_JS_RUNTIME_ARGS = ['--js-runtimes', 'deno', '--js-runtimes', `node:${process.execPath}`];

// --- Search ---

/** Maximum candidates returned by a text search and displayed to the user. */
const MAX_SEARCH_RESULTS = 25;
/** Documented Spotify search maximum since February 2026; some apps still accept more. */
const SPOTIFY_FALLBACK_SEARCH_LIMIT = 10;

// --- Match estimate ---
// Starting values: tune them here if good matches are rejected or bad ones accepted.

const MATCH_WEIGHTS = { title: 50, artist: 30, duration: 20 };
/** Part of the title similarity that also compares suffixes ("- I. Allegro", "(Part 2)"). */
const MATCH_TITLE_SUFFIX_WEIGHT = 0.1;
/** Applied to the title similarity when a version word (live, remix...) is on one side only. */
const MATCH_VERSION_MISMATCH_FACTOR = 0.6;
/** The duration scores 100% up to the first gap, then decreases to 0% at the second one. */
const MATCH_FULL_SCORE_MAX_GAP_SEC = 2.5;
const MATCH_ZERO_SCORE_MIN_GAP_SEC = 15;
/** Below any of these, an entry is clearly wrong. */
const MIN_MATCH_TITLE_SIMILARITY = 0.4;
const MIN_MATCH_ARTIST_SIMILARITY = 0.3;
const MIN_MATCH_SCORE = 50;
/** Below this share of the wanted title and artist, a video is listed after the others. */
const MIN_YOUTUBE_TEXT_SCORE = 0.5;

// --- Duration comparison ---

/** Video durations this close are considered equal: the search relevance decides. */
const YOUTUBE_DURATION_RANKING_STEP_SEC = 0.5;
/** The user is asked about a video further than this from the selected entry. */
const DURATION_ASK_THRESHOLD_SEC = 1;
/** Candidates further than this are marked `[!]` and listed after the others. */
const DURATION_WARN_THRESHOLD_SEC = 2.5;

// --- Audio output ---

/** Target of the compact AAC version, and the range outside which a warning is shown. */
const COMPACT_BITRATE_BPS = 320_000;
const COMPACT_BITRATE_WARN_MIN_BPS = 240_000;
const COMPACT_BITRATE_WARN_MAX_BPS = 400_000;
/** Accepted difference between a produced file and its source. */
const ENCODED_DURATION_TOLERANCE_SEC = 0.1;

// --- Terminal prompts ---

/** Columns used by the `prompts` cursor before each choice. */
const PROMPT_CHOICE_INDENT_COLUMNS = 5;
const PROMPT_CHOICE_MIN_TEXT_COLUMNS = 10;

// --- Report reasons ---

const REASON_ALREADY_EXPORTED = 'already_exported';
const REASON_CANCELLED = 'Cancelled by user';

module.exports = {
  // --- Files and folders ---
  DEFAULT_OUTPUT_DIR,
  RAW_SUBDIR,
  COMPACT_SUBDIR,
  EXPORT_HISTORY_FILENAME,
  CACHE_ROOT_DIR,
  WORKSPACE_DIR_PREFIX,

  // --- Concurrency ---
  DEFAULT_CONCURRENT_JOBS,
  MAX_CONCURRENT_JOBS,
  PREFETCH_TRACK_COUNT,

  // --- Network ---
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  RATE_LIMIT_RETRY_DELAYS_MS,
  MAX_RETRY_AFTER_MS,

  // --- Services ---
  DEFAULT_COUNTRY_CODE,
  ITUNES_API_BASE_URL,
  ITUNES_RATE_LIMIT_STATUSES,
  SPOTIFY_API_BASE_URL,
  YOUTUBE_BASE_URL,
  YTDLP_JS_RUNTIME_ARGS,

  // --- Search ---
  MAX_SEARCH_RESULTS,
  SPOTIFY_FALLBACK_SEARCH_LIMIT,

  // --- Match estimate ---
  MATCH_WEIGHTS,
  MATCH_TITLE_SUFFIX_WEIGHT,
  MATCH_VERSION_MISMATCH_FACTOR,
  MATCH_FULL_SCORE_MAX_GAP_SEC,
  MATCH_ZERO_SCORE_MIN_GAP_SEC,
  MIN_MATCH_TITLE_SIMILARITY,
  MIN_MATCH_ARTIST_SIMILARITY,
  MIN_MATCH_SCORE,
  MIN_YOUTUBE_TEXT_SCORE,

  // --- Duration comparison ---
  YOUTUBE_DURATION_RANKING_STEP_SEC,
  DURATION_ASK_THRESHOLD_SEC,
  DURATION_WARN_THRESHOLD_SEC,

  // --- Audio output ---
  COMPACT_BITRATE_BPS,
  COMPACT_BITRATE_WARN_MIN_BPS,
  COMPACT_BITRATE_WARN_MAX_BPS,
  ENCODED_DURATION_TOLERANCE_SEC,

  // --- Terminal prompts ---
  PROMPT_CHOICE_INDENT_COLUMNS,
  PROMPT_CHOICE_MIN_TEXT_COLUMNS,

  // --- Report reasons ---
  REASON_ALREADY_EXPORTED,
  REASON_CANCELLED,
};
