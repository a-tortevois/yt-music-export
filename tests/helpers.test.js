const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildMetadataArgs } = require('../src/helpers/ffmpegHelper');
const { resolveUniqueFilePath, sanitizeFileName } = require('../src/helpers/fsHelper');
const { getDurationDelta, msToReadableString, secToReadableString } = require('../src/helpers/mediaHelper');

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

  it('resolves Windows filename collisions non-destructively via auto-increment', async () => {
    const existing = new Set(['C:\\Music\\Track.m4a', 'C:\\Music\\Track (1).m4a']);
    const resolved = await resolveUniqueFilePath('C:\\Music', 'Track', '.m4a', async (p) => existing.has(p));
    assert.match(resolved, /Track \(2\)\.m4a$/);
  });
});

describe('mediaHelper', () => {
  it('formats milliseconds and seconds to m:ss or ?:?? when unknown', () => {
    assert.equal(msToReadableString(0), '0:00');
    assert.equal(msToReadableString(245_000), '4:05');
    assert.equal(msToReadableString(undefined), '?:??');
    assert.equal(secToReadableString(224), '3:44');
    assert.equal(secToReadableString(null), '?:??');
  });

  it('computes duration delta with reference label and flags mismatches > 2.5s', () => {
    const ok = getDurationDelta(240.3, 240_000, 'iTunes entry');
    assert.equal(ok.isMismatch, false);
    assert.equal(ok.label, 'Δ +0.3s');
    assert.equal(ok.displayText, '+0.3s vs. iTunes entry');

    const mismatch = getDurationDelta(235.0, 240_000, 'iTunes entry');
    assert.equal(mismatch.isMismatch, true);
    assert.equal(mismatch.label, 'Δ -5.0s [!]');
    assert.equal(mismatch.displayText, '-5.0s vs. iTunes entry [!]');

    const unknown = getDurationDelta(null, 240_000, 'iTunes entry');
    assert.equal(unknown.deltaSec, null);
    assert.equal(unknown.displayText, 'difference unavailable vs. iTunes entry');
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
