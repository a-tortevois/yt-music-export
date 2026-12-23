const fs = require('node:fs');
const { access, copyFile, mkdir, mkdtemp, rm, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');

const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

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
 * @param {string} filePath
 * @returns {Promise<void>}
 */
const safeRemove = async (filePath) => {
  if (!filePath) {
    return;
  }
  await rm(filePath, { force: true, recursive: true });
};

/**
 * Create an isolated temporary workspace directory for processing a single track.
 * @param {string} baseDir
 * @param {string} [prefix]
 * @returns {Promise<string>}
 */
const createTempWorkspace = async (baseDir, prefix = 'track-') => {
  await mkdir(baseDir, { recursive: true });
  return mkdtemp(path.join(baseDir, prefix));
};

/**
 * @param {string} name
 * @returns {string}
 */
const sanitizeFileName = (name) => {
  const cleaned = Array.from(String(name ?? ''))
    .filter((char) => char.charCodeAt(0) >= 32)
    .join('')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }

  return WINDOWS_RESERVED_NAMES.test(cleaned) ? `_${cleaned}` : cleaned;
};

/**
 * Resolve a non-colliding destination path in `outputDir` using Windows-safe auto-increment (`Title (1).m4a`).
 * @param {string} outputDir
 * @param {string} baseName
 * @param {string} ext Including leading dot (e.g. '.m4a')
 * @param {(candidatePath: string) => Promise<boolean>} [existsFn]
 * @returns {Promise<string>}
 */
const resolveUniqueFilePath = async (outputDir, baseName, ext, existsFn = isFileExists) => {
  const cleanBase = sanitizeFileName(baseName) || 'export';
  const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`;
  const maxStemLength = Math.max(16, 180 - normalizedExt.length);
  const truncatedBase =
    cleanBase
      .slice(0, maxStemLength)
      .replace(/[. ]+$/, '')
      .trim() || 'export';

  let counter = 0;
  while (counter < 10_000) {
    const suffix = counter === 0 ? '' : ` (${counter})`;
    const candidate = path.join(outputDir, `${truncatedBase}${suffix}${normalizedExt}`);
    if (!(await existsFn(candidate))) {
      return candidate;
    }
    counter += 1;
  }

  throw new Error(`Unable to resolve unique filename for "${truncatedBase}${normalizedExt}" in ${outputDir}`);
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
  const destination = await resolveUniqueFilePath(outputDir, baseName, ext);
  await copyFile(sourceFile, destination);
  return destination;
};

module.exports = {
  createTempWorkspace,
  isFileExists,
  publishUniqueFile,
  resolveUniqueFilePath,
  safeRemove,
  sanitizeFileName,
  writeFile: _writeFile,
};
