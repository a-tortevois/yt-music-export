const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readdir, rename, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { EXPORT_HISTORY_FILENAME } = require('../src/config');
const { openExportHistory } = require('../src/core/exportHistory');
const { resolveTrackEnrichment } = require('../src/core/pipeline');
const { itunesService } = require('../src/services/itunesService');
const { spotifyService } = require('../src/services/spotifyService');

const audio = { video: false, videoOnly: false };

describe('export history', () => {
  const setup = async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yt-history-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const at = (...parts) => path.join(dir, ...parts);
    await mkdir(at('raw'));
    await mkdir(at('320k'));
    return { dir, at };
  };

  it('finds a track saved by an earlier run, in the same mode only', async (t) => {
    const { dir, at } = await setup(t);
    const files = [at('raw', 'S.m4a'), at('320k', 'S.m4a')];
    await Promise.all(files.map((file) => writeFile(file, 'x')));
    const history = await openExportHistory(dir, audio);
    await Promise.all(['youtube:1', 'youtube:2', 'youtube:3'].map((id) => history.record([id], { files, artist: 'A', title: 'S' })));

    const reopened = await openExportHistory(dir, audio);
    assert.equal((await reopened.find(['youtube:none', 'youtube:3'])).title, 'S');
    assert.equal(await (await openExportHistory(dir, { ...audio, video: true })).find(['youtube:1']), null);
  });

  it('follows files sorted by hand, and never counts one file for two', async (t) => {
    const { dir, at } = await setup(t);
    const files = [at('S.m4a'), at('S.320k.m4a')];
    await Promise.all(files.map((file) => writeFile(file, 'x')));
    const history = await openExportHistory(dir, audio);
    await history.record(['apple:1'], { files });
    await rename(files[0], at('raw', 'S.m4a'));
    await rename(files[1], at('320k', 'S.320k.m4a'));
    assert.ok(await history.find(['apple:1']));

    await writeFile(at('320k', 'T.m4a'), 'x');
    await history.record(['apple:2'], { files: [at('raw', 'T.m4a'), at('320k', 'T.m4a')] });
    assert.equal(await history.find(['apple:2']), null);
  });

  it('starts again from a damaged file and keeps a copy', async (t) => {
    const { dir, at } = await setup(t);
    t.mock.method(console, 'warn', () => {});
    for (const content of ['{ broken', '[]', '{"tracks":[]}']) {
      await writeFile(at(EXPORT_HISTORY_FILENAME), content);
      assert.equal(await (await openExportHistory(dir, audio)).find(['apple:1']), null);
    }
    assert.ok((await readdir(dir)).includes(`${EXPORT_HISTORY_FILENAME}.bak`));
  });
});

describe('cover from an Apple Music / Spotify URL or ID', () => {
  const run = async (t, answers) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const lookups = [];
    const found = (name, coverUrl) => async (id) => {
      lookups.push([name, id]);
      return coverUrl;
    };
    const result = await resolveTrackEnrichment({
      sourceMeta: { title: 'Bootleg', artist: 'A', source: 'youtube', sourceId: 'v' },
      overrides: { artist: '', title: '', album: '' },
      auto: false,
      itunesSvc: {
        searchForItem: async () => [],
        rankCandidates: () => [],
        isAppleMusicUrl: (input) => itunesService.isAppleMusicUrl(input),
        lookupResource: async (id) => ({ tracks: [{ title: 'Other', coverUrl: null }, { coverUrl: await found('apple', 'apple.jpg')(id) }] }),
      },
      spotifySvc: {
        hasCredentials: () => true,
        async init() {},
        isSpotifyResource: (...args) => spotifyService.isSpotifyResource(...args),
        getTrackByUrlOrId: async (id) => {
          spotifyService.parseSpotifyUrl(id, 'track');
          return { title: 'Other', coverUrl: await found('track', id.endsWith('nocover') ? null : 'track.jpg')(id) };
        },
        getAlbumByUrlOrId: async (id) => ({ tracks: [{ coverUrl: await found('album', 'album.jpg')(id) }] }),
      },
      promptAdapter: { selectItunesMatch: async () => answers.shift() },
    });
    return { result, lookups, warnings: warn.mock.calls.map((call) => call.arguments[0]) };
  };
  const cover = (urlOrId) => ({ action: 'cover_url', urlOrId });

  it('keeps the original tags and takes only the cover', async (t) => {
    for (const [input, expected] of [
      ['https://music.apple.com/fr/song/melody/1336612553', 'apple.jpg'],
      ['1336612553', 'apple.jpg'],
      ['https://open.spotify.com/track/2WdHjnrOlz8abkjlSEjMgC', 'track.jpg'],
      ['2WdHjnrOlz8abkjlSEjMgC', 'track.jpg'],
      ['spotify:album:1twfdonAF1DI9JgJNBzkQH', 'album.jpg'],
    ]) {
      const { result } = await run(t, [cover(input)]);
      assert.deepEqual([result.enrichedMeta.coverUrl, result.enrichedMeta.title, result.itunesMatched], [expected, 'Bootleg', false], input);
    }
  });

  it('returns to the menu when there is no cover', async (t) => {
    const { result, warnings } = await run(t, [cover(''), cover('https://example.com/x'), cover('spotify:track:nocover'), { action: 'keep_original' }]);
    assert.equal(result.enrichedMeta.coverUrl, null);
    assert.equal(warnings.length, 3);
  });
});
