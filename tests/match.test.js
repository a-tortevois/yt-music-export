const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { createCliPromptAdapter, formatMetadataCandidateTitle, formatYoutubeCandidateTitle } = require('../src/cli/prompts');
const { runPipeline } = require('../src/core/pipeline');
const { estimateMatch, estimateVideoMatch, textSimilarity } = require('../src/helpers/matchHelper');
const { rankByDuration } = require('../src/helpers/mediaHelper');
const { itunesService } = require('../src/services/itunesService');
const { ytdlService } = require('../src/services/youtubeDownloadService');
const prompts = require('prompts');

const getLucky = { title: 'Get Lucky', artist: 'Daft Punk', allArtists: ['Daft Punk', 'Pharrell Williams'], durationMs: 248_000 };

describe('text similarity (Dice on letter pairs)', () => {
  it('tolerates spelling, word order, accents and punctuation', () => {
    assert.ok(Math.abs(textSimilarity('Color', 'Colour') - 2 / 3) < 1e-9);
    assert.equal(textSimilarity('Beatles, The', 'The Beatles'), 1);
    assert.equal(textSimilarity('Déjà Vu', 'deja vu'), 1);
    assert.equal(textSimilarity("Don't Stop", 'Dont Stop'), 1);
    assert.equal(textSimilarity('東京', '東京'), 1);
    assert.equal(textSimilarity('7', '7'), 1);
    assert.equal(textSimilarity('???', '???'), 1);
  });

  it('returns null when texts are missing or in different alphabets', () => {
    assert.equal(textSimilarity('', 'x'), null);
    assert.equal(textSimilarity('宇多田ヒカル', 'Hikaru Utada'), null);
  });
});

describe('estimateMatch', () => {
  const estimate = (extra, reference = getLucky) => estimateMatch({ ...getLucky, allArtists: undefined, ...extra }, reference);

  it('gives 100 to the same track, ignoring featured artists and remasters', () => {
    for (const title of ['Get Lucky', 'Get Lucky (feat. Pharrell Williams)', 'Get Lucky ft. Pharrell Williams', 'Get Lucky - 2020 Remaster']) {
      assert.deepEqual([estimate({ title }).score, estimate({ title }).clearlyWrong], [100, false], title);
    }
  });

  it('lowers another version or duration without rejecting it', () => {
    for (const extra of [{ title: 'Get Lucky (Live)' }, { title: 'Get Lucky (Remix)' }, { durationMs: 369_000 }]) {
      const { score, clearlyWrong } = estimate(extra);
      assert.ok(score < 90 && !clearlyWrong, JSON.stringify(extra));
    }
    assert.equal(estimateMatch({ title: 'Live Forever' }, { title: 'Live Forever' }).score, 100);
  });

  it('rejects another title or artist', () => {
    assert.equal(estimate({ title: 'One More Time' }).clearlyWrong, true);
    assert.equal(estimate({ artist: 'Halestorm' }).clearlyWrong, true);
    assert.equal(estimateMatch({ title: 'Hello', artist: 'Adele' }, { title: 'Help!', artist: 'The Beatles' }).clearlyWrong, true);
  });

  it('ignores what is unknown and gives no score to a duration alone', () => {
    assert.equal(estimateMatch({ title: 'Get Lucky', artist: 'Daft Punk' }, { title: 'Get Lucky', artist: '' }).score, 100);
    assert.deepEqual(estimateMatch({ durationMs: 1000 }, { durationMs: 1000 }), { score: null, textScore: null, clearlyWrong: false });
  });
});

describe('ranking', () => {
  it('puts clearly wrong entries last even when their duration matches, and searches beyond 25 entries', () => {
    const wrong = Array.from({ length: 30 }, (_, i) => ({ title: `Unrelated ${i}`, artist: 'Nobody', durationMs: 248_000 }));
    const ranked = rankByDuration([...wrong, { title: 'Get Lucky', artist: 'Daft Punk', durationMs: 255_000 }], 248_000, 'source', { reference: getLucky });
    assert.equal(ranked[0].result.title, 'Get Lucky');
    assert.equal(ranked.length, 25);
  });

  it('lists unrelated videos last and orders the others by duration', async (t) => {
    const video = (id, title, durationSec) => ({ id, url: id, title, channel: 'Daft Punk', durationSec, isArtTrack: false });
    t.mock.method(ytdlService, 'runYoutubeSearch', async () => [
      { ...video('pasta', 'Cooking pasta', 248), channel: 'Food' },
      video('far', 'Get Lucky', 250),
      video('near', 'Get Lucky', 248.1),
      video('unknown', 'Get Lucky', null),
    ]);
    const candidates = await ytdlService.searchYoutubeCandidates(getLucky);
    assert.deepEqual(
      candidates.map((c) => c.id),
      ['near', 'far', 'unknown', 'pasta'],
    );
    assert.equal(candidates[0].matchScore, 100);
  });

  it('finds the title and artist inside a noisy video title', () => {
    assert.equal(estimateVideoMatch({ title: 'Daft Punk - Get Lucky (Official Audio) ft. Pharrell', channel: 'DaftPunkVEVO', durationSec: 248 }, getLucky).score, 100);
    assert.ok(estimateVideoMatch({ title: 'Daft Punk - Get Lucky (Live)', channel: '', durationSec: 248 }, getLucky).score < 90);
  });
});

