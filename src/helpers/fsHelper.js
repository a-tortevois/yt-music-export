const fs = require('node:fs');
const { access, mkdir, rm, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
const isDirectory = async (targetPath) => {
  try {
    const stats = await stat(targetPath);
    return stats.isDirectory();
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(err);
    }
    return false;
  }
};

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
  await rm(filePath, { force: true });
};

/**
 * @param {string} name
 * @returns {string}
 */
const sanitizeFileName = (name) => {
  return Array.from(String(name))
    .filter((char) => char.charCodeAt(0) >= 32)
    .join('')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
};

module.exports = {
  isDirectory,
  isFileExists,
  safeRemove,
  sanitizeFileName,
  writeFile: _writeFile,
};
