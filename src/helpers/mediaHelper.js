const https = require('node:https');

const { writeFile } = require('./fsHelper');

const DURATION_WARN_THRESHOLD_SEC = 2.5;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Format milliseconds as `m:ss`.
 * @param {number} ms
 * @returns {string}
 */
const msToReadableString = (ms) => {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

/**
 * Compute duration delta between local audio and provider track duration.
 * @param {number | null | undefined} audioDurationSec
 * @param {number | undefined} trackDurationMs
 * @returns {{ deltaSec: number | null, isMismatch: boolean, label: string }}
 */
const getDurationDelta = (audioDurationSec, trackDurationMs) => {
  if (!Number.isFinite(audioDurationSec) || audioDurationSec <= 0 || !Number.isFinite(trackDurationMs) || trackDurationMs <= 0) {
    return { deltaSec: null, isMismatch: false, label: '' };
  }
  const deltaSec = audioDurationSec - trackDurationMs / 1000;
  const sign = deltaSec >= 0 ? '+' : '';
  const isMismatch = Math.abs(deltaSec) > DURATION_WARN_THRESHOLD_SEC;
  return {
    deltaSec,
    isMismatch,
    label: `Δ ${sign}${deltaSec.toFixed(1)}s${isMismatch ? ' [!]' : ''}`,
  };
};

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
    if ((err?.name === 'TypeError' || err?.name === 'TimeoutError') && /^https:/i.test(coverUrl)) {
      buffer = await fetchBufferHttps(coverUrl);
    } else {
      throw err;
    }
  }

  await writeFile(coverFile, buffer);
  console.log('Cover image downloaded successfully');
  return coverFile;
};

module.exports = {
  DEFAULT_FETCH_TIMEOUT_MS,
  DURATION_WARN_THRESHOLD_SEC,
  downloadCoverFromUrl,
  fetchBufferHttps,
  getDurationDelta,
  msToReadableString,
};
