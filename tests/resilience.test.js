const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const prompts = require('prompts');

const { createCliPromptAdapter } = require('../src/cli/prompts');
const { runFileBatch } = require('../src/core/batch/fileBatch');
const { resolveTrackEnrichment, runPipeline } = require('../src/core/pipeline');
const { removeStaleWorkspaces, removeWorkspace } = require('../src/helpers/fsHelper');
const { fetchWithRetry } = require('../src/helpers/networkHelper');
const { PromptCancelledError } = require('../src/models/errors');
const { itunesService } = require('../src/services/itunesService');
const { spotifyService } = require('../src/services/spotifyService');
const { ytdlService } = require('../src/services/youtubeDownloadService');

const options = { outputDir: 'D:\\Music', video: false, videoOnly: false, auto: false, overrides: { artist: '', title: '', album: '' } };
const track = (id) => ({ title: `Song ${id}`, artist: 'A', source: 'spotify', sourceId: id });
const spotifySvc = {
  hasCredentials: () => true,
  async init() {},
  getAlbumByUrlOrId: async () => ({ name: 'Album', artist: 'A', tracks: [track('t1'), track('t2'), track('t3')] }),
  getTrackByUrlOrId: async (id) => track(id),
};
const itunesSvc = { searchForItem: async () => [], rankCandidates: (...args) => itunesService.rankCandidates(...args) };

describe('cancelling a prompt', () => {
  /** Skips the first track, cancels on the second. */
  const createAdapter = () => {
    const adapter = {
      calls: 0,
      async selectItunesMatch() {
        adapter.calls += 1;
        if (adapter.calls === 2) {
          throw new PromptCancelledError();
        }
        return { action: 'skip_track' };
      },
    };
    return adapter;
  };

  it('stops an album and still reports every track', async () => {
    const promptAdapter = createAdapter();
    const report = await runPipeline({ provider: 'spotify', resourceType: 'album', resourceId: 'x', options }, { promptAdapter, services: { spotifySvc, itunesSvc } });
    assert.equal(promptAdapter.calls, 2);
    assert.equal(report.cancelled, true);
    assert.deepEqual(
      report.tracks.map((t) => [t.status, t.reason]),
      [
        ['skipped', 'Skipped at metadata enrichment step.'],
        ['skipped', 'Cancelled by user'],
        ['skipped', 'Cancelled by user'],
      ],
    );
  });

  it('stops the following lines of a file batch', async () => {
    const promptAdapter = createAdapter();
    const lines = ['spotify:track:t7', 'spotify:track:t8', 'spotify:track:t9'].map((raw, i) => ({ line: i + 1, raw }));
    const report = await runFileBatch({ file: 'f.txt', lines, totalLines: 3, options }, { promptAdapter, services: { spotifySvc, itunesSvc } });
    assert.equal(promptAdapter.calls, 2);
    assert.equal(report.cancelled, true);
    assert.deepEqual(
      report.tracks.map((t) => t.reason),
      ['Skipped at metadata enrichment step.', 'Cancelled by user', 'Cancelled by user'],
    );
  });

  it('is raised by the CLI prompts', async () => {
    prompts.inject([new Error('ctrl+c')]);
    await assert.rejects(createCliPromptAdapter().selectYoutubeCandidate({ candidates: [], error: null }), PromptCancelledError);
  });

  it('requires a prompt adapter without --auto', async () => {
    await assert.rejects(runPipeline({ provider: 'spotify', resourceType: 'track', resourceId: 'x', options }), /promptAdapter is required/);
  });
});

describe('manual album URL in the iTunes menu', () => {
  it('honours every action of the second menu without searching again', async () => {
    const albumTracks = [
      { title: 'Song 1', artist: 'A', source: 'itunes' },
      { title: 'Song 2', artist: 'A', source: 'itunes' },
    ];
    const run = async (secondAnswer) => {
      const menus = [];
      let searches = 0;
      const result = await resolveTrackEnrichment({
        sourceMeta: track('1'),
        overrides: options.overrides,
        auto: false,
        spotifySvc,
        itunesSvc: {
          ...itunesSvc,
          async searchForItem() {
            searches += 1;
            return [];
          },
          lookupResource: async () => ({ tracks: albumTracks }),
        },
        promptAdapter: {
          async selectItunesMatch({ rankedCandidates }) {
            menus.push(rankedCandidates.map((c) => c.result.title));
            return menus.length === 1 ? { action: 'manual_url', urlOrId: '123' } : secondAnswer;
          },
        },
      });
      assert.deepEqual(menus, [[], ['Song 1', 'Song 2']]);
      assert.equal(searches, 1);
      return result;
    };
    const kept = await run({ action: 'keep_original' });
    assert.deepEqual([kept.skipped, kept.itunesMatched, kept.enrichedMeta.source], [false, false, 'spotify']);
    const selected = await run({ action: 'select', item: albumTracks[0] });
    assert.deepEqual([selected.itunesMatched, selected.matchScore], [true, 100]);
  });
});

