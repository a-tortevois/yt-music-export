/** Run async functions one after the other. */
const createLock = () => {
  let last = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  return (fn) => {
    const result = last.then(fn);
    last = result.then(
      () => {},
      () => {},
    );
    return result;
  };
};

module.exports = { createLock };