describe('--auto with a clearly wrong iTunes entry', () => {
  it('keeps the original metadata and says why', async () => {
    const report = await runPipeline(
      { provider: 'spotify', resourceType: 'track', resourceId: 'x', options: { outputDir: 'D:\\Music', video: false, videoOnly: false, auto: true, overrides: { artist: '', title: '', album: '' } } },
      {
        services: {
          spotifySvc: { hasCredentials: () => true, async init() {}, getTrackByUrlOrId: async () => ({ ...getLucky, source: 'spotify' }) },
          itunesSvc: { searchForItem: async () => [{ title: 'Unrelated Song', artist: 'Nobody', durationMs: 248_000, source: 'itunes' }], rankCandidates: (...args) => itunesService.rankCandidates(...args) },
          ytdlSvc: {
            async searchYoutubeCandidates() {
              throw new Error('stop');
            },
          },
        },
      },
    );
    const [track] = report.tracks;
    assert.deepEqual([track.selectedMetadata.title, track.itunesMatched, track.matchScore], ['Get Lucky', false, null]);
    assert.match(track.warnings[0], /"Unrelated Song - Nobody" is clearly another track \(\d+%\)/);
  });
});

describe('prompts show the delta and match estimate', () => {
  const delta = { displayText: '+0.3s vs. iTunes entry' };
  const ending = /\(\+0\.3s vs\. iTunes entry\) - 98%$/;

  /** Answer one select prompt with `value` and return the question that was asked. */
  const ask = async (t, method, params, value) => {
    let question;
    t.mock.method(prompts.prompts, 'select', async (asked) => {
      question = asked;
      return value;
    });
    await createCliPromptAdapter()[method](params);
    return question;
  };

  it('on iTunes, Spotify and YouTube choices', async (t) => {
    const rankedCandidates = [{ result: getLucky, delta, match: { score: 98 } }];
    const select = { type: 'select', index: 0 };
    const itunes = await ask(t, 'selectItunesMatch', { rankedCandidates, hasSpotifyCredentials: true, error: null }, select);
    const spotify = await ask(t, 'selectSpotifyTrack', { rankedCandidates, error: null }, select);
    const youtube = await ask(t, 'selectYoutubeCandidate', { candidates: [{ title: 'T', channel: 'C', durationSec: 1, displayDelta: delta.displayText, matchScore: 98 }], error: null }, select);
    for (const question of [itunes, spotify, youtube]) {
      assert.match(question.choices[0].title, ending);
    }
  });

  it('in the duration mismatch and cover failure messages', async (t) => {
    const mismatch = await ask(t, 'handleDurationMismatch', { delta, matchScore: 71, videoMatchScore: null }, 'continue');
    assert.match(mismatch.message, /\(\+0\.3s vs\. iTunes entry\) - entry match 71%, video match n\/a/);
    const cover = await ask(t, 'handleCoverFailure', { errorMessage: '404', hasSpotifyCoverFallback: false, delta, matchScore: 71 }, 'no_cover');
    assert.match(cover.message, /\+0\.3s vs\. iTunes entry - 71%/);
  });

  it('formats both at the end of the line, `n/a` when unknown', () => {
    assert.match(formatMetadataCandidateTitle(getLucky, delta, 0, 98), ending);
    assert.match(formatYoutubeCandidateTitle({ title: 'T', channel: 'C', durationSec: 1, displayDelta: delta.displayText, matchScore: 98 }, 0), ending);
    assert.match(formatMetadataCandidateTitle(getLucky, delta, 0), / - n\/a$/);
  });

  it('shortens the text, not the ending, on a narrow terminal', () => {
    const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', { value: 80, configurable: true });
    try {
      const line = formatMetadataCandidateTitle({ ...getLucky, title: 'A very long title '.repeat(10) }, delta, 0, 98);
      assert.ok(line.length <= 75);
      assert.match(line, /… - 4:08 \(/);
      assert.match(line, ending);
    } finally {
      if (columns) {
        Object.defineProperty(process.stdout, 'columns', columns);
      } else {
        delete process.stdout.columns;
      }
    }
  });
});
