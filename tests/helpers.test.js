const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { NoAudioStreamError, buildM4aArgs, buildMetadataArgs, chooseAudioStrategy } = require('../src/helpers/ffmpegHelper');
const { publishUniqueFiles, resolveUniqueFilePaths, sanitizeFileName } = require('../src/helpers/fsHelper');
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

  const pair = [
    { dir: 'C:\\Music\\raw', ext: '.m4a' },
    { dir: 'C:\\Music\\320k', ext: '.m4a' },
  ];

  it('gives both folders the same name, free in each of them', async () => {
    const resolve = (...existing) => resolveUniqueFilePaths(pair, 'Title', async (p) => existing.includes(p));
    const named = (name) => [`C:\\Music\\raw\\${name}.m4a`, `C:\\Music\\320k\\${name}.m4a`];
    assert.deepEqual(await resolve(), named('Title'));
    assert.deepEqual(await resolve('C:\\Music\\raw\\Title.m4a'), named('Title (1)'));
    assert.deepEqual(await resolve('C:\\Music\\320k\\Title.m4a'), named('Title (1)'));
    assert.deepEqual(await resolve('C:\\Music\\raw\\Title.m4a', 'C:\\Music\\320k\\Title (1).m4a'), named('Title (2)'));
  });

  it('sanitizes the base name and enforces Windows path length bounds on the longest folder', async () => {
    const longDir = `C:\\Music\\${'d'.repeat(120)}`;
    const [rawPath, longPath] = await resolveUniqueFilePaths([pair[0], { dir: longDir, ext: '.m4a' }], `${'A'.repeat(300)}:*?`, async () => false);
    assert.ok(longPath.length <= 255);
    assert.equal(path.basename(rawPath), path.basename(longPath));
  });

  it('gives different names to files published at the same time', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yt-publish-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const publish = async (content) => {
      const sourceFile = path.join(dir, content);
      await writeFile(sourceFile, content);
      return publishUniqueFiles(
        ['raw', '320k'].map((name) => ({ sourceFile, dir: path.join(dir, name), ext: '.m4a' })),
        'Same',
      );
    };
    const published = await Promise.all(['one', 'two', 'three'].map(publish));
    assert.equal(new Set(published.flat()).size, 6);
    for (const [index, content] of ['one', 'two', 'three'].entries()) {
      const contents = await Promise.all(published[index].map((file) => readFile(file, 'utf8')));
      assert.deepEqual(contents, [content, content]);
    }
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
