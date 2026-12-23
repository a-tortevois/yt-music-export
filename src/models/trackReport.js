/**
 * @typedef {import('./types').TrackReport} TrackReport
 */

/**
 * A track report with nothing downloaded or matched yet.
 * @param {Partial<TrackReport>} [overrides]
 * @returns {TrackReport}
 */
const createTrackReport = (overrides = {}) => ({
  index: 0,
  input: {},
  status: 'failed',
  itunesMatched: false,
  matchScore: null,
  selectedMetadata: null,
  selectedVideo: null,
  durationCheck: { expectedDurationMs: null, actualDurationSec: null, delta: null },
  audio: null,
  producedFiles: { audioFile: null, compactAudioFile: null, videoFile: null },
  warnings: [],
  reason: null,
  ...overrides,
});

module.exports = {
  createTrackReport,
};
