const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { runFileBatch } = require('../src/core/batch/fileBatch');
const { toFfmpegMetadata } = require('../src/core/metadataMerge');
const { runPipeline } = require('../src/core/pipeline');
const { itunesService } = require('../src/services/itunesService');
const { spotifyService } = require('../src/services/spotifyService');

const options = (extra = {}) => ({ outputDir: 'D:\\Music', video: false, videoOnly: false, auto: true, overrides: { artist: '', title: '', album: '' }, ...extra });
const failingYtdl = {
  async searchYoutubeCandidates() {
    throw new Error('stop after enrichment');
  },
};

describe('candidate ranking', () => {
  it('reports the delta as candidate minus reference', () => {
    for (const service of [itunesService, spotifyService]) {
      const [ranked] = service.rankCandidates([{ durationMs: 224_000 }], 218_000, 'source');
      assert.equal(ranked.delta.displayText, '+6.0s vs. source [!]');
    }
  });

  it('prefers the pinned album edition within the same duration bucket only', () => {
    const results = [
      { collectionId: '1', album: 'Compilation', durationMs: 200_000 },
      { collectionId: '2', album: 'Original - Single', durationMs: 200_000 },
      { collectionId: '3', album: 'Original', durationMs: 260_000 },
    ];
    const order = (preference) => itunesService.rankCandidates(results, 200_000, 'source', preference).map((c) => c.result.collectionId);
    assert.deepEqual(order({ albumName: 'Original' }), ['2', '1', '3']);
    assert.deepEqual(order({ collectionId: '1', albumName: 'Original' }), ['1', '2', '3']);
  });
});

describe('album_artist tag', () => {
  it('is written only when the source provides it', () => {
    assert.equal(toFfmpegMetadata({ title: 'T', artist: 'A' }).album_artist, undefined);
    assert.equal(itunesService.cleanItunesItem({ trackName: 'T', artistName: 'A' }).albumArtist, 'A');
  });
});

describe('album batches', () => {
  it('keeps album order around unavailable Spotify entries and stays on one iTunes edition', async () => {
    const preferences = [];
    const report = await runPipeline(
      { provider: 'spotify', resourceType: 'album', resourceId: 'x', options: options() },
      {
        services: {
          spotifySvc: {
            hasCredentials: () => true,
            async init() {},
            async getAlbumByUrlOrId() {
              return {
                name: 'Album',
                artist: 'A',
                unavailableTracks: [{ index: 2, title: 'Gone', reason: 'local_file' }],
                tracks: [
                  { title: 'One', artist: 'A', source: 'spotify' },
                  { title: 'Three', artist: 'A', source: 'spotify' },
                ],
              };
            },
          },
          itunesSvc: {
            async searchForItem({ track }) {
              return [{ title: track, artist: 'A', collectionId: '42', source: 'itunes' }];
            },
            rankCandidates(results, _refMs, _label, preference) {
              preferences.push({ ...preference });
              return results.map((result) => ({ result }));
            },
          },
          ytdlSvc: failingYtdl,
        },
      },
    );

    assert.deepEqual(
      report.tracks.map((t) => [t.index, t.status]),
      [
        [1, 'failed'],
        [2, 'skipped'],
        [3, 'failed'],
      ],
    );
    assert.deepEqual(preferences, [{ albumName: 'Album' }, { albumName: 'Album', collectionId: '42' }]);
  });
});

describe('Apple Music input', () => {
  const request = { provider: 'apple', resourceType: 'track', resourceId: '123', storefront: 'FR', searchHint: 'some song', options: options() };

  it('falls back to a text search and keeps only the requested ID', async () => {
    const report = await runPipeline(request, {
      services: {
        itunesSvc: {
          async init() {},
          async lookupResource() {
            return { tracks: [] };
          },
          async searchForItem() {
            return [
              { title: 'Other', artist: 'A', sourceId: '999', source: 'itunes' },
              { title: 'Some Song', artist: 'A', sourceId: '123', source: 'itunes' },
            ];
          },
        },
        ytdlSvc: failingYtdl,
      },
    });
    assert.equal(report.tracks[0].selectedMetadata.sourceId, '123');
  });

  it('never substitutes another track in --auto mode', async () => {
    const itunesSvc = {
      async init() {},
      async lookupResource() {
        return { tracks: [{ title: 'Other', sourceId: '999' }] };
      },
      async searchForItem() {
        return [];
      },
    };
    await assert.rejects(runPipeline(request, { services: { itunesSvc } }), /No Apple Music \/ iTunes tracks found/);
  });
});

