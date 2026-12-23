const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Create an Error marked as network/rate-limit so callers never confuse it with "no match found".
 * @param {string} message
 * @param {{ status?: number, isRateLimit?: boolean, cause?: unknown }} [meta]
 * @returns {Error & { isNetworkError: boolean, isRateLimit: boolean, status?: number }}
 */
const createNetworkError = (message, meta = {}) => {
  const err = new Error(message);
  err.isNetworkError = true;
  err.isRateLimit = Boolean(meta.isRateLimit);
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
  fetchWithTimeout,
  urlHasHostname,
};
