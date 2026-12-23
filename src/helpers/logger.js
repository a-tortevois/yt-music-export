const { AsyncLocalStorage } = require('node:async_hooks');

/**
 * @typedef {Array<{ level: 'log' | 'warn', args: any[] }>} LogBuffer
 */

/** Holds the buffer of the current background work, or nothing in the foreground. */
const storage = new AsyncLocalStorage();

const write = (level, args) => {
  const buffer = storage.getStore();
  if (buffer) {
    buffer.push({ level, args });
    return;
  }
  console[level](...args);
};

const log = (...args) => write('log', args);
const warn = (...args) => write('warn', args);

/**
 * Run background work whose messages go to `buffer`: printing them would break the menu on screen.
 * @template T
 * @param {LogBuffer} buffer
 * @param {() => T} fn
 * @returns {T}
 */
const runInBackground = (buffer, fn) => storage.run(buffer, fn);

/**
 * Print messages directly again, for background work that has to ask the user something.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
const runInForeground = (fn) => storage.run(undefined, fn);

const isInBackground = () => Boolean(storage.getStore());

/**
 * Write buffered messages to the current output (the console, or the buffer of the calling work).
 * @param {LogBuffer} buffer
 */
const replay = (buffer) => {
  for (const { level, args } of buffer) {
    write(level, args);
  }
};

module.exports = { isInBackground, log, replay, runInBackground, runInForeground, warn };
