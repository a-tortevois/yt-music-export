const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildLocalFallbackTags, formatSpotifyPlaylistDetails, parseCliArgs } = require('../src/index');

describe('parseCliArgs', () => {
  it('preserves "=" inside inline flag values such as YouTube and Apple Music URLs', () => {
    const parsed = parseCliArgs(['--url=https://www.youtube.com/watch?v=F_PdrnSzM5U', '--itunes-url=https://music.apple.com/fr/album/get-lucky/617154241?i=617154366', '--auto']);
    assert.equal(parsed.youtubeVideoId, 'https://www.youtube.com/watch?v=F_PdrnSzM5U');
    assert.equal(parsed.itunesUrl, 'https://music.apple.com/fr/album/get-lucky/617154241?i=617154366');
    assert.equal(parsed.auto, true);
  });

  it('classifies positional YouTube, Spotify track, and Spotify playlist inputs', () => {
    assert.equal(parseCliArgs(['F_PdrnSzM5U']).youtubeVideoId, 'F_PdrnSzM5U');
    assert.equal(parseCliArgs(['https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU']).spotifyTrackId, 'https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU');
    assert.equal(parseCliArgs(['https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M']).spotifyPlaylistId, 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
    assert.equal(parseCliArgs(['spotify:playlist:37i9dQZF1DXcBWIGoYBM5M']).spotifyPlaylistId, 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
  });

  it('supports boolean overrides including --no-video, --no-video-only, --no-auto, and --help', () => {
    const parsed = parseCliArgs(['--no-video', '--no-video-only', '--no-auto', '-h']);
    assert.equal(parsed.video, false);
    assert.equal(parsed.videoOnly, false);
    assert.equal(parsed.auto, false);
    assert.equal(parsed.help, true);
  });

  it('supports --spotify-playlist-id and space-separated values', () => {
    const parsed = parseCliArgs(['--spotify-playlist-id', '37i9dQZF1DXcBWIGoYBM5M', '--provider', 'spotify', '--output', 'D:\\Music']);
    assert.equal(parsed.spotifyPlaylistId, '37i9dQZF1DXcBWIGoYBM5M');
    assert.equal(parsed.provider, 'spotify');
    assert.equal(parsed.output, 'D:\\Music');
  });

  it('supports --spotify-fallback and --no-spotify-fallback flags', () => {
    assert.equal(parseCliArgs(['--spotify-fallback']).spotifyFallback, true);
    assert.equal(parseCliArgs(['--no-spotify-fallback']).spotifyFallback, false);
    assert.equal(parseCliArgs(['--spotifyFallback=true']).spotifyFallback, true);
  });
});

describe('playlist & fallback helpers', () => {
  it('formats detailed Spotify playlist info including source and per-track fields', () => {
    const lines = formatSpotifyPlaylistDetails({
      id: '37i9dQZF1DXcBWIGoYBM5M',
      name: "Today's Top Hits",
      owner: 'Spotify',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      source: 'api',
      skippedCount: 1,
      tracks: [
        {
          id: '2FO5Lkf564sF2vUzUqgmnU',
          title: 'Get Lucky',
          artist: 'Daft Punk',
          allArtists: ['Daft Punk', 'Pharrell Williams'],
          album: 'Random Access Memories',
          releaseYear: 2013,
          duration: '4:08',
          isrc: 'USQX91300108',
        },
      ],
    });
    assert.equal(lines[0], 'Spotify playlist: "Today\'s Top Hits" by Spotify (1 tracks)');
    assert.match(lines[2], /Source: Spotify Web API \| Ignored non-track\/local entries: 1/);
    assert.match(lines[3], /#01 Daft Punk, Pharrell Williams - Get Lucky \| Album: Random Access Memories \(2013\) \| 4:08 \| ISRC: USQX91300108 \| ID: 2FO5Lkf564sF2vUzUqgmnU/);
  });

  it('builds local fallback tags from merged metadata and Spotify partial metadata', () => {
    const tags = buildLocalFallbackTags(
      { artist: 'Daft Punk', title: 'Get Lucky', album: 'RAM' },
      { coverUrl: 'https://i.scdn.co/image/abc', releaseYear: 2013, trackNumber: 8, trackCount: 13, duration: '4:08', durationMs: 248000 },
    );
    assert.equal(tags.artist, 'Daft Punk');
    assert.equal(tags.title, 'Get Lucky');
    assert.equal(tags.album, 'RAM');
    assert.equal(tags.releaseYear, 2013);
    assert.equal(tags.trackNumber, 8);
    assert.equal(tags.coverUrl, 'https://i.scdn.co/image/abc');
  });
});
