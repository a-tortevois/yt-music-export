const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { parseInputLine, parseInputLines, parseInputList } = require('../src/core/batch/inputList');

const resource = (raw) => {
  const { request } = parseInputLine(raw);
  return [request?.provider, request?.resourceType, request?.resourceId, ...(request?.storefront ? [request.storefront] : [])];
};

describe('parseInputList', () => {
  it('strips the BOM, skips blanks and comments, and keeps line numbers', () => {
    assert.deepEqual(parseInputList('\uFEFF# comment\r\n\r\n  youtube:iGd8YFtWvEE  \n// other\nlast\n'), [
      { line: 3, raw: 'youtube:iGd8YFtWvEE' },
      { line: 5, raw: 'last' },
    ]);
  });
});

describe('parseInputLine', () => {
  it('detects every accepted form', () => {
    const spotifyId = '2WdHjnrOlz8abkjlSEjMgC';
    for (const type of ['track', 'album', 'playlist']) {
      assert.deepEqual(resource(`https://open.spotify.com/${type}/${spotifyId}?si=abc`), ['spotify', type, spotifyId]);
      assert.deepEqual(resource(`spotify:${type}:${spotifyId}`), ['spotify', type, spotifyId]);
    }
    for (const raw of [
      'https://www.youtube.com/watch?v=iGd8YFtWvEE&list=PL1&t=3&si=x',
      'https://youtu.be/iGd8YFtWvEE?si=x',
      'https://music.youtube.com/watch?v=iGd8YFtWvEE',
      'https://youtube.com/shorts/iGd8YFtWvEE',
      'youtube:iGd8YFtWvEE',
    ]) {
      assert.deepEqual(resource(raw), ['youtube', 'video', 'iGd8YFtWvEE'], raw);
    }
    assert.deepEqual(resource('https://music.apple.com/us/song/sun-is-shining/6798409416?l=fr-FR'), ['apple', 'track', '6798409416', 'US']);
    assert.deepEqual(resource('https://music.apple.com/fr/album/x/617154241?i=617154366'), ['apple', 'track', '617154366', 'FR']);
    assert.deepEqual(resource('https://music.apple.com/fr/album/x/6833042675'), ['apple', 'album', '6833042675', 'FR']);
    assert.deepEqual(resource('https://itunes.apple.com/us/album/id617154241'), ['apple', 'album', '617154241', 'US']);
    assert.deepEqual(resource('apple:track:6833042676').slice(0, 3), ['apple', 'track', '6833042676']);
    assert.deepEqual(resource('apple:album:id6833042675').slice(0, 3), ['apple', 'album', '6833042675']);
  });

  it('rejects with a reason', () => {
    const cases = {
      ambiguous_identifier: ['iGd8YFtWvEE', '6833042676', 'id6833042676', '2WdHjnrOlz8abkjlSEjMgC'],
      invalid_url: ['some song title', 'youtu.be/iGd8YFtWvEE', 'ftp://youtube.com/x', 'youtube:short', 'apple:track:abc'],
      unsupported_provider: ['https://soundcloud.com/a/b', 'https://example.com/watch?v=iGd8YFtWvEE'],
      unsupported_resource: [
        'https://www.youtube.com/playlist?list=PL123',
        'https://www.youtube.com/@channel',
        'https://music.apple.com/fr/artist/x/123',
        'https://music.apple.com/fr/playlist/x/pl.abc',
        'https://open.spotify.com/artist/2WdHjnrOlz8abkjlSEjMgC',
        'spotify:artist:2WdHjnrOlz8abkjlSEjMgC',
      ],
    };
    for (const [reason, raws] of Object.entries(cases)) {
      for (const raw of raws) {
        assert.equal(parseInputLine(raw).reason, reason, raw);
      }
    }
  });
});

describe('parseInputLines', () => {
  it('marks later lines naming the same resource as duplicates', () => {
    const entries = parseInputLines(parseInputList('youtube:iGd8YFtWvEE\nhttps://youtu.be/iGd8YFtWvEE\nnope nope'));
    assert.deepEqual(
      entries.map((e) => [e.status, e.reason]),
      [
        ['valid', undefined],
        ['duplicate', 'duplicate_of_line_1'],
        ['invalid', 'invalid_url'],
      ],
    );
  });
});
