const { createLock } = require('../helpers/lockHelper');
const { log, replay, runInBackground, runInForeground, warn } = require('../helpers/logger');
const { PromptCancelledError } = require('../models/errors');
const { createJobQueue } = require('./jobQueue');

/**
 * @typedef {ReturnType<typeof createSession>} Session
 */

/**
 * State shared by every track of a run: the background queue, the terminal and the cancellation.
 * Only one holder at a time uses the terminal, so the menus of two tracks never mix and the messages
 * of finished jobs are printed between them.
 * @param {{ jobs?: number }} [options]
 */
const createSession = ({ jobs } = {}) => {
  const queue = createJobQueue(jobs);
  const lock = createLock();
  let isTerminalBusy = false;
  let wasInterrupted = false;
  let notices = [];

  const session = {
    /** The user left a menu: ask nothing more. */
    cancelled: false,
    whenFree: queue.whenFree,
  };

  const flushNotices = () => {
    if (notices.length === 0 || isTerminalBusy) {
      return;
    }
    const current = notices;
    notices = [];
    runInForeground(() => {
      for (const print of current) {
        print();
      }
      const { running, queued } = queue.counts();
      if (running + queued > 0) {
        log(`-- In progress: ${running} | queued: ${queued}`);
      }
    });
  };

  const useTerminal = (fn) =>
    lock(async () => {
      flushNotices();
      isTerminalBusy = true;
      try {
        return await runInForeground(fn);
      } catch (err) {
        if (err instanceof PromptCancelledError) {
          session.cancelled = true;
        }
        throw err;
      } finally {
        isTerminalBusy = false;
        flushNotices();
      }
    });

  /**
   * Run the menus of the current track.
   * @template T
   * @param {string} label Printed again when another track asked something since the last menu
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  session.decide = (label, fn) =>
    useTerminal(async () => {
      if (wasInterrupted && label) {
        log(`\n=== Back to: ${label} ===`);
      }
      wasInterrupted = false;
      return fn();
    });

  /**
   * Ask about a track already in the background, once the menus of the current track are over.
   * Without an answer (now or because the run was cancelled), returns `fallback`.
   * @template T
   * @param {string} label
   * @param {T} fallback
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  session.ask = async (label, fallback, fn) => {
    try {
      return await useTerminal(async () => {
        if (session.cancelled) {
          return fallback;
        }
        wasInterrupted = true;
        log(`\n=== Question about: ${label} ===`);
        return fn();
      });
    } catch (err) {
      if (err instanceof PromptCancelledError) {
        return fallback;
      }
      throw err;
    }
  };

  /**
   * Queue the background part of a track. Its messages are kept, and only shown when they matter.
   * @param {string} label
   * @param {() => Promise<import('../models/types').TrackReport>} fn
   * @returns {Promise<import('../models/types').TrackReport>}
   */
  session.runJob = async (label, fn) => {
    const buffer = [];
    const report = await queue.add(() => runInBackground(buffer, fn));
    const isOk = report.status === 'succeeded';
    notices.push(() => {
      (isOk ? log : warn)(`[${isOk ? 'OK' : report.status.toUpperCase()}] ${label}${report.reason ? `: ${report.reason}` : ''}`);
      replay(buffer.filter(({ level }) => !isOk || level === 'warn'));
    });
    flushNotices();
    return report;
  };

  /** Announce the wait once every menu is answered. */
  session.announceWait = () => {
    const { running, queued } = queue.counts();
    if (running + queued > 0 && !isTerminalBusy) {
      log(`\n-- No more questions for now. Finishing ${running + queued} track(s) in the background...`);
    }
  };

  return session;
};

module.exports = { createSession };
