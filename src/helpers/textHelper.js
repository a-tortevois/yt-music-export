const { WHITESPACE_RUN } = require('./patterns');

/**
 * Normalize whitespace/casing for conflict detection.
 * @param {string | undefined | null} val
 * @returns {string}
 */
const normalizeText = (val) =>
  String(val || '')
    .trim()
    .replace(WHITESPACE_RUN, ' ')
    .toLowerCase();

module.exports = {
  normalizeText,
};
