const fs = require('node:fs');
const { access, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');

const { INVALID_FILENAME_CHARS, TRAILING_DOTS_AND_SPACES, WHITESPACE_RUN, WINDOWS_RESERVED_NAMES } = require('./patterns');

/** Default root of the temporary workspaces. */
const defaultCacheRoot = path.join(__dirname, '../../.cache');
const WORKSPACE_PREFIX = 'track-';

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
      console.error(err);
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
    console.warn(`[WARN] Could not remove temporary folder ${workDir}: ${err?.message || err}`);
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
 * Resolve non-colliding destination paths in `outputDir` for a tuple of extensions sharing the same base stem.
 * Picks the smallest `n` for which ALL `<base>[ (n)]<ext>` paths are free.
 * Applies Windows filename sanitization and full-path length limits.
 * @param {string} outputDir
 * @param {string} baseName
 * @param {string[]} extensions Including leading dot (e.g. ['.m4a', '.320k.m4a'])
 * @param {(candidatePath: string) => Promise<boolean>} [existsFn]
 * @returns {Promise<string[]>}
 */
const resolveUniqueFilePairPaths = async (outputDir, baseName, extensions, existsFn = isFileExists) => {
  if (!Array.isArray(extensions) || extensions.length === 0) {
    throw new Error('At least one extension must be provided.');
  }

  const cleanBase = sanitizeFileName(baseName) || 'export';
  const normalizedExts = extensions.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
  const longestExtLength = Math.max(...normalizedExts.map((ext) => ext.length));
  const pathBudget = Math.max(16, 248 - String(outputDir || '').length - longestExtLength - 8);
  const maxStemLength = Math.max(16, Math.min(180 - longestExtLength, pathBudget));

  const truncatedBase = cleanBase.slice(0, maxStemLength).replace(TRAILING_DOTS_AND_SPACES, '').trim() || 'export';

  let counter = 0;
  while (counter < 10_000) {
    const suffix = counter === 0 ? '' : ` (${counter})`;
    const candidates = normalizedExts.map((ext) => path.join(outputDir, `${truncatedBase}${suffix}${ext}`));
    const existsChecks = await Promise.all(candidates.map((candidate) => existsFn(candidate)));
    if (existsChecks.every((exists) => !exists)) {
      return candidates;
    }
    counter += 1;
  }

  throw new Error(`Unable to resolve unique filenames for "${truncatedBase}" in ${outputDir}`);
};

/**
 * Copy a validated file into `outputDir` without overwriting existing files.
 * @param {string} sourceFile
 * @param {string} outputDir
 * @param {string} baseName
 * @param {string} ext
 * @returns {Promise<string>}
 */
const publishUniqueFile = async (sourceFile, outputDir, baseName, ext) => {
  await mkdir(outputDir, { recursive: true });
  const [destination] = await resolveUniqueFilePairPaths(outputDir, baseName, [ext]);
  await copyFile(sourceFile, destination, fs.constants.COPYFILE_EXCL);
  return destination;
};

/**
 * Copy a group of validated files into `outputDir` atomically under the same resolved base stem.
 * @param {Array<{ sourceFile: string, ext: string }>} items
 * @param {string} outputDir
 * @param {string} baseName
 * @returns {Promise<string[]>}
 */
const publishUniqueFilePair = async (items, outputDir, baseName) => {
  await mkdir(outputDir, { recursive: true });
  const destinations = await resolveUniqueFilePairPaths(
    outputDir,
    baseName,
    items.map((item) => item.ext),
  );
  const copies = await Promise.allSettled(items.map((item, idx) => copyFile(item.sourceFile, destinations[idx], fs.constants.COPYFILE_EXCL)));
  const failure = copies.find((copy) => copy.status === 'rejected');
  if (failure) {
    // Never leave half a pair behind: remove only the files this call created.
    await Promise.all(destinations.filter((_, idx) => copies[idx].status === 'fulfilled').map((destination) => safeRemove(destination)));
    throw failure.reason;
  }
  return destinations;
};

module.exports = {
  createTempWorkspace,
  defaultCacheRoot,
  isFileExists,
  publishUniqueFile,
  publishUniqueFilePair,
  removeStaleWorkspaces,
  removeWorkspace,
  resolveUniqueFilePairPaths,
  safeRemove,
  sanitizeFileName,
  writeFile: _writeFile,
};
