const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { normalizeInfoJson, normalizeRequest, parseCliArgs, parseUrlInput, resolveCliRequest } = require('../src/cli/args');
const { formatMetadataCandidateTitle, formatYoutubeCandidateTitle } = require('../src/cli/prompts');

describe('cli/args parseCliArgs & validation matrix', () => {
  it('parses --url with inline "=" and optional modifiers', () => {
    const parsed = parseCliArgs(['--url=https://www.youtube.com/watch?v=iGd8YFtWvEE', '--video', '--output=D:\\Music', '--auto']);
    const req = normalizeRequest(parsed);
    assert.equal(req.provider, 'youtube');
    assert.equal(req.resourceType, 'video');
    assert.equal(req.resourceId, 'iGd8YFtWvEE');
    assert.equal(req.options.video, true);
    assert.equal(req.options.videoOnly, false);
    assert.equal(req.options.outputDir, 'D:\\Music');
    assert.equal(req.options.auto, true);
  });

  it('auto-detects Spotify track, album, playlist, Apple Music track/album, and YouTube URLs via --url', () => {
    assert.deepEqual(parseUrlInput('https://open.spotify.com/track/2WdHjnrOlz8abkjlSEjMgC'), {
      provider: 'spotify',
      resourceType: 'track',
      resourceId: '2WdHjnrOlz8abkjlSEjMgC',
    });
    assert.deepEqual(parseUrlInput('https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH'), {
      provider: 'spotify',
      resourceType: 'album',
      resourceId: '1twfdonAF1DI9JgJNBzkQH',
    });
    assert.deepEqual(parseUrlInput('https://open.spotify.com/playlist/3oFFKzH5Ce19VzgU3SlEQW'), {
      provider: 'spotify',
      resourceType: 'playlist',
      resourceId: '3oFFKzH5Ce19VzgU3SlEQW',
    });
    assert.deepEqual(parseUrlInput('https://music.apple.com/fr/song/set-me-free-hangin-on/6833042676'), {
      provider: 'apple',
      resourceType: 'track',
      resourceId: '6833042676',
      storefront: 'FR',
      searchHint: 'set me free hangin on',
    });
    assert.deepEqual(parseUrlInput('https://music.apple.com/fr/album/set-me-free-hangin-on-single/6833042675'), {
      provider: 'apple',
      resourceType: 'album',
      resourceId: '6833042675',
      storefront: 'FR',
      searchHint: 'set me free hangin on single',
    });
    assert.deepEqual(parseUrlInput('https://www.youtube.com/watch?v=iGd8YFtWvEE'), {
      provider: 'youtube',
      resourceType: 'video',
      resourceId: 'iGd8YFtWvEE',
    });
  });

  it('enforces CLI validation matrix and rejects invalid combinations & unknown flags', () => {
    assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown CLI parameter/);
    assert.throws(() => parseCliArgs(['positional-arg']), /Unexpected parameter/);
    assert.throws(() => normalizeRequest(parseCliArgs(['--url', 'https://open.spotify.com/track/2WdHjnrOlz8abkjlSEjMgC', '--spotify'])), /--url cannot be combined/);
    assert.throws(() => normalizeRequest(parseCliArgs(['--spotify', '--videoId', 'iGd8YFtWvEE'])), /--spotify only allows/);
    assert.throws(() => normalizeRequest(parseCliArgs(['--apple', '--playlistId', '3oFFKzH5Ce19VzgU3SlEQW'])), /--apple only allows/);
    assert.throws(() => normalizeRequest(parseCliArgs(['--youtube', '--trackId', '123456'])), /--youtube only allows/);
    assert.throws(() => normalizeRequest(parseCliArgs(['--youtube', '--videoId', 'iGd8YFtWvEE', '--video', '--videoOnly'])), /mutually exclusive/);
  });

  it('supports provider + identifier flags and metadata overrides', () => {
    const req = normalizeRequest(parseCliArgs(['--apple', '--albumId', '6833042675', '--videoOnly', '--artist', 'Artist', '--title', 'Title', '--album', 'Album']));
    assert.equal(req.provider, 'apple');
    assert.equal(req.resourceType, 'album');
    assert.equal(req.resourceId, '6833042675');
    assert.equal(req.options.videoOnly, true);
    assert.deepEqual(req.options.overrides, { artist: 'Artist', title: 'Title', album: 'Album' });
  });

  it('falls back to info.json when invoked with no CLI parameters and validates keys', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yt-cli-test-'));
    try {
      const infoPath = path.join(tmpDir, 'info.json');
      await writeFile(infoPath, JSON.stringify({ spotify: true, albumId: '1twfdonAF1DI9JgJNBzkQH', auto: true }));
      const resolved = await resolveCliRequest([], infoPath);
      assert.equal(resolved.help, false);
      assert.equal(resolved.request.provider, 'spotify');
      assert.equal(resolved.request.resourceType, 'album');
      assert.equal(resolved.request.resourceId, '1twfdonAF1DI9JgJNBzkQH');
      assert.equal(resolved.request.options.auto, true);

      assert.throws(() => normalizeInfoJson({ legacyFlag: true }), /Unknown key/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('cli/prompts formatting', () => {
  it('formats metadata and YouTube candidate titles with reference delta and unknown duration handling', () => {
    const metaLine = formatMetadataCandidateTitle(
      { title: 'Get Lucky', artist: 'Daft Punk', album: 'RAM', releaseYear: 2013, durationMs: 248_000 },
      { deltaSec: null, isMismatch: false, label: '', referenceLabel: 'source', displayText: 'difference unavailable vs. source' },
      0,
    );
    assert.match(metaLine, /#01: Get Lucky - Daft Punk - RAM - 2013 - 4:08 \(difference unavailable vs\. source\)/);

    const ytLine = formatYoutubeCandidateTitle({ title: 'Get Lucky', channel: 'Daft Punk - Topic', durationSec: 224, isArtTrack: true, displayDelta: '+6.0s vs. iTunes entry' }, 0);
    assert.equal(ytLine, '#01: [Art Track] Get Lucky - Daft Punk - Topic - 3:44 (+6.0s vs. iTunes entry)');
  });
});
