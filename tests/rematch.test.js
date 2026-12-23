const assert = require('node:assert/strict');
const { copyFile, mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { runPipeline } = require('../src/core/pipeline');
const { execCommand } = require('../src/helpers/processHelper');
const { itunesService } = require('../src/services/itunesService');

// The video lasts 2s: the "Long" entry mismatches it, the "Short" one matches it.
const entries = [
  { title: 'Song (Long)', artist: 'A', durationMs: 10_000, sourceId: '1', source: 'itunes' },
  { title: 'Song (Short)', artist: 'A', durationMs: 2_000, sourceId: '2', source: 'itunes' },
];

const runScenario = async ({ auto = false, onRematch }) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rematch-'));
  try {
    const fixture = path.join(tmpRoot, 'source.m4a');
    await execCommand('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', fixture]);

    const calls = { downloads: 0, mismatches: 0, firstChoiceOfRematch: null };
    const promptAdapter = {
      async selectItunesMatch({ rankedCandidates, allowBack }) {
        if (!allowBack) {
          return { action: 'select', item: entries[0] };
        }
        calls.firstChoiceOfRematch = rankedCandidates[0].result.title;
        return onRematch(rankedCandidates);
      },
      async selectYoutubeCandidate({ candidates }) {
        return { action: 'select', candidate: candidates[0] };
      },
      async handleDurationMismatch({ canRematch, isDownloaded }) {
        assert.deepEqual([canRematch, isDownloaded, calls.downloads], [true, false, 0]);
        calls.mismatches += 1;
        return calls.mismatches === 1 ? 'rematch' : 'continue';
      },
    };

    const report = await runPipeline(
      { provider: 'spotify', resourceType: 'track', resourceId: 'x', options: { outputDir: path.join(tmpRoot, 'out'), video: false, videoOnly: false, auto, overrides: { artist: '', title: '', album: '' } } },
      {
        promptAdapter,
        cacheRoot: path.join(tmpRoot, 'cache'),
        services: {
          spotifySvc: {
            hasCredentials: () => false,
            async init() {},
            async getTrackByUrlOrId() {
              return { title: 'Song', artist: 'A', source: 'spotify' };
            },
          },
          itunesSvc: {
            async searchForItem() {
              return entries;
            },
            rankCandidates: (...args) => itunesService.rankCandidates(...args),
          },
          ytdlSvc: {
            async searchYoutubeCandidates() {
              return [{ id: 'iGd8YFtWvEE', url: 'u', durationSec: 2 }];
            },
            async downloadAudioFromVideoId(_url, { workDir }) {
              calls.downloads += 1;
              const filePath = path.join(workDir, 'dl.m4a');
              await copyFile(fixture, filePath);
              return { filePath, ytDlpMetadata: { isArtTrack: true } };
            },
          },
        },
      },
    );
    return { track: report.tracks[0], calls };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
};

describe('iTunes re-match on a duration mismatch', () => {
  it('settles the mismatch before the only download', async () => {
    const { track, calls } = await runScenario({ onRematch: (ranked) => ({ action: 'select', item: ranked[0].result }) });

    assert.equal(track.status, 'succeeded');
    assert.equal(calls.firstChoiceOfRematch, 'Song (Short)');
    assert.equal(calls.downloads, 1);
    assert.equal(calls.mismatches, 1);
    assert.equal(track.selectedMetadata.title, 'Song (Short)');
    assert.equal(track.durationCheck.delta.isMismatch, false);
    assert.match(path.basename(track.producedFiles.audioFile), /^A - Song \(Short\)/);
  });

  it('keeps the current entry on back', async () => {
    const { track, calls } = await runScenario({ onRematch: () => ({ action: 'back' }) });

    assert.equal(calls.mismatches, 2);
    assert.equal(track.selectedMetadata.title, 'Song (Long)');
    assert.equal(track.warnings.filter((w) => w.startsWith('Post-download')).length, 1);
  });

  it('only warns with --auto', async () => {
    const { track, calls } = await runScenario({ auto: true, onRematch: () => assert.fail('must not re-match') });

    assert.equal(calls.mismatches, 0);
    assert.equal(track.status, 'succeeded');
  });
});
