const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { itunesService } = require('../src/services/itunesService');
const { spotifyService } = require('../src/services/spotifyService');
const { ytdlService } = require('../src/services/youtubeDownloadService');

describe('itunesService URL parser and item mapping', () => {
  it('extracts track/album ID, resourceType, and storefront from Apple Music & iTunes URLs', () => {
    assert.deepEqual(itunesService.parseItunesUrl('https://music.apple.com/fr/album/get-lucky/617154241?i=617154366'), {
      id: '617154366',
      country: 'FR',
      resourceType: 'track',
      albumId: '617154241',
    });
    assert.deepEqual(itunesService.parseItunesUrl('https://music.apple.com/fr/song/set-me-free-hangin-on/6833042676'), {
      id: '6833042676',
      country: 'FR',
      resourceType: 'track',
      searchHint: 'set me free hangin on',
    });
    assert.deepEqual(itunesService.parseItunesUrl('https://music.apple.com/fr/album/set-me-free-hangin-on-single/6833042675'), {
      id: '6833042675',
      country: 'FR',
      resourceType: 'album',
      searchHint: 'set me free hangin on single',
    });
    assert.deepEqual(itunesService.parseItunesUrl('https://itunes.apple.com/us/album/id617154241'), {
      id: '617154241',
      country: 'US',
      resourceType: 'album',
    });
    assert.deepEqual(itunesService.parseItunesUrl('id617154366'), {
      id: '617154366',
      country: 'FR',
      resourceType: 'unknown',
    });
  });

  it('rejects unsupported hostnames', () => {
    assert.throws(() => itunesService.parseItunesUrl('https://example.com/fr/album/123'), /Unsupported Apple Music \/ iTunes hostname/);
  });

  it('maps raw iTunes item to TrackMetadata without inventing missing track/disc numbers', () => {
    const mapped = itunesService.cleanItunesItem({
      trackId: 1850810463,
      trackName: 'Intro',
      artistName: 'The xx',
      collectionName: 'xx',
      releaseDate: '2009-08-14T12:00:00Z',
      trackTimeMillis: 127920,
      artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
      country: 'FRA',
    });
    assert.equal(mapped.title, 'Intro');
    assert.equal(mapped.trackNumber, undefined);
    assert.equal(mapped.discNumber, undefined);
    assert.equal(mapped.durationMs, 127920);
    assert.equal(mapped.source, 'itunes');
    assert.equal(mapped.sourceId, '1850810463');
    assert.equal(mapped.coverUrl, 'https://is1-ssl.mzstatic.com/image/thumb/1000x1000bb.jpg');
  });
});

describe('spotifyService URL and URI parsers', () => {
  it('parses track URLs, URIs, and IDs', () => {
    assert.deepEqual(spotifyService.parseSpotifyUrl('https://open.spotify.com/intl-fr/track/2FO5Lkf564sF2vUzUqgmnU?si=abc', 'track'), {
      id: '2FO5Lkf564sF2vUzUqgmnU',
      canonicalUrl: 'https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU',
    });
    assert.deepEqual(spotifyService.parseSpotifyUrl('spotify:track:2FO5Lkf564sF2vUzUqgmnU', 'track'), {
      id: '2FO5Lkf564sF2vUzUqgmnU',
      canonicalUrl: 'https://open.spotify.com/track/2FO5Lkf564sF2vUzUqgmnU',
    });
  });

  it('parses album URLs, URIs, and IDs', () => {
    assert.deepEqual(spotifyService.parseSpotifyUrl('https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH?si=xyz', 'album'), {
      id: '1twfdonAF1DI9JgJNBzkQH',
      canonicalUrl: 'https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH',
    });
    assert.deepEqual(spotifyService.parseSpotifyUrl('spotify:album:1twfdonAF1DI9JgJNBzkQH', 'album'), {
      id: '1twfdonAF1DI9JgJNBzkQH',
      canonicalUrl: 'https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH',
    });
    assert.equal(spotifyService.isSpotifyResource('https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH', 'album'), true);
    assert.equal(spotifyService.isSpotifyResource('https://open.spotify.com/album/1twfdonAF1DI9JgJNBzkQH', 'track'), false);
  });

  it('parses playlist URLs, URIs, and IDs', () => {
    assert.deepEqual(spotifyService.parseSpotifyUrl('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=xyz', 'playlist'), {
      id: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });
    assert.equal(spotifyService.isSpotifyResource('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'playlist'), true);
    assert.equal(spotifyService.isSpotifyResource('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'track'), false);
  });

  it('preserves ISRC and allArtists on formatTrackResponse without inventing missing fields', () => {
    const formatted = spotifyService.formatTrackResponse({
      id: '2fT8tRML4PUZa1cZZ5bPZz',
      name: 'Nel Blu Dipinto Di Blu (Volare)',
      duration_ms: 167750,
      artists: [{ name: 'DOLCE VITA' }],
      external_ids: { isrc: 'IT2GN2100052' },
    });
    assert.equal(formatted.isrc, 'IT2GN2100052');
    assert.deepEqual(formatted.allArtists, ['DOLCE VITA']);
    assert.equal(formatted.trackNumber, undefined);
    assert.equal(formatted.discNumber, undefined);
    assert.equal(formatted.source, 'spotify');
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