describe('Spotify playlists and search', () => {
  const entry = { type: 'track', id: 'abc', name: 'T', artists: [{ name: 'A' }] };
  const mockApi = (t, body) => {
    t.mock.method(spotifyService, 'hasCredentials', () => true);
    t.mock.method(spotifyService, 'getAccessToken', async () => 'Bearer test');
    t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  };

  for (const [name, body] of Object.entries({
    'tracks/track': { name: 'P', tracks: { items: [{ track: entry }] } },
    'items/item': { name: 'P', items: { items: [{ item: entry }] } },
  })) {
    it(`reads playlists using the ${name} field names`, async (t) => {
      mockApi(t, body);
      const playlist = await spotifyService.getPlaylistByUrlOrId('37i9dQZF1DXcBWIGoYBM5M');
      assert.deepEqual([playlist.source, playlist.tracks.length], ['api', 1]);
    });
  }

  it('uses the embed page when the API returns no contents', async (t) => {
    mockApi(t, { name: 'P' });
    t.mock.method(spotifyService, 'fetchPlaylistEmbedFallback', async () => 'embed');
    assert.equal(await spotifyService.getPlaylistByUrlOrId('37i9dQZF1DXcBWIGoYBM5M'), 'embed');
  });

  it('searches 25 results, then 10 when Spotify rejects the limit', async (t) => {
    mockApi(t, {});
    const limits = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      const limit = Number(new URL(url).searchParams.get('limit'));
      limits.push(limit);
      return limit > 10 ? new Response('Invalid limit', { status: 400 }) : Response.json({ tracks: { items: [entry] } });
    });
    assert.equal((await spotifyService.searchForItem({ track: 'T' })).length, 1);
    assert.deepEqual(limits, [25, 10]);
  });

  it('fails on an empty playlist instead of reporting success', async () => {
    const empty = { ...spotifySvc, getPlaylistByUrlOrId: async () => ({ name: 'P', tracks: [] }) };
    await assert.rejects(runPipeline({ provider: 'spotify', resourceType: 'playlist', resourceId: 'x', options: { ...options, auto: true } }, { services: { spotifySvc: empty } }), /No tracks found in this playlist/);
  });
});

describe('fetchWithRetry', () => {
  /** Answer with each item in turn (a status, a Response or an Error) and record the waits. */
  const mockFetch = (t, answers) => {
    const delays = [];
    t.mock.method(globalThis, 'fetch', async () => {
      const answer = answers.shift();
      if (answer instanceof Error) {
        throw answer;
      }
      return typeof answer === 'number' ? new Response('', { status: answer }) : answer;
    });
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
      delays.push(ms);
      queueMicrotask(fn);
    });
    return delays;
  };
  const limited = (seconds) => new Response('', { status: 429, headers: { 'Retry-After': String(seconds) } });

  it('retries rate limits, server and transport errors, honouring Retry-After', async (t) => {
    const delays = mockFetch(t, [limited(7), new TypeError('fetch failed'), 200]);
    assert.equal((await fetchWithRetry('u', {}, 'x')).status, 200);
    assert.deepEqual(delays, [7000, 3000]);
  });

  it('gives up after 2 retries, and at once when the wait is too long or the error is final', async (t) => {
    const delays = mockFetch(t, [503, 503, 503, limited(3600), 404]);
    assert.equal((await fetchWithRetry('u', {}, 'x')).status, 503);
    assert.equal(delays.length, 2);
    assert.equal((await fetchWithRetry('u', {}, 'x')).status, 429);
    assert.equal((await fetchWithRetry('u', {}, 'x')).status, 404);
    assert.equal(delays.length, 2);
  });

  it('treats 403 as a rate limit for iTunes', async (t) => {
    const delays = mockFetch(t, [403, Response.json({ results: [] })]);
    assert.deepEqual(await itunesService.searchForItem({ track: 'T' }), []);
    assert.equal(delays.length, 1);
  });
});

describe('YouTube metadata and downloads', () => {
  it('does not split a track name with a dash on a Topic channel', () => {
    const parsed = ytdlService.parseTitleAndAuthor('Here Comes The Sun - Remastered 2009', 'The Beatles - Topic');
    assert.deepEqual([parsed.artist, parsed.title], ['The Beatles', 'Here Comes The Sun - Remastered 2009']);
  });

  it('prefers yt-dlp data for an Art Track', () => {
    const merged = ytdlService.mergeMetadata({}, { artist: 'Release', title: 'Song' }, { artist: 'Real Artist', title: 'Song', isArtTrack: true });
    assert.equal(merged.artist, 'Real Artist');
  });

  it('uses short file names whatever the title', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-name-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    t.mock.method(ytdlService, 'runYtDlp', async (args) => {
      const output = args[args.indexOf('-o') + 1];
      assert.equal(output, path.join(dir, 'audio.%(ext)s'));
      await fs.writeFile(path.join(dir, 'audio.webm'), 'x');
      await fs.writeFile(path.join(dir, 'audio.info.json'), JSON.stringify({ format_id: '251', track: 'T' }));
    });
    const result = await ytdlService.downloadAudioFromVideoId('iGd8YFtWvEE', { workDir: dir });
    assert.deepEqual([result.filePath, result.sourceFormatId], [path.join(dir, 'audio.webm'), '251']);
  });
});

describe('temporary folders', () => {
  it('only warns when a folder cannot be removed', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    await removeWorkspace('invalid\0path');
    assert.match(warn.mock.calls[0].arguments[0], /Could not remove temporary folder/);
  });

  it('removes only old track folders', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-stale-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    for (const name of ['track-old', 'track-new', 'other']) {
      await fs.mkdir(path.join(dir, name));
    }
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, 'track-old'), twoDaysAgo, twoDaysAgo);
    await fs.utimes(path.join(dir, 'other'), twoDaysAgo, twoDaysAgo);
    await removeStaleWorkspaces(dir);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['other', 'track-new']);
    await removeStaleWorkspaces(path.join(dir, 'missing'));
  });
});
