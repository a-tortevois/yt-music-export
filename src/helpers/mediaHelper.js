const https = require('node:https');

const { writeFile } = require('./fsHelper');
const { log } = require('./logger');
const { estimateMatch } = require('./matchHelper');
const { DEFAULT_FETCH_TIMEOUT_MS } = require('./networkHelper');
const { HTTPS_URL } = require('./patterns');

/** Candidates further than this are marked `[!]` and listed after the others. */
const DURATION_WARN_THRESHOLD_SEC = 2.5;
/** The user is asked about a video further than this from the selected entry. */
const DURATION_ASK_THRESHOLD_SEC = 1;
/** Maximum candidates returned by a text search and displayed to the user. */
const SEARCH_LIMIT = 25;

/**
 * Format milliseconds as `m:ss`, or `?:??` when unknown.
 * @param {number | null | undefined} ms
 * @returns {string}
 */
const msToReadableString = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) {
    return '?:??';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

/**
 * Format seconds as `m:ss`, or `?:??` when unknown.
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
const secToReadableString = (seconds) => {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '?:??';
  }
  return msToReadableString(Math.round(seconds) * 1000);
};

/**
 * Compute duration delta between a candidate/actual duration (in seconds) and a reference duration (in ms).
 * Preserves existing `{ deltaSec, isMismatch, label }` fields and adds `referenceLabel` & `displayText`.
 * When either duration is unavailable, `displayText` is `"difference unavailable"` (never 0).
 * @param {number | null | undefined} actualOrCandidateSec
 * @param {number | null | undefined} referenceDurationMs
 * @param {string} [referenceLabel]
 * @returns {{ deltaSec: number | null, isMismatch: boolean, label: string, referenceLabel: string, displayText: string }}
 */
const getDurationDelta = (actualOrCandidateSec, referenceDurationMs, referenceLabel = '') => {
  if (!Number.isFinite(actualOrCandidateSec) || actualOrCandidateSec <= 0 || !Number.isFinite(referenceDurationMs) || referenceDurationMs <= 0) {
    return {
      deltaSec: null,
      isMismatch: false,
      label: '',
      referenceLabel,
      displayText: referenceLabel ? `difference unavailable vs. ${referenceLabel}` : 'difference unavailable',
    };
  }
  const deltaSec = actualOrCandidateSec - referenceDurationMs / 1000;
  const sign = deltaSec >= 0 ? '+' : '';
  const isMismatch = Math.abs(deltaSec) > DURATION_WARN_THRESHOLD_SEC;
  const label = `Δ ${sign}${deltaSec.toFixed(1)}s${isMismatch ? ' [!]' : ''}`;
  const refSuffix = referenceLabel ? ` vs. ${referenceLabel}` : '';
  const displayText = `${sign}${deltaSec.toFixed(1)}s${refSuffix}${isMismatch ? ' [!]' : ''}`;
  return {
    deltaSec,
    isMismatch,
    label,
    referenceLabel,
    displayText,
  };
};

/**
 * Rank metadata candidates: clearly wrong entries last, then matching durations before unknown ones and
 * mismatches, then `tieBreak`, then closest title and artist. Relevance order is preserved otherwise.
 * @param {Array<{ title?: string, artist?: string, durationMs?: number }>} results
 * @param {number | null | undefined} referenceDurationMs
 * @param {string} referenceLabel
 * @param {{ reference?: import('./matchHelper').MatchReference | null, tieBreak?: (a: any, b: any) => number }} [options]
 * @returns {Array<{ result: any, originalIndex: number, delta: ReturnType<typeof getDurationDelta>, bucket: number, match: import('./matchHelper').MatchEstimate }>}
 */
const rankByDuration = (results, referenceDurationMs, referenceLabel, { reference = null, tieBreak = () => 0 } = {}) =>
  [...(results || [])]
    .map((result, originalIndex) => {
      const delta = getDurationDelta(result.durationMs / 1000, referenceDurationMs, referenceLabel);
      const bucket = delta.deltaSec === null ? 1 : delta.isMismatch ? 2 : 0;
      const match = estimateMatch(result, { ...reference, durationMs: referenceDurationMs ?? undefined });
      return { result, originalIndex, delta, bucket, match };
    })
    .sort((a, b) => {
      const textStep = ({ match }) => Math.round((match.textScore ?? 0) * 10);
      return Number(a.match.clearlyWrong) - Number(b.match.clearlyWrong) || a.bucket - b.bucket || tieBreak(a.result, b.result) || textStep(b) - textStep(a) || a.originalIndex - b.originalIndex;
    })
    .slice(0, SEARCH_LIMIT);

/**
 * Fetch binary buffer over HTTPS, resolving relative redirects and falling back to IPv4
 * if default dual-stack fails (e.g. broken IPv6 route to CDN).
 * @param {string} targetUrl
 * @param {number} [redirectsRemaining]
 * @returns {Promise<Buffer>}
 */
const fetchBufferHttps = (targetUrl, redirectsRemaining = 3) => {
  const requestWithFamily = (family) =>
    new Promise((resolve, reject) => {
      const req = https.get(targetUrl, { ...(family ? { family } : {}), timeout: DEFAULT_FETCH_TIMEOUT_MS }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsRemaining > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          resolve(fetchBufferHttps(nextUrl, redirectsRemaining - 1));
          return;
        }
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`Failed to download cover image (${res.statusCode} ${res.statusMessage || ''})`));
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('timeout', () => {
        req.destroy(new Error(`Cover image request timed out after ${DEFAULT_FETCH_TIMEOUT_MS}ms`));
      });
      req.on('error', reject);
    });

  return requestWithFamily(undefined).catch((err) => {
    if (err?.code === 'ECONNRESET' || err?.code === 'ETIMEDOUT' || err?.code === 'ENETUNREACH' || err?.code === 'EHOSTUNREACH') {
      return requestWithFamily(4);
    }
    throw err;
  });
};

/**
 * Download cover artwork from URL to disk with IPv4 HTTPS fallback.
 * @param {string} coverFile
 * @param {string | null} coverUrl
 * @returns {Promise<string | null>}
 */
const downloadCoverFromUrl = async (coverFile, coverUrl) => {
  if (!coverUrl) {
    return null;
  }

  let buffer;
  try {
    const response = await fetch(coverUrl, { signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Failed to download cover image (${response.status} ${response.statusText})`);
    }
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if ((err?.name === 'TypeError' || err?.name === 'TimeoutError') && HTTPS_URL.test(coverUrl)) {
      buffer = await fetchBufferHttps(coverUrl);
    } else {
      throw err;
    }
  }

  await writeFile(coverFile, buffer);
  log('Cover image downloaded successfully');
  return coverFile;
};

module.exports = {
  DURATION_ASK_THRESHOLD_SEC,
  SEARCH_LIMIT,
  downloadCoverFromUrl,
  getDurationDelta,
  msToReadableString,
  rankByDuration,
  secToReadableString,
};
