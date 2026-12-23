const { mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const path = require('node:path');

const { COMPACT_SUBDIR, EXPORT_HISTORY_FILENAME, RAW_SUBDIR } = require('../config');
const { isFileExists } = require('../helpers/fsHelper');
const { createLock } = require('../helpers/lockHelper');
const { warn } = require('../helpers/logger');

/**
 * @typedef {object} HistoryEntry
 * @property {string[]} files Relative to the output folder
 * @property {string} [artist]
 * @property {string} [title]
 */

const getMode = ({ video, videoOnly }) => (videoOnly ? 'videoOnly' : video ? 'video' : 'audio');

const readEntries = async (historyFile) => {
  let content;
  try {
    content = await readFile(historyFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {};
    }
    throw err;
  }
  try {
    const { tracks } = JSON.parse(content);
    if (!tracks || typeof tracks !== 'object' || Array.isArray(tracks)) {
      throw new Error('no "tracks" object');
    }
    return tracks;
  } catch (err) {
    const backup = `${historyFile}.bak`;
    warn(`[WARN] Unreadable export history (${err.message}): starting a new one, the old file is kept as ${backup}`);
    await rename(historyFile, backup);
    return {};
  }
};

/**
 * Open the list of tracks already exported to `outputDir`, so that a file batch can be run again.
 * @param {string} outputDir
 * @param {{ video: boolean, videoOnly: boolean }} options Each output mode has its own entries
 */
const openExportHistory = async (outputDir, options) => {
  const historyFile = path.join(outputDir, EXPORT_HISTORY_FILENAME);
  /** @type {Record<string, HistoryEntry>} */
  const entries = Object.assign(Object.create(null), await readEntries(historyFile));
  const lock = createLock();
  const toKey = (id) => `${id}|${getMode(options)}`;

  /** Every file must still exist, where it was written or sorted by hand into one of the output folders. */
  const hasAllFiles = async ({ files }) => {
    if (!Array.isArray(files) || files.length === 0) {
      return false;
    }
    const found = new Set();
    const missing = [];
    for (const file of files) {
      const fullPath = path.join(outputDir, file);
      if (await isFileExists(fullPath)) {
        found.add(fullPath);
      } else {
        missing.push(path.basename(file));
      }
    }
    for (const name of missing) {
      const places = ['', RAW_SUBDIR, COMPACT_SUBDIR].map((dir) => path.join(outputDir, dir, name));
      let place = null;
      for (const candidate of places) {
        // Both versions share one name: a file cannot stand for the two of them.
        if (!place && !found.has(candidate) && (await isFileExists(candidate))) {
          place = candidate;
        }
      }
      if (!place) {
        return false;
      }
      found.add(place);
    }
    return true;
  };

  return {
    /**
     * @param {string[]} ids `provider:id` of the track
     * @returns {Promise<HistoryEntry | null>}
     */
    async find(ids) {
      for (const id of ids) {
        const entry = entries[toKey(id)];
        if (entry && (await hasAllFiles(entry))) {
          return entry;
        }
      }
      return null;
    },

    /**
     * Save an exported track at once, so that an interrupted run loses nothing.
     * @param {string[]} ids
     * @param {{ files: string[], artist?: string, title?: string }} track With absolute file paths
     * @returns {Promise<void>}
     */
    record: (ids, { files, artist, title }) =>
      lock(async () => {
        for (const id of ids) {
          entries[toKey(id)] = { files: files.map((file) => path.relative(outputDir, file)), artist, title };
        }
        try {
          await mkdir(outputDir, { recursive: true });
          // A crash while writing must not damage the previous version.
          await writeFile(`${historyFile}.tmp`, `${JSON.stringify({ version: 1, tracks: entries }, null, 2)}\n`);
          await rename(`${historyFile}.tmp`, historyFile);
        } catch (err) {
          warn(`[WARN] Could not save the export history: ${err?.message || err}`);
        }
      }),
  };
};

module.exports = { openExportHistory };
