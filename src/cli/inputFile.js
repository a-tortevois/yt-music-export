const { readFile } = require('node:fs/promises');

const { parseInputList } = require('../core/batch/inputList');
const { LINE_BREAK } = require('../helpers/patterns');

/**
 * Read a `--file` batch input. Fails before any processing when there is nothing to process.
 * @param {string} filePath
 * @returns {Promise<{ lines: import('../models/types').InputLine[], totalLines: number }>}
 */
const readInputFile = async (filePath) => {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new Error(err?.code === 'ENOENT' ? `Input file not found: ${filePath}` : `Unable to read input file ${filePath}: ${err?.message || err}`);
  }

  const lines = parseInputList(text);
  if (lines.length === 0) {
    throw new Error(`Input file has no entry to process (empty or comments only): ${filePath}`);
  }

  const segments = text.split(LINE_BREAK);
  // A final newline does not add a line.
  const totalLines = segments.at(-1) === '' ? segments.length - 1 : segments.length;
  return { lines, totalLines };
};

module.exports = { readInputFile };
