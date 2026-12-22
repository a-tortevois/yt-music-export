const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { itunesService } = require('../src/services/itunesService');
const { spotifyService } = require('../src/services/spotifyService');
const { ytdlService } = require('../src/services/youtubeDownloadService');

describe('itunesService.parseItunesUrl', () => {
  it('extracts track ID and country from Apple Music song/album URLs and raw IDs', () => {
    assert.deepEqual(itunesService.parseItunesUrl('https://music.apple.com/fr/album/get-lucky/617154241?i=617154366'), { id: '617154366', country: 'FR' });
    assert.deepEqual(itunesService.parseItunesUrl('https://itunes.apple.com/us/album/id617154241'), { id: '617154241', country: 'US' });
    assert.deepEqual(itunesService.parseItunesUrl('id617154366'), { id: '617154366', country: 'FR' });
  });

  it('rejects unsupported hostnames', () => {
    assert.throws(() => itunesService.parseItunesUrl('https://example.com/fr/album/123'), /Unsupported Apple Music \/ iTunes hostname/);
  });
});

describe('spotifyService URL and URI parsers', () => {
  it('parses track URLs, URIs, and IDs', () => {
    assert.deepEqual(spotifyService.parseSpotifyTrackUrl('https://open.spotify.com/intl-fr/track/2FO5Lkf564sF2vUzUqgmnU?si=abc'), {
      trackId: '2FO5Lkf564sF2vUzUqgmnU',
      canonicalUrl: 'https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU',
    });
    assert.deepEqual(spotifyService.parseSpotifyTrackUrl('spotify:track:2FO5Lkf564sF2vUzUqgmnU'), {
      trackId: '2FO5Lkf564sF2vUzUqgmnU',
      canonicalUrl: 'https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU',
    });
  });

  it('parses playlist URLs, URIs, and IDs', () => {
    assert.deepEqual(spotifyService.parseSpotifyPlaylistUrl('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=xyz'), {
      playlistId: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });
    assert.equal(spotifyService.isSpotifyPlaylistInput('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), true);
    assert.equal(spotifyService.isSpotifyTrackInput('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), false);
  });
});

describe('youtubeDownloadService metadata helpers', () => {
  it('cleans YouTube title noise and parses Artist - Title', () => {
    assert.equal(ytdlService.cleanYoutubeTitle('Daft Punk - Get Lucky (Official Audio) [HD]'), 'Daft Punk - Get Lucky');
    const parsed = ytdlService.parseTitleAndAuthor('Daft Punk - Get Lucky [Official Video]', 'Daft Punk - Topic');
    assert.equal(parsed.artist, 'Daft Punk');
    assert.equal(parsed.title, 'Get Lucky');

    const fallback = ytdlService.parseTitleAndAuthor('Get Lucky', 'Daft Punk - Topic');
    assert.equal(fallback.artist, 'Daft Punk');
    assert.equal(fallback.title, 'Get Lucky');
  });

  it('extracts Art Track metadata from yt-dlp description fallback', () => {
    const meta = ytdlService.extractStructuredMetadata({
      description: 'Provided to YouTube by Columbia\n\nGet Lucky · Daft Punk\n\nRandom Access Memories\n\n℗ 2013',
    });
    assert.deepEqual(meta, {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      album: 'Random Access Memories',
      isArtTrack: true,
    });
  });

  it('merges metadata layers with user > oEmbed > yt-dlp precedence', () => {
    const merged = ytdlService.mergeMetadata(
      { artist: 'Custom Artist', title: '', album: '' },
      { artist: 'oEmbed Artist', title: 'Track Title', album: '' },
      { artist: 'yt Artist', title: 'Track Title', album: 'Album Name' },
    );
    assert.equal(merged.artist, 'Custom Artist');
    assert.equal(merged.title, 'Track Title');
    assert.equal(merged.album, 'Album Name');
    assert.equal(merged.warnings.length, 1);
  });
});
