const fs = require('node:fs');
const { access, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');

const { createLock } = require('./lockHelper');
const { warn } = require('./logger');
const { INVALID_FILENAME_CHARS, TRAILING_DOTS_AND_SPACES, WHITESPACE_RUN, WINDOWS_RESERVED_NAMES } = require('./patterns');

/** Default root of the temporary workspaces. */
const defaultCacheRoot = path.join(__dirname, '../../.cache');
const WORKSPACE_PREFIX = 'track-';
/** Output subfolders: best quality, and compact AAC version. */
const RAW_DIR = 'raw';
const COMPACT_DIR = '320k';

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
const isFileExists = async (targetPath) => {
  try {
    const stats = await stat(targetPath);
    return stats.isFile();
  } catch (err) {
    if (err.code !== 'ENOENT') {
      warn(err);
    }
    return false;
  }
};

/**
 * @param {string} file
 * @param {string | Uint8Array} content
 * @returns {Promise<void>}
 */
const _writeFile = async (file, content) => {
  const dirname = path.dirname(file);
  try {
    await access(dirname, fs.constants.R_OK);
  } catch {
    await mkdir(dirname, { recursive: true });
  }
  await writeFile(file, content);
};

/**
 * Remove a file or folder if it exists, retrying while Windows keeps it locked (antivirus, indexer).
 * @param {string} filePath
 * @returns {Promise<void>}
 */
const safeRemove = async (filePath) => {
  if (!filePath) {
    return;
  }
  await rm(filePath, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 });
};

/**
 * Remove a temporary folder. A failure is only a warning: the track itself is done.
 * @param {string} workDir
 * @returns {Promise<void>}
 */
const removeWorkspace = async (workDir) => {
  try {
    await safeRemove(workDir);
  } catch (err) {
    warn(`[WARN] Could not remove temporary folder ${workDir}: ${err?.message || err}`);
  }
};

/**
 * Remove the workspaces left behind by interrupted runs.
 * @param {string} baseDir
 * @param {number} [maxAgeMs]
 * @returns {Promise<void>}
 */
const removeStaleWorkspaces = async (baseDir, maxAgeMs = 24 * 60 * 60 * 1000) => {
  const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const target = path.join(baseDir, entry.name);
    if (entry.isDirectory() && entry.name.startsWith(WORKSPACE_PREFIX)) {
      const stats = await stat(target).catch(() => null);
      if (stats && Date.now() - stats.mtimeMs > maxAgeMs) {
        await removeWorkspace(target);
      }
    }
  }
};

/**
 * Create an isolated temporary workspace directory for processing a single track.
 * @param {string} baseDir
 * @param {number} index Position of the track, to recognize its folder
 * @returns {Promise<string>}
 */
const createTempWorkspace = async (baseDir, index) => {
  await mkdir(baseDir, { recursive: true });
  return mkdtemp(path.join(baseDir, `${WORKSPACE_PREFIX}${index}-`));
};

/**
 * @param {string} name
 * @returns {string}
 */
const sanitizeFileName = (name) => {
  const cleaned = Array.from(String(name ?? ''))
    .filter((char) => char.charCodeAt(0) >= 32)
    .join('')
    .replace(INVALID_FILENAME_CHARS, '_')
    .replace(WHITESPACE_RUN, ' ')
    .replace(TRAILING_DOTS_AND_SPACES, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }

  return WINDOWS_RESERVED_NAMES.test(cleaned) ? `_${cleaned}` : cleaned;
};

/**
 * Resolve non-colliding destination paths for files sharing the same base stem, in one or several folders.
 * Picks the smallest `n` for which ALL `<dir>/<base>[ (n)]<ext>` paths are free.
 * Applies Windows filename sanitization and full-path length limits.
 * @param {Array<{ dir: string, ext: string }>} targets Extensions include the leading dot
 * @param {string} baseName
 * @param {(candidatePath: string) => Promise<boolean>} [existsFn]
 * @returns {Promise<string[]>}
 */
const resolveUniqueFilePaths = async (targets, baseName, existsFn = isFileExists) => {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('At least one target must be provided.');
  }

  const cleanBase = sanitizeFileName(baseName) || 'export';
  const longestExtLength = Math.max(...targets.map(({ ext }) => ext.length));
  const longestDirLength = Math.max(...targets.map(({ dir }) => dir.length));
  const pathBudget = Math.max(16, 248 - longestDirLength - longestExtLength - 8);
  const maxStemLength = Math.max(16, Math.min(180 - longestExtLength, pathBudget));

  const truncatedBase = cleanBase.slice(0, maxStemLength).replace(TRAILING_DOTS_AND_SPACES, '').trim() || 'export';

  let counter = 0;
  while (counter < 10_000) {
    const suffix = counter === 0 ? '' : ` (${counter})`;
    const candidates = targets.map(({ dir, ext }) => path.join(dir, `${truncatedBase}${suffix}${ext}`));
    const existsChecks = await Promise.all(candidates.map((candidate) => existsFn(candidate)));
    if (existsChecks.every((exists) => !exists)) {
      return candidates;
    }
    counter += 1;
  }

  throw new Error(`Unable to resolve unique filenames for "${truncatedBase}" in ${targets.map(({ dir }) => dir).join(', ')}`);
};

/** Tracks finishing together may want the same name: choose and copy one group at a time. */
const publicationLock = createLock();

/**
 * Copy a group of validated files under the same resolved base stem, all or nothing, without overwriting.
 * @param {Array<{ sourceFile: string, dir: string, ext: string }>} items
 * @param {string} baseName
 * @returns {Promise<string[]>}
 */
const publishUniqueFiles = (items, baseName) =>
  publicationLock(async () => {
    await Promise.all(items.map(({ dir }) => mkdir(dir, { recursive: true })));
    const destinations = await resolveUniqueFilePaths(items, baseName);
    const copies = await Promise.allSettled(items.map((item, idx) => copyFile(item.sourceFile, destinations[idx], fs.constants.COPYFILE_EXCL)));
    const failure = copies.find((copy) => copy.status === 'rejected');
    if (failure) {
      // Never leave half a group behind: remove only the files this call created.
      await Promise.all(destinations.filter((_, idx) => copies[idx].status === 'fulfilled').map((destination) => safeRemove(destination)));
      throw failure.reason;
    }
    return destinations;
  });

module.exports = {
  COMPACT_DIR,
  RAW_DIR,
  createTempWorkspace,
  defaultCacheRoot,
  isFileExists,
  publishUniqueFiles,
  removeStaleWorkspaces,
  removeWorkspace,
  resolveUniqueFilePaths,
  safeRemove,
  sanitizeFileName,
  writeFile: _writeFile,
};
