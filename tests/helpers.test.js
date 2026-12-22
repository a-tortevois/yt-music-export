const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildMetadataArgs } = require('../src/helpers/ffmpegHelper');
const { sanitizeFileName } = require('../src/helpers/fsHelper');
const { getDurationDelta, msToReadableString } = require('../src/helpers/mediaHelper');

describe('fsHelper.sanitizeFileName', () => {
  it('strips invalid Windows filename characters and control chars', () => {
    assert.equal(sanitizeFileName('01 Artist: "Title" / Test*?<>|.\u0007 '), '01 Artist_ _Title_ _ Test_____');
  });

  it('prefixes Windows reserved device names and handles empty/dot-only inputs', () => {
    assert.equal(sanitizeFileName('CON'), '_CON');
    assert.equal(sanitizeFileName('nul.txt'), '_nul.txt');
    assert.equal(sanitizeFileName('...'), '');
    assert.equal(sanitizeFileName(''), '');
  });
});

describe('mediaHelper', () => {
  it('formats milliseconds to m:ss', () => {
    assert.equal(msToReadableString(0), '0:00');
    assert.equal(msToReadableString(245_000), '4:05');
  });

  it('computes duration delta and flags mismatches > 2.5s', () => {
    const ok = getDurationDelta(240.3, 240_000);
    assert.equal(ok.isMismatch, false);
    assert.equal(ok.label, 'Δ +0.3s');

    const mismatch = getDurationDelta(235.0, 240_000);
    assert.equal(mismatch.isMismatch, true);
    assert.equal(mismatch.label, 'Δ -5.0s [!]');

    assert.deepEqual(getDurationDelta(null, 240_000), { deltaSec: null, isMismatch: false, label: '' });
  });
});

describe('ffmpegHelper.buildMetadataArgs', () => {
  it('omits empty/null/undefined metadata fields and preserves valid tags', () => {
    const args = buildMetadataArgs({
      title: 'Track',
      artist: 'Artist',
      album: '',
      date: 2024,
      genre: undefined,
      track: '1/10',
    });
    assert.deepEqual(args, ['-metadata', 'title=Track', '-metadata', 'artist=Artist', '-metadata', 'date=2024', '-metadata', 'track=1/10']);
  });
});
