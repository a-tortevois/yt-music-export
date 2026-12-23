const { APPLE_ID, APPLE_PREFIX, BYTE_ORDER_MARK, HTTP_PROTOCOL, LINE_BREAK, SPOTIFY_BARE_ID, SPOTIFY_URI_SCHEME, YOUTUBE_PREFIX, YOUTUBE_VIDEO_ID } = require('../../helpers/patterns');
const { itunesService } = require('../../services/itunesService');
const { spotifyService } = require('../../services/spotifyService');
const { ytdlService } = require('../../services/youtubeDownloadService');
const { parseUrlInput } = require('../urlInput');

/**
 * Pure parsing of a batch input list: no I/O.
 * @typedef {import('../../models/types').InputLine} InputLine
 * @typedef {import('../../models/types').ParsedInputLine} ParsedInputLine
 */

const PREFIXED_FORMS = 'spotify:track:<id>, spotify:album:<id>, spotify:playlist:<id>, youtube:<id>, apple:track:<id>, apple:album:<id>';

/**
 * Keep the non-blank, non-comment lines with their 1-based line number.
 * @param {string} text
 * @returns {InputLine[]}
 */
const parseInputList = (text) =>
  String(text)
    .replace(BYTE_ORDER_MARK, '')
    .split(LINE_BREAK)
    .map((raw, i) => ({ line: i + 1, raw: raw.trim() }))
    .filter(({ raw }) => raw && !raw.startsWith('#') && !raw.startsWith('//'));

/**
 * @param {string} reason
 * @param {string} message
 */
const rejected = (reason, message) => ({ reason, message });

/**
 * Detect the provider and resource of one line, reusing the `--url` normalizer.
 * @param {string} raw
 * @returns {{ request: ReturnType<typeof parseUrlInput> } | { reason: string, message: string }}
 */
const parseInputLine = (raw) => {
  // Prefixed IDs first: `new URL()` would accept the prefix as a scheme.
  const youtube = raw.match(YOUTUBE_PREFIX);
  if (youtube) {
    return YOUTUBE_VIDEO_ID.test(youtube[1]) ? { request: { provider: 'youtube', resourceType: 'video', resourceId: youtube[1] } } : rejected('invalid_url', 'A youtube: entry needs an 11-character video ID.');
  }
  const apple = raw.match(APPLE_PREFIX);
  if (apple) {
    if (!APPLE_ID.test(apple[2])) {
      return rejected('invalid_url', 'An apple: entry needs a numeric ID.');
    }
    const { id, country } = itunesService.parseItunesUrl(apple[2]);
    return { request: { provider: 'apple', resourceType: /** @type {'track' | 'album'} */ (apple[1].toLowerCase()), resourceId: id, storefront: country } };
  }

  // YouTube (11 chars), Apple (numeric) and Spotify (15-30 chars) bare IDs are never guessed.
  if (APPLE_ID.test(raw) || YOUTUBE_VIDEO_ID.test(raw) || SPOTIFY_BARE_ID.test(raw)) {
    return rejected('ambiguous_identifier', `Bare IDs are not accepted; use one of: ${PREFIXED_FORMS}.`);
  }

  if (!SPOTIFY_URI_SCHEME.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return rejected('invalid_url', 'Not a URL, URI or prefixed ID.');
    }
    if (!HTTP_PROTOCOL.test(url.protocol)) {
      return rejected('invalid_url', 'Not a URL, URI or prefixed ID.');
    }
    if (!spotifyService.isSpotifyUrl(raw) && !itunesService.isAppleMusicUrl(raw) && !ytdlService.isYoutubeUrl(raw)) {
      return rejected('unsupported_provider', `Unsupported site "${url.hostname}".`);
    }
  }

  try {
    return { request: parseUrlInput(raw) };
  } catch (err) {
    return rejected('unsupported_resource', err?.message || String(err));
  }
};

/**
 * Parse every line and mark repeats of the same resource (`duplicate_of_line_<n>`).
 * @param {InputLine[]} lines
 * @returns {ParsedInputLine[]}
 */
const parseInputLines = (lines) => {
  const firstLineByKey = new Map();
  return lines.map(({ line, raw }) => {
    const parsed = parseInputLine(raw);
    if (!('request' in parsed)) {
      return { line, raw, status: 'invalid', ...parsed };
    }
    const { provider, resourceType, resourceId } = parsed.request;
    const key = `${provider}:${resourceType}:${resourceId}`;
    if (firstLineByKey.has(key)) {
      return { line, raw, status: 'duplicate', request: parsed.request, reason: `duplicate_of_line_${firstLineByKey.get(key)}` };
    }
    firstLineByKey.set(key, line);
    return { line, raw, status: 'valid', request: parsed.request };
  });
};

module.exports = {
  parseInputLine,
  parseInputLines,
  parseInputList,
};
