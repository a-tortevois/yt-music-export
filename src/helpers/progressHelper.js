const { isInBackground } = require('./logger');

/**
 * @typedef {object} ProgressBarOptions
 * @property {number} [width]
 */

/**
 * @param {number} percent
 * @returns {number} `percent` within 0-100, or 0 when not a number.
 */
const clampPercent = (percent) => Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));

/**
 * Create a lightweight, dependency-free terminal progress bar. Background work shows none.
 * @param {string} initialLabel
 * @param {ProgressBarOptions} [options]
 */
const createProgressBar = (initialLabel, options = {}) => {
  const width = options.width ?? 28;
  const isTTY = Boolean(process.stdout.isTTY);
  const isSilent = isInBackground();

  let label = initialLabel;
  let lastPercent = -1;
  let lastNonTtyStep = -10;
  let hasRendered = false;
  let finished = false;

  /**
   * @param {number} percent
   * @param {string} [details]
   * @returns {string}
   */
  const formatLine = (percent, details = '') => {
    const clamped = clampPercent(percent);
    const filled = Math.round((clamped / 100) * width);
    const empty = Math.max(0, width - filled);
    const bar = `${'█'.repeat(filled)}${'░'.repeat(empty)}`;
    const pctText = `${clamped.toFixed(1).padStart(5, ' ')}%`;
    const suffix = details ? ` | ${details}` : '';
    const line = `${label} [${bar}] ${pctText}${suffix}`;

    const maxCols = process.stdout.columns;
    if (isTTY && maxCols && line.length >= maxCols) {
      return line.slice(0, Math.max(1, maxCols - 1));
    }
    return line;
  };

  /**
   * Clear the current terminal line when running in a TTY.
   */
  const clearLine = () => {
    if (isTTY && hasRendered) {
      process.stdout.write('\r\x1b[2K');
    }
  };

  /**
   * Update the progress bar percentage and optional right-hand details.
   * @param {number} percent
   * @param {string} [details]
   */
  const update = (percent, details = '') => {
    if (finished) {
      return;
    }
    const clamped = clampPercent(percent);
    lastPercent = clamped;
    if (isSilent) {
      return;
    }

    if (isTTY) {
      process.stdout.write(`\r\x1b[2K${formatLine(clamped, details)}`);
      hasRendered = true;
      return;
    }

    const step = Math.floor(clamped / 10) * 10;
    if (step >= lastNonTtyStep + 10 || (clamped >= 100 && lastNonTtyStep < 100)) {
      lastNonTtyStep = step;
      process.stdout.write(`${formatLine(clamped, details)}\n`);
      hasRendered = true;
    }
  };

  /**
   * Update the label displayed before the bar.
   * @param {string} newLabel
   */
  const setLabel = (newLabel) => {
    label = newLabel;
  };

  /**
   * Render 100% completion and advance to a new line.
   * @param {string} [details]
   */
  const complete = (details = '') => {
    if (finished || isSilent) {
      return;
    }
    if (isTTY) {
      process.stdout.write(`\r\x1b[2K${formatLine(100, details)}\n`);
    } else if (lastNonTtyStep < 100) {
      process.stdout.write(`${formatLine(100, details)}\n`);
    }
    hasRendered = false;
    finished = true;
  };

  /**
   * Stop the progress bar cleanly without forcing 100% (e.g. on error).
   */
  const stop = () => {
    if (finished) {
      return;
    }
    if (isTTY && hasRendered) {
      process.stdout.write('\n');
    }
    hasRendered = false;
    finished = true;
  };

  return {
    clearLine,
    complete,
    getPercent: () => lastPercent,
    setLabel,
    stop,
    update,
  };
};

module.exports = {
  createProgressBar,
};
