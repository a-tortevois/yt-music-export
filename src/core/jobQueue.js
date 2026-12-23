const { DEFAULT_CONCURRENT_JOBS } = require('../config');

/**
 * Run async jobs with a limited concurrency, in the order they were added.
 * @param {number} [concurrency]
 */
const createJobQueue = (concurrency = DEFAULT_CONCURRENT_JOBS) => {
  const pending = [];
  let freeWaiters = [];
  let running = 0;

  const startNext = () => {
    while (running < concurrency && pending.length > 0) {
      running += 1;
      pending.shift()();
    }
    if (running < concurrency) {
      for (const resolve of freeWaiters) {
        resolve();
      }
      freeWaiters = [];
    }
  };

  return {
    /**
     * @template T
     * @param {() => Promise<T>} job
     * @returns {Promise<T>}
     */
    add: (job) =>
      new Promise((resolve, reject) => {
        pending.push(async () => {
          try {
            resolve(await job());
          } catch (err) {
            reject(err);
          } finally {
            running -= 1;
            startNext();
          }
        });
        startNext();
      }),
    /** Resolves once a new job would start at once. */
    whenFree: () => (running < concurrency ? Promise.resolve() : new Promise((resolve) => freeWaiters.push(resolve))),
    counts: () => ({ running, queued: pending.length }),
  };
};

module.exports = { createJobQueue };
