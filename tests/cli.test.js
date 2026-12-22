const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { parseCliArgs } = require('../src/index');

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
});
