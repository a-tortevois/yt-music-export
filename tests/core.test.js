const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildOutputStem, mergeTrackMetadata, toFfmpegMetadata } = require('../src/core/metadataMerge');
const { resolveYoutubeCandidate, runPipeline } = require('../src/core/pipeline');

describe('core/metadataMerge', () => {
  it('applies edition-specific fields from selected iTunes entry and fills non-conflicting fields from original source', () => {
    const merged = mergeTrackMetadata(
      {
        title: 'Get Lucky',
        artist: 'Daft Punk',
        album: 'Random Access Memories',
        releaseYear: 2013,
        durationMs: 248_000,
        genre: 'Electronic',
        source: 'itunes',
        sourceId: '617154366',
      },
      {
        title: 'Get Lucky (Album)',
        artist: 'Daft Punk',
        album: 'Random Access Memories',
        isrc: 'USQX91300108',
        allArtists: ['Daft Punk', 'Pharrell Williams'],
        trackNumber: 8,
        trackCount: 13,
        source: 'spotify',
      },
      { artist: '', title: '', album: '' },
    );

    assert.equal(merged.title, 'Get Lucky');
    assert.equal(merged.isrc, 'USQX91300108');
    assert.deepEqual(merged.allArtists, ['Daft Punk', 'Pharrell Williams']);
    assert.equal(merged.trackNumber, 8);
    assert.equal(merged.genre, 'Electronic');
  });

  it('does not copy conflicting edition track/disc numbers when albums differ, and never invents 1/1 in ffmpeg tags', () => {
    const merged = mergeTrackMetadata(
      { title: 'Track', artist: 'Artist', album: 'Greatest Hits', source: 'itunes' },
      { title: 'Track', artist: 'Artist', album: 'Original Album', trackNumber: 4, discNumber: 1, source: 'spotify' },
    );
    assert.equal(merged.trackNumber, undefined);
    assert.equal(merged.discNumber, undefined);

    const tags = toFfmpegMetadata(merged);
    assert.equal(tags.track, undefined);
    assert.equal(tags.disc, undefined);
    assert.equal(buildOutputStem(merged), 'Artist - Track');
  });
});

describe('core/pipeline YouTube Spotify-ISRC fallback & batch resilience', () => {
  it('supports interactive Spotify ISRC fallback inside Step 6 without overwriting iTunes TrackMetadata', async () => {
    let ytSearchCalls = 0;
    const promptAdapter = {
      async selectYoutubeCandidate({ candidates }) {
        if (ytSearchCalls === 1) {
          return { action: 'spotify_isrc_fallback' };
        }
        return { action: 'select', candidate: candidates[0] };
      },
      async selectSpotifyTrack({ rankedCandidates }) {
        assert.equal(rankedCandidates[0].delta.referenceLabel, 'iTunes entry');
        return { action: 'select', item: rankedCandidates[0].result };
      },
      async promptRefineQuery(q) {
        return q;
      },
    };

    const ytdlMock = {
      async searchYoutubeCandidates(query) {
        ytSearchCalls += 1;
        if (ytSearchCalls === 1) {
          assert.equal(query.isrc, '');
          return [{ id: 'vid1', url: 'https://www.youtube.com/watch?v=vid1', title: 'Cover', channel: 'Other', durationSec: 200, isArtTrack: false }];
        }
        assert.equal(query.isrc, 'USQX91300108');
        return [{ id: 'art1', url: 'https://www.youtube.com/watch?v=art1', title: 'Get Lucky', channel: 'Daft Punk - Topic', durationSec: 248, isArtTrack: true }];
      },
    };

    const spotifyMock = {
      hasCredentials: () => true,
      async init() {},
      async searchForItem() {
        return [{ title: 'Get Lucky', artist: 'Daft Punk', durationMs: 248_000, isrc: 'USQX91300108', allArtists: ['Daft Punk', 'Pharrell Williams'], source: 'spotify' }];
      },
      rankCandidates(results, refMs, refLabel) {
        return results.map((result, originalIndex) => ({
          result,
          originalIndex,
          delta: {
            deltaSec: refMs ? 0 : null,
            isMismatch: false,
            label: 'Δ +0.0s',
            referenceLabel: refLabel,
            displayText: `+0.0s vs. ${refLabel}`,
          },
          bucket: 0,
        }));
      },
    };

    const res = await resolveYoutubeCandidate({
      metadata: { title: 'Get Lucky', artist: 'Daft Punk', durationMs: 248_000, source: 'itunes', sourceId: '617154366' },
      itunesMatched: true,
      auto: false,
      promptAdapter,
      ytdlSvc: ytdlMock,
      spotifySvc: spotifyMock,
    });

    assert.equal(res.skipped, false);
    assert.equal(res.candidate.id, 'art1');
    assert.equal(ytSearchCalls, 2);
  });

  it('preserves batch order, records unavailable playlist tracks, and continues after isolated failures', async () => {
    const request = {
      provider: 'spotify',
      resourceType: 'playlist',
      resourceId: '3oFFKzH5Ce19VzgU3SlEQW',
      options: {
        outputDir: 'D:\\Music',
        video: false,
        videoOnly: false,
        auto: true,
        overrides: { artist: '', title: '', album: '' },
      },
    };

    const spotifyMock = {
      hasCredentials: () => true,
      async init() {},
      async getPlaylistByUrlOrId() {
        return {
          id: '3oFFKzH5Ce19VzgU3SlEQW',
          name: 'Test Playlist',
          owner: 'User',
          canonicalUrl: 'https://open.spotify.com/playlist/3oFFKzH5Ce19VzgU3SlEQW',
          source: 'api',
          fallbackReason: '',
          skippedCount: 1,
          unavailableTracks: [{ index: 1, title: 'Removed Track', reason: 'non_track_or_removed' }],
          tracks: [{ title: 'Failing Track', artist: 'Artist A', durationMs: 180_000, source: 'spotify', sourceId: 'sp1' }],
        };
      },
    };

    const itunesMock = {
      async init() {},
      async searchForItem() {
        return [];
      },
      rankCandidates() {
        return [];
      },
    };

    const ytdlMock = {
      async searchYoutubeCandidates() {
        throw new Error('Simulated YouTube outage');
      },
    };

    const report = await runPipeline(request, {
      services: { spotifySvc: spotifyMock, itunesSvc: itunesMock, ytdlSvc: ytdlMock },
    });

    assert.equal(report.total, 2);
    assert.equal(report.summary.skipped.length, 1);
    assert.equal(report.summary.failed.length, 1);
    assert.match(report.summary.failed[0].reason, /Simulated YouTube outage/);
  });
});
