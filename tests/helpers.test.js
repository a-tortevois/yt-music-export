const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { NoAudioStreamError, buildM4aArgs, buildMetadataArgs, chooseAudioStrategy } = require('../src/helpers/ffmpegHelper');
const { resolveUniqueFilePairPaths, sanitizeFileName } = require('../src/helpers/fsHelper');
const { getDurationDelta, msToReadableString, secToReadableString } = require('../src/helpers/mediaHelper');
const { toPositiveNumber } = require('../src/helpers/textHelper');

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
    const [resolved] = await resolveUniqueFilePairPaths('C:\\Music', 'Track', ['.m4a'], async (p) => existing.has(p));
    assert.match(resolved, /Track \(2\)\.m4a$/);
  });

  it('resolves pair collisions atomically so main and .320k.m4a always share the same base name', async () => {
    const onlyMainExists = new Set(['C:\\Music\\Title.m4a']);
    const pair1 = await resolveUniqueFilePairPaths('C:\\Music', 'Title', ['.m4a', '.320k.m4a'], async (p) => onlyMainExists.has(p));
    assert.deepEqual(pair1, ['C:\\Music\\Title (1).m4a', 'C:\\Music\\Title (1).320k.m4a']);

    const onlyCompactExists = new Set(['C:\\Music\\Title.320k.m4a']);
    const pair2 = await resolveUniqueFilePairPaths('C:\\Music', 'Title', ['.m4a', '.320k.m4a'], async (p) => onlyCompactExists.has(p));
    assert.deepEqual(pair2, ['C:\\Music\\Title (1).m4a', 'C:\\Music\\Title (1).320k.m4a']);

    const mixedExists = new Set(['C:\\Music\\Title.m4a', 'C:\\Music\\Title (1).320k.m4a']);
    const pair3 = await resolveUniqueFilePairPaths('C:\\Music', 'Title', ['.m4a', '.320k.m4a'], async (p) => mixedExists.has(p));
    assert.deepEqual(pair3, ['C:\\Music\\Title (2).m4a', 'C:\\Music\\Title (2).320k.m4a']);
  });

  it('sanitizes base name and enforces Windows path length bounds on paired files', async () => {
    const longTitle = 'A'.repeat(250);
    const [mainPath, compactPath] = await resolveUniqueFilePairPaths('C:\\Music', `${longTitle}:*?`, ['.m4a', '.320k.m4a'], async () => false);
    assert.ok(mainPath.length <= 248);
    assert.ok(compactPath.length <= 248);
    assert.equal(mainPath.replace(/\.m4a$/, ''), compactPath.replace(/\.320k\.m4a$/, ''));
  });
});

describe('textHelper.toPositiveNumber', () => {
  it('converts numbers and numeric strings, and drops everything else', () => {
    assert.equal(toPositiveNumber('2013'), 2013);
    assert.equal(toPositiveNumber(1.5), 1.5);
    for (const raw of [0, -1, '', undefined, null, 'abc', Number.POSITIVE_INFINITY]) {
      assert.equal(toPositiveNumber(raw), undefined, String(raw));
    }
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

describe('ffmpegHelper.chooseAudioStrategy & buildM4aArgs', () => {
  it('remuxes AAC without companion file', () => {
    const strategy = chooseAudioStrategy({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] });
    assert.equal(strategy.sourceCodec, 'aac');
    assert.deepEqual(strategy.main, { mode: 'remux', outputCodec: 'aac', audioArgs: ['-c:a', 'copy'] });
    assert.equal(strategy.compact, null);

    const args = buildM4aArgs({ input: 'in.m4a', output: 'out.m4a', audioArgs: strategy.main.audioArgs });
    assert.equal(args.includes('-b:a'), false);
    assert.equal(args.includes('-ar'), false);
  });

  it('remuxes ALAC and schedules AAC 320k companion', () => {
    const strategy = chooseAudioStrategy({ streams: [{ codec_type: 'audio', codec_name: 'alac' }] });
    assert.equal(strategy.sourceCodec, 'alac');
    assert.deepEqual(strategy.main, { mode: 'remux', outputCodec: 'alac', audioArgs: ['-c:a', 'copy'] });
    assert.deepEqual(strategy.compact, { outputCodec: 'aac', audioArgs: ['-c:a', 'aac', '-b:a', '320k'] });

    const mainArgs = buildM4aArgs({ input: 'in.m4a', output: 'out.m4a', audioArgs: strategy.main.audioArgs });
    assert.equal(mainArgs.includes('-b:a'), false);
  });

  it('encodes opus, vorbis, and mp3 to ALAC s16p without -ar and schedules AAC 320k companion', () => {
    for (const codec of ['opus', 'vorbis', 'mp3']) {
      const strategy = chooseAudioStrategy({ streams: [{ codec_type: 'audio', codec_name: codec }] });
      assert.equal(strategy.sourceCodec, codec);
      assert.deepEqual(strategy.main, { mode: 'encode', outputCodec: 'alac', audioArgs: ['-c:a', 'alac', '-sample_fmt', 's16p'] });
      assert.deepEqual(strategy.compact, { outputCodec: 'aac', audioArgs: ['-c:a', 'aac', '-b:a', '320k'] });

      const mainArgs = buildM4aArgs({ input: 'in.webm', output: 'out.m4a', audioArgs: strategy.main.audioArgs });
      assert.equal(mainArgs.includes('-b:a'), false);
      assert.equal(mainArgs.includes('-ar'), false);
      assert.deepEqual(mainArgs.slice(0, 7), ['-y', '-i', 'in.webm', '-map', '0:a:0', '-vn', '-c:a']);
    }
  });

  it('throws NoAudioStreamError when probe has no audio stream', () => {
    assert.throws(() => chooseAudioStrategy({ streams: [{ codec_type: 'video', codec_name: 'h264' }] }), NoAudioStreamError);
    assert.throws(() => chooseAudioStrategy({ streams: [] }), NoAudioStreamError);
    assert.throws(() => chooseAudioStrategy({}), NoAudioStreamError);
  });
});
