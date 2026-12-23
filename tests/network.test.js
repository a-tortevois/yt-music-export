const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { parseInputLine } = require('../src/core/batch/inputList');
const { parseUrlInput } = require('../src/core/urlInput');
const { spotifyService } = require('../src/services/spotifyService');
const { ytdlService } = require('../src/services/youtubeDownloadService');

describe('Spotify URL detection', () => {
  const id = '2WdHjnrOlz8abkjlSEjMgC';

  it('recognizes URIs and URLs but not bare IDs', () => {
    assert.equal(spotifyService.isSpotifyUrl(`spotify:track:${id}`), true);
    assert.equal(spotifyService.isSpotifyUrl(`https://open.spotify.com/intl-fr/track/${id}`), true);
    assert.equal(spotifyService.isSpotifyUrl(id), false);
    assert.equal(parseUrlInput(`spotify:track:${id}`).resourceType, 'track');
    assert.throws(() => parseUrlInput(id), /Unsupported or unrecognized/);
  });

  it('rejects unsupported Spotify resources', () => {
    const artistUrl = `https://open.spotify.com/artist/${id}`;
    assert.throws(() => parseUrlInput(artistUrl), /Unsupported or unrecognized/);
    assert.equal(parseInputLine(artistUrl).reason, 'unsupported_resource');
    assert.equal(parseInputLine(`spotify:artist:${id}`).reason, 'unsupported_resource');
    assert.equal(parseInputLine(id).reason, 'ambiguous_identifier');
    assert.equal(parseInputLine('https://example.com/track/1').reason, 'unsupported_provider');
  });
});

describe('network failures', () => {
  it('lets yt-dlp take over when YouTube oEmbed is unreachable', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const metadata = await ytdlService.getOembedMetadata('iGd8YFtWvEE');
    assert.deepEqual(metadata, { rawTitle: '', authorName: '', artist: '', title: '', album: '' });
  });

  it('falls back to the Spotify embed page when the playlist API returns 404', async (t) => {
    if (!spotifyService.hasCredentials()) {
      t.skip('needs src/services/spotify.secret.js');
      return;
    }
    const embed = { props: { pageProps: { state: { data: { entity: { name: 'Mix', trackList: [{ uri: 'spotify:track:abc', title: 'T', subtitle: 'A', duration: 1000 }] } } } } } };
    t.mock.method(spotifyService, 'getAccessToken', async () => 'Bearer test');
    t.mock.method(globalThis, 'fetch', async (url) =>
      String(url).includes('/embed/') ? new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(embed)}</script>`) : new Response('', { status: 404 }),
    );

    const playlist = await spotifyService.getPlaylistByUrlOrId('37i9dQZF1DXcBWIGoYBM5M');
    assert.deepEqual([playlist.source, playlist.fallbackReason, playlist.tracks.length], ['embed', 'Spotify API returned 404', 1]);
  });
});
