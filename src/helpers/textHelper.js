const { WHITESPACE_RUN } = require('../models/patterns');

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

/**
 * @param {unknown} raw
 * @returns {number | undefined} The number when finite and above 0
 */
const toPositiveNumber = (raw) => {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

module.exports = {
  normalizeText,
  toPositiveNumber,
};