describe('file batch', () => {
  const lines = (...raws) => raws.map((raw, i) => ({ line: i + 1, raw }));
  const track = (id, title) => ({ title, artist: 'A', source: 'spotify', sourceId: id });
  const itunesSvc = {
    async init() {},
    async searchForItem({ track: title }) {
      return [{ title, artist: 'A', source: 'itunes' }];
    },
    rankCandidates: (results) => results.map((result) => ({ result })),
  };
  const spotifySvc = {
    hasCredentials: () => true,
    async init() {},
    async getAlbumByUrlOrId(id) {
      if (id === 'broken00000000000000000') {
        throw new Error('Network error while contacting Spotify');
      }
      return { name: 'Album', artist: 'A', tracks: [track('t1', 'One'), track('t2', 'Two')] };
    },
    async getPlaylistByUrlOrId() {
      return { name: 'List', tracks: [track('t2', 'Two'), track('t3', 'Three')] };
    },
    async getTrackByUrlOrId(id) {
      return track(id, 'Single');
    },
  };
  const run = (raws, { spotify = spotifySvc, ...extra } = {}, promptAdapter) =>
    runFileBatch({ file: 'mix.txt', lines: lines(...raws), totalLines: raws.length + 1, options: options(extra) }, { promptAdapter, services: { itunesSvc, spotifySvc: spotify, ytdlSvc: failingYtdl } });
  const outcome = (report) => report.tracks.map((t) => [t.index, t.input.line, t.selectedMetadata?.title ?? null, t.status]);

  it('keeps file order, dedups tracks and isolates a failing line', async () => {
    const report = await run(['spotify:album:album000000000000000', 'garbage here', 'spotify:album:broken00000000000000000', 'spotify:playlist:list0000000000000000', 'spotify:track:t1', 'spotify:album:album000000000000000']);

    assert.deepEqual(outcome(report), [
      [1, 1, 'One', 'failed'],
      [2, 1, 'Two', 'failed'],
      [3, 2, null, 'failed'],
      [4, 3, null, 'failed'],
      [5, 4, 'Two', 'skipped'],
      [6, 4, 'Three', 'failed'],
      [7, 5, 'Single', 'skipped'],
      [8, 6, null, 'skipped'],
    ]);
    assert.deepEqual(
      report.tracks.filter((t) => t.status === 'skipped').map((t) => t.reason),
      ['duplicate_of_line_1', 'duplicate_of_line_1', 'duplicate_of_line_1'],
    );
    assert.equal(report.tracks[3].reason, 'Network error while contacting Spotify');
    assert.deepEqual(report.tracks[1].input, {
      mode: 'file',
      file: 'mix.txt',
      line: 1,
      raw: 'spotify:album:album000000000000000',
      provider: 'spotify',
      resourceType: 'album',
      resourceId: 'album000000000000000',
      trackId: 't2',
      positionInResource: 2,
    });
    assert.deepEqual([report.fileSummary.linesRead, report.fileSummary.ignored, report.fileSummary.invalid, report.fileSummary.duplicate], [7, 1, 1, 1]);
    assert.deepEqual(report.fileSummary.breakdown, { 'spotify album': 3, 'spotify playlist': 1, 'spotify track': 1 });
  });

  it('runs a mixed-provider file in file order with album tracks contiguous', async () => {
    const report = await runFileBatch(
      { file: 'mix.txt', lines: lines('youtube:iGd8YFtWvEE', 'spotify:track:t9', 'spotify:album:album000000000000000', 'apple:track:123'), totalLines: 4, options: options() },
      {
        services: {
          spotifySvc,
          itunesSvc: {
            ...itunesSvc,
            async lookupResource() {
              return { tracks: [{ title: 'Apple', artist: 'A', sourceId: '123', source: 'itunes' }] };
            },
          },
          ytdlSvc: {
            ...failingYtdl,
            async probeVideoMetadata(videoId) {
              return { videoId, merged: { title: 'Video', artist: 'A', warnings: [] }, oembed: {}, ytDlp: {} };
            },
            parseYoutubeVideoUrl: (id) => ({ videoId: id, canonicalUrl: id }),
            async downloadAudioFromVideoId() {
              throw new Error('stop at download');
            },
          },
        },
      },
    );
    assert.deepEqual(
      report.tracks.map((t) => [t.input.line, t.selectedMetadata?.title]),
      [
        [1, 'Video'],
        [2, 'Single'],
        [3, 'One'],
        [3, 'Two'],
        [4, 'Apple'],
      ],
    );
  });

  it('fails only Spotify albums without credentials', async () => {
    const report = await run(['spotify:album:album000000000000000', 'spotify:track:t9'], { spotify: { ...spotifySvc, hasCredentials: () => false } });
    assert.match(report.tracks[0].reason, /^spotify_credentials_missing/);
    assert.equal(report.tracks[1].selectedMetadata.title, 'Single');
  });

  it('asks once about invalid lines, and only without --auto', async () => {
    let asked = 0;
    const adapter = {
      async confirmInvalidLines() {
        asked += 1;
        return false;
      },
    };
    await run(['garbage here', 'spotify:track:t9'], {}, adapter);
    assert.equal(asked, 0);
    await assert.rejects(run(['garbage here', 'also garbage', 'spotify:track:t9'], { auto: false }, adapter), /Batch cancelled/);
    assert.equal(asked, 1);
  });

  it('prompts for every expanded track without --auto', async () => {
    let prompted = 0;
    const adapter = {
      async selectItunesMatch() {
        prompted += 1;
        return { action: 'skip_track' };
      },
    };
    await run(['spotify:album:album000000000000000', 'spotify:track:t9'], { auto: false }, adapter);
    assert.equal(prompted, 3);
  });

  it('applies --video and --videoOnly to every track', async () => {
    for (const mode of ['video', 'videoOnly']) {
      const downloads = [];
      const ytdlSvc = {
        async searchYoutubeCandidates() {
          return [{ id: 'iGd8YFtWvEE', url: 'u' }];
        },
        async downloadVideoFromVideoId() {
          downloads.push(mode);
          throw new Error('stop at download');
        },
      };
      await runFileBatch({ file: 'mix.txt', lines: lines('spotify:album:album000000000000000', 'spotify:track:t9'), totalLines: 2, options: options({ [mode]: true }) }, { services: { itunesSvc, spotifySvc, ytdlSvc } });
      assert.equal(downloads.length, 3);
    }
  });
});
