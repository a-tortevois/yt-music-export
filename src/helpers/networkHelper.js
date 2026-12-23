const { warn } = require('./logger');

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
/** Waits before each retry. Rate limits need longer ones when the server gives no `Retry-After`. */
const RETRY_DELAYS_MS = [1_000, 3_000];
const RATE_LIMIT_DELAYS_MS = [5_000, 20_000];
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Create an Error for a failed request, with its HTTP status when there is one.
 * @param {string} message
 * @param {{ status?: number, cause?: unknown }} [meta]
 * @returns {Error & { status?: number }}
 */
const createNetworkError = (message, meta = {}) => {
  const err = new Error(message);
  if (meta.status !== undefined) {
    err.status = meta.status;
  }
  if (meta.cause !== undefined) {
    err.cause = meta.cause;
  }
  return err;
};

/**
 * `fetch` with the default timeout; transport errors and timeouts are thrown as network errors.
 * HTTP statuses are left to the caller.
 * @param {string} url
 * @param {RequestInit} init
 * @param {string} failureLabel Start of the error message
 * @returns {Promise<Response>}
 */
const fetchWithTimeout = async (url, init, failureLabel) => {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw createNetworkError(`${failureLabel}: ${err?.message || String(err)}`, { cause: err });
  }
};

/**
 * Delay requested by a `Retry-After` header in seconds, or null.
 * @param {Response} response
 * @returns {number | null}
 */
const getRetryAfterMs = (response) => {
  const seconds = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
};

/**
 * `fetchWithTimeout` with 2 retries on rate limits (429), server errors (5xx) and transport errors.
 * The last response or error is left to the caller, as is a `Retry-After` too long to wait for.
 * @param {string} url
 * @param {RequestInit} init
 * @param {string} failureLabel
 * @param {number[]} [rateLimitStatuses]
 * @returns {Promise<Response>}
 */
const fetchWithRetry = async (url, init, failureLabel, rateLimitStatuses = [429]) => {
  for (let attempt = 0; ; attempt += 1) {
    const canRetry = attempt < RETRY_DELAYS_MS.length;
    let delayMs = RETRY_DELAYS_MS[attempt];
    let reason;
    try {
      const response = await fetchWithTimeout(url, init, failureLabel);
      const isRateLimit = rateLimitStatuses.includes(response.status);
      const retryAfterMs = getRetryAfterMs(response);
      if (!canRetry || !(isRateLimit || response.status >= 500) || (retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS) {
        return response;
      }
      delayMs = retryAfterMs ?? (isRateLimit ? RATE_LIMIT_DELAYS_MS[attempt] : delayMs);
      reason = `HTTP ${response.status}`;
      await response.body?.cancel();
    } catch (err) {
      if (!canRetry) {
        throw err;
      }
      reason = err.message;
    }
    warn(`[WARN] ${reason}. Retrying in ${delayMs / 1000}s...`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
};

/**
 * Check whether `input` is a URL whose hostname matches `hostnamePattern`.
 * @param {string} input
 * @param {RegExp} hostnamePattern
 * @returns {boolean}
 */
const urlHasHostname = (input, hostnamePattern) => {
  try {
    return hostnamePattern.test(new URL(String(input || '').trim()).hostname);
  } catch {
    return false;
  }
};

module.exports = {
  DEFAULT_FETCH_TIMEOUT_MS,
  createNetworkError,
  fetchWithRetry,
  fetchWithTimeout,
  urlHasHostname,
};
