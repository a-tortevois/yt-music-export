const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readdir, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');

const { runFileBatch } = require('../src/core/batch/fileBatch');
const { createJobQueue } = require('../src/core/jobQueue');
const { createPrefetcher } = require('../src/core/prefetch');
const { log, replay, runInBackground } = require('../src/helpers/logger');
const { execCommand } = require('../src/helpers/processHelper');
const { PromptCancelledError } = require('../src/models/errors');
const { itunesService } = require('../src/services/itunesService');

const FILE_SEC = 3;
const ids = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4'];
let root;
let fixture;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'yt-background-'));
  fixture = path.join(root, 'source.m4a');
  await execCommand('ffmpeg', ['-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${FILE_SEC}`, '-c:a', 'aac', fixture]);
});
after(() => rm(root, { recursive: true, force: true }));

const nextTurns = () => new Promise((resolve) => setTimeout(resolve, 30));

const createGate = () => {
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

/**
 * Run a file of YouTube videos, kept with their original metadata unless `adapter` says otherwise.
 * `events` records the menus and downloads in order.
 */
const createRun = async ({ videos = ids.slice(0, 2), adapter = {}, announcedSec = FILE_SEC, entry = null, onDownload = async () => {}, options = {} }) => {
  const outputDir = await mkdtemp(path.join(root, 'out-'));
  const events = [];
  const titleOf = (id) => `Song ${id.at(-1)}`;
  const promptAdapter = {
    async selectItunesMatch({ rankedCandidates }) {
      events.push('menu');
      return entry ? { action: 'select', item: rankedCandidates[0].result } : { action: 'keep_original' };
    },
    async handleDurationMismatch({ isDownloaded }) {
      events.push(isDownloaded ? 'asked after' : 'asked before');
      return 'continue';
    },
    ...adapter,
  };
  const ytdlSvc = {
    parseYoutubeVideoUrl: (id) => ({ videoId: id, canonicalUrl: id }),
    async probeVideoMetadata(videoId) {
      const durationSec = announcedSec;
      return { videoId, durationSec, durationMs: durationSec ? durationSec * 1000 : undefined, merged: { title: titleOf(videoId), artist: 'A', warnings: [] }, oembed: {}, ytDlp: {} };
    },
    async downloadAudioFromVideoId(id, { workDir }) {
      events.push(`download ${id.at(-1)}`);
      await onDownload(id);
      const filePath = path.join(workDir, 'audio.m4a');
      await copyFile(fixture, filePath);
      return { filePath, ytDlpMetadata: { isArtTrack: true } };
    },
  };
  const itunesSvc = {
    searchForItem: async () => (entry ? [{ title: 'Song', artist: 'A', source: 'itunes', ...entry }] : []),
    rankCandidates: (...args) => itunesService.rankCandidates(...args),
  };
  const requestOptions = { outputDir, video: false, videoOnly: false, auto: false, overrides: { artist: '', title: '', album: '' }, ...options };
  const run = (extra = {}) =>
    runFileBatch(
      { file: 'f.txt', lines: videos.map((id, i) => ({ line: i + 1, raw: `youtube:${id}` })), totalLines: videos.length, options: { ...requestOptions, ...extra } },
      { promptAdapter, cacheRoot: path.join(root, 'cache'), services: { itunesSvc, ytdlSvc, spotifySvc: { hasCredentials: () => false } } },
    );
  return { run, events, outputDir };
};

describe('background downloads', () => {
  it('opens the next menu before the first download ends, and keeps the file order', async () => {
    const gate = createGate();
    let menus = 0;
    const { run } = await createRun({
      adapter: {
        async selectItunesMatch() {
          menus += 1;
          if (menus === 2) {
            gate.open();
          }
          return { action: 'keep_original' };
        },
      },
      // The first download only ends once the second menu is open.
      onDownload: (id) => (id === ids[0] ? gate.opened.then(nextTurns) : Promise.resolve()),
    });
    const report = await run();
    assert.deepEqual(
      report.tracks.map((t) => [t.index, t.status, t.selectedMetadata.title]),
      [
        [1, 'succeeded', 'Song 1'],
        [2, 'succeeded', 'Song 2'],
      ],
    );
  });

  it('respects --jobs', async () => {
    let active = 0;
    let highest = 0;
    const { run } = await createRun({
      videos: ids,
      options: { jobs: 2 },
      async onDownload() {
        active += 1;
        highest = Math.max(highest, active);
        await nextTurns();
        active -= 1;
      },
    });
    assert.equal((await run()).summary.succeeded.length, 4);
    assert.equal(highest, 2);
  });

  it('exports the tracks already decided when a menu is cancelled', async () => {
    let menus = 0;
    const { run } = await createRun({
      videos: ids,
      adapter: {
        async selectItunesMatch() {
          menus += 1;
          if (menus === 3) {
            throw new PromptCancelledError();
          }
          return { action: 'keep_original' };
        },
      },
      onDownload: nextTurns,
    });
    const report = await run();
    assert.equal(report.cancelled, true);
    assert.deepEqual(
      report.tracks.map((t) => t.status),
      ['succeeded', 'succeeded', 'skipped', 'skipped'],
    );
  });

  it('asks about a background track only between the menus of the others', async () => {
    const downloaded = createGate();
    let menus = 0;
    let isMenuOpen = false;
    let questions = 0;
    const { run } = await createRun({
      announcedSec: null,
      entry: { durationMs: 60_000 },
      adapter: {
        async selectItunesMatch({ rankedCandidates }) {
          menus += 1;
          isMenuOpen = true;
          if (menus === 2) {
            // Leave the first track time to need an answer while this menu is open.
            await downloaded.opened;
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          isMenuOpen = false;
          return { action: 'select', item: rankedCandidates[0].result };
        },
        async handleDurationMismatch({ isDownloaded }) {
          assert.equal(isDownloaded, true);
          assert.equal(isMenuOpen, false);
          questions += 1;
          return 'continue';
        },
      },
      onDownload: async () => downloaded.open(),
    });
    assert.equal((await run()).summary.succeeded.length, 2);
    assert.equal(questions, 2);
  });
});

describe('duration mismatch questions', () => {
  const questionsFor = async (announcedSec, entrySec, extra = {}) => {
    const { run, events } = await createRun({ videos: ids.slice(0, 1), announcedSec, entry: { durationMs: entrySec * 1000 }, ...extra });
    const report = await run();
    return { asked: events.filter((event) => event.startsWith('asked')), events, track: report.tracks[0] };
  };

  it('asks once, before the download, when ffprobe confirms the announced duration', async () => {
    const { events, track } = await questionsFor(FILE_SEC, 60);
    assert.deepEqual(events, ['menu', 'asked before', 'download 1']);
    assert.equal(track.warnings.filter((w) => w.startsWith('Post-download')).length, 1);
  });

  it('asks after the download about anything new', async () => {
    assert.deepEqual((await questionsFor(null, 60)).asked, ['asked after'], 'unknown duration');
    assert.deepEqual((await questionsFor(4.5, 4.5)).asked, ['asked after'], 'mismatch not announced');
    assert.deepEqual((await questionsFor(10, 60)).asked, ['asked before', 'asked after'], 'not the accepted duration');
  });

  it('starts above 1 second', async () => {
    assert.deepEqual((await questionsFor(FILE_SEC, 4)).asked, []);
    assert.deepEqual((await questionsFor(FILE_SEC, 4.2)).asked, ['asked before']);
  });

  it('keeps the file when that question is cancelled, but not when another video was wanted', async () => {
    const cancel = async () => {
      throw new PromptCancelledError();
    };
    const kept = await questionsFor(null, 60, { adapter: { handleDurationMismatch: cancel } });
    assert.equal(kept.track.status, 'succeeded');
    const refused = await questionsFor(null, 60, { adapter: { handleDurationMismatch: async () => 'reselect_video', selectYoutubeCandidate: cancel } });
    assert.deepEqual([refused.track.status, refused.track.reason], ['skipped', 'Cancelled by user']);
  });
});

describe('resuming a file', () => {
  it('skips exported tracks without asking or searching again, unless forced or deleted', async () => {
    const { run, events, outputDir } = await createRun({});
    assert.equal((await run()).summary.succeeded.length, 2);
    events.length = 0;

    const again = await run();
    assert.deepEqual(events, []);
    assert.deepEqual([again.fileSummary.alreadyExported, again.tracks[1].selectedMetadata.title], [2, 'Song 2']);

    await rm(path.join(outputDir, 'raw', 'A - Song 1.m4a'));
    assert.deepEqual(
      (await run()).tracks.map((t) => t.status),
      ['succeeded', 'skipped'],
    );
    assert.equal((await run({ force: true })).summary.succeeded.length, 2);
    assert.equal((await readdir(outputDir)).includes('.yt-music-export.json.tmp'), false);
  });
});

describe('job queue', () => {
  it('goes on after a failing job', async () => {
    const queue = createJobQueue(1);
    const failing = queue.add(async () => {
      throw new Error('boom');
    });
    const next = queue.add(async () => 'done');
    await assert.rejects(failing, /boom/);
    assert.equal(await next, 'done');
    await queue.whenFree();
    assert.deepEqual(queue.counts(), { running: 0, queued: 0 });
  });
});

describe('prefetch', () => {
  const options = { videoOnly: false, overrides: { artist: '', title: '', album: '' } };
  const request = { provider: 'apple', resourceType: 'track', resourceId: '1', storefront: 'US', options };
  const createServices = ({ failures = 0 } = {}) => {
    const calls = [];
    let remaining = failures;
    return {
      calls,
      itunesSvc: {
        async lookupResource(id) {
          calls.push(`lookup ${id}`);
          log(`looking up ${id}`);
          if (remaining > 0) {
            remaining -= 1;
            throw new Error('offline');
          }
          return { tracks: [{ title: 'T', artist: 'A', sourceId: id, source: 'itunes', durationMs: 1000 }] };
        },
      },
      spotifySvc: {},
      ytdlSvc: {
        async searchYoutubeCandidates({ title, referenceLabel }) {
          calls.push(`search ${title} ${referenceLabel}`);
          return [];
        },
      },
    };
  };
  const lookup = (services) => services.itunesSvc.lookupResource('1', { resourceType: 'track', country: 'US' });

  it('serves each prepared result once, with its messages', async () => {
    const raw = createServices();
    const { prepare, services } = createPrefetcher(raw);
    prepare([{ request }]);
    prepare([{ request }]);
    await nextTurns();
    assert.deepEqual(raw.calls, ['lookup 1', 'search T iTunes entry']);

    const buffer = [];
    await runInBackground(buffer, () => lookup(services));
    assert.equal(raw.calls.length, 2);
    assert.deepEqual(buffer[0].args, ['looking up 1']);
    await lookup(services);
    assert.equal(raw.calls.length, 3);
  });

  it('forgets a failure and lets the normal call run', async () => {
    const raw = createServices({ failures: 1 });
    const { prepare, services } = createPrefetcher(raw);
    prepare([{ request }]);
    assert.equal((await lookup(services)).tracks.length, 1);
    assert.deepEqual(raw.calls, ['lookup 1', 'lookup 1']);
  });

  it('prepares 3 tracks at most', async () => {
    const raw = createServices();
    createPrefetcher(raw).prepare(['1', '2', '3', '4'].map((resourceId) => ({ request: { ...request, resourceId } })));
    await nextTurns();
    assert.equal(raw.calls.filter((call) => call.startsWith('lookup')).length, 3);
  });
});

describe('logger', () => {
  it('keeps background messages until they are replayed', (t) => {
    const print = t.mock.method(console, 'log', () => {});
    const buffer = [];
    runInBackground(buffer, () => log('hidden'));
    assert.equal(print.mock.callCount(), 0);
    replay(buffer);
    assert.deepEqual(print.mock.calls[0].arguments, ['hidden']);
  });
});
