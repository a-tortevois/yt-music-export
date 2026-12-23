const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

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
