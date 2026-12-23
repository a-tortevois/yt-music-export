const { spawn } = require('node:child_process');

const { ANY_LINE_BREAK } = require('../models/patterns');

/**
 * @typedef {object} ExecCommandOptions
 * @property {(line: string) => void} [onStdoutLine]
 * @property {(line: string) => void} [onStderrLine]
 */

/**
 * Split incoming stream chunks by line breaks (\r\n, \n, or \r) and invoke callback per line.
 * @param {string} buffer
 * @param {string} chunk
 * @param {((line: string) => void) | undefined} onLine
 * @returns {string} Remaining incomplete line buffer
 */
const consumeLines = (buffer, chunk, onLine) => {
  if (!onLine) {
    return '';
  }
  const combined = buffer + chunk;
  const parts = combined.split(ANY_LINE_BREAK);
  const remainder = parts.pop() ?? '';
  for (const line of parts) {
    onLine(line);
  }
  return remainder;
};

/**
 * Execute an external binary using child_process.spawn.
 * Output is piped, with optional real-time line callbacks.
 * @param {string} binary
 * @param {string[]} [args]
 * @param {ExecCommandOptions} [options]
 * @returns {Promise<string>}
 */
const execCommand = (binary, args = [], options = {}) => {
  const { onStdoutLine, onStderrLine } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let stdoutLineBuffer = '';
    let stderrLineBuffer = '';

    // Decoding per stream keeps characters split across two chunks intact.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      stdout += text;
      stdoutLineBuffer = consumeLines(stdoutLineBuffer, text, onStdoutLine);
    });
    child.stderr.on('data', (text) => {
      stderr += text;
      stderrLineBuffer = consumeLines(stderrLineBuffer, text, onStderrLine);
    });

    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`${binary} is not installed or not found in PATH.`));
        return;
      }
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (stdoutLineBuffer && onStdoutLine) {
        onStdoutLine(stdoutLineBuffer);
      }
      if (stderrLineBuffer && onStderrLine) {
        onStderrLine(stderrLineBuffer);
      }

      if (code === 0) {
        resolve(stdout);
        return;
      }

      const trimmedStderr = stderr.trim();
      if (trimmedStderr) {
        reject(new Error(`${binary} failed: ${trimmedStderr}`));
        return;
      }

      const exitReason = code !== null ? `code ${code}` : `signal ${signal}`;
      reject(new Error(`${binary} exited with ${exitReason}`));
    });
  });
};

module.exports = {
  execCommand,
};
