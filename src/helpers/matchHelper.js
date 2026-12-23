const {
  MATCH_FULL_SCORE_MAX_GAP_SEC,
  MATCH_TITLE_SUFFIX_WEIGHT,
  MATCH_VERSION_MISMATCH_FACTOR,
  MATCH_WEIGHTS,
  MATCH_ZERO_SCORE_MIN_GAP_SEC,
  MIN_MATCH_ARTIST_SIMILARITY,
  MIN_MATCH_SCORE,
  MIN_MATCH_TITLE_SIMILARITY,
} = require('../config');
const { APOSTROPHES, ARTIST_SEPARATOR, COMBINING_MARKS, FEATURED_ARTIST, LATIN_LETTER, NEUTRAL_VERSION, NON_LATIN_LETTER, NON_WORD_CHARS, TITLE_SUFFIX, VERSION_WORDS } = require('../models/patterns');

/**
 * @typedef {object} MatchReference
 * @property {string} [title]
 * @property {string} [artist]
 * @property {string[]} [allArtists]
 * @property {number} [durationMs]
 */

/**
 * @typedef {object} MatchEstimate
 * @property {number | null} score 0-100, or null when nothing can be compared
 * @property {number | null} textScore 0-1, title and artist only
 * @property {boolean} clearlyWrong
 */

/**
 * Lowercase words without accents or punctuation, in any alphabet.
 * @param {string | undefined} text
 * @returns {string[]}
 */
const toWords = (text) => {
  const plain = String(text || '')
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase();
  const words = plain.replace(APOSTROPHES, '').replaceAll('&', ' and ').replace(NON_WORD_CHARS, ' ').split(' ').filter(Boolean);
  // A title made of symbols only ("???") is compared as is.
  return words.length > 0 ? words : plain.split(' ').filter(Boolean);
};

/**
 * Count the letter pairs inside each word. A one-letter word counts as its own pair.
 * @param {string[]} words
 * @returns {Map<string, number>}
 */
const countPairs = (words) => {
  const counts = new Map();
  for (const word of words) {
    const letters = Array.from(word);
    const pairs = letters.length === 1 ? letters : letters.slice(1).map((letter, i) => letters[i] + letter);
    for (const pair of pairs) {
      counts.set(pair, (counts.get(pair) || 0) + 1);
    }
  }
  return counts;
};

const total = (counts) => [...counts.values()].reduce((sum, count) => sum + count, 0);
const sharedPairs = (a, b) => [...a].reduce((sum, [pair, count]) => sum + Math.min(count, b.get(pair) || 0), 0);

/** Texts written in different alphabets ("宇多田ヒカル" / "Hikaru Utada") cannot be compared. */
const areComparable = (a, b) => {
  const onlyLatin = (text) => LATIN_LETTER.test(text) && !NON_LATIN_LETTER.test(text);
  const onlyOther = (text) => NON_LATIN_LETTER.test(text) && !LATIN_LETTER.test(text);
  return !((onlyLatin(a) && onlyOther(b)) || (onlyOther(a) && onlyLatin(b)));
};

/**
 * Sørensen-Dice similarity on letter pairs: tolerates spelling differences and ignores word order.
 * @param {string | undefined} a
 * @param {string | undefined} b
 * @returns {number | null} 0-1, or null when the texts cannot be compared
 */
const textSimilarity = (a, b) => {
  const pairsA = countPairs(toWords(a));
  const pairsB = countPairs(toWords(b));
  if (pairsA.size === 0 || pairsB.size === 0 || !areComparable(String(a), String(b))) {
    return null;
  }
  return (2 * sharedPairs(pairsA, pairsB)) / (total(pairsA) + total(pairsB));
};

/**
 * Split a title into its base, its meaningful suffixes and the version words found in them.
 * @param {string | undefined} title
 */
const parseTitle = (title) => {
  const cleaned = String(title || '')
    .replace(FEATURED_ARTIST, ' ')
    .trim();
  const suffixes = cleaned.match(TITLE_SUFFIX) || [];
  const base = cleaned.replace(TITLE_SUFFIX, ' ').trim() || cleaned;
  const kept = suffixes.filter((suffix) => !NEUTRAL_VERSION.test(suffix));
  return { base, full: [base, ...kept].join(' '), versions: suffixes.flatMap(toWords).filter((word) => VERSION_WORDS.has(word)) };
};

const sameVersions = (a, b) => a.every((word) => b.includes(word)) && b.every((word) => a.includes(word));

const titleSimilarity = (a, b) => {
  const left = parseTitle(a);
  const right = parseTitle(b);
  const base = textSimilarity(left.base, right.base);
  if (base === null) {
    return null;
  }
  const full = textSimilarity(left.full, right.full) ?? base;
  const similarity = (1 - MATCH_TITLE_SUFFIX_WEIGHT) * base + MATCH_TITLE_SUFFIX_WEIGHT * full;
  return sameVersions(left.versions, right.versions) ? similarity : similarity * MATCH_VERSION_MISMATCH_FACTOR;
};

const splitArtists = (name) => [name, ...String(name || '').split(ARTIST_SEPARATOR)].map((part) => String(part || '').trim()).filter(Boolean);

const artistSimilarity = (candidateArtist, reference) => {
  const wanted = [reference.artist, ...(reference.allArtists || [])].flatMap(splitArtists);
  const similarities = splitArtists(candidateArtist)
    .flatMap((name) => wanted.map((other) => textSimilarity(name, other)))
    .filter((value) => value !== null);
  return similarities.length > 0 ? Math.max(...similarities) : null;
};

const durationSimilarity = (candidateMs, referenceMs) => {
  if (!(candidateMs > 0) || !(referenceMs > 0)) {
    return null;
  }
  const gapSec = Math.abs(candidateMs - referenceMs) / 1000;
  return Math.max(0, Math.min(1, (MATCH_ZERO_SCORE_MIN_GAP_SEC - gapSec) / (MATCH_ZERO_SCORE_MIN_GAP_SEC - MATCH_FULL_SCORE_MAX_GAP_SEC)));
};

/** Weighted mean of the known parts. */
const weightedMean = (parts) => {
  const known = Object.entries(parts).filter(([, value]) => value !== null);
  const weight = known.reduce((sum, [key]) => sum + MATCH_WEIGHTS[key], 0);
  return weight > 0 ? known.reduce((sum, [key, value]) => sum + MATCH_WEIGHTS[key] * value, 0) / weight : null;
};

const toEstimate = (title, artist, duration) => {
  const textScore = weightedMean({ title, artist });
  // Durations alone say nothing about which song it is.
  const score = textScore === null ? null : Math.round(100 * weightedMean({ title, artist, duration }));
  return { score, textScore };
};

/**
 * Estimate how well an iTunes / Spotify entry matches the reference track.
 * @param {{ title?: string, artist?: string, durationMs?: number }} candidate
 * @param {MatchReference} reference
 * @returns {MatchEstimate}
 */
const estimateMatch = (candidate, reference) => {
  const title = titleSimilarity(candidate.title, reference.title);
  const artist = artistSimilarity(candidate.artist, reference);
  const estimate = toEstimate(title, artist, durationSimilarity(candidate.durationMs, reference.durationMs));
  const clearlyWrong = (title !== null && title < MIN_MATCH_TITLE_SIMILARITY) || (artist !== null && artist < MIN_MATCH_ARTIST_SIMILARITY) || (estimate.score !== null && estimate.score < MIN_MATCH_SCORE);
  return { ...estimate, clearlyWrong };
};

/** Share of the letter pairs of `wanted` found in `text`. */
const containment = (wanted, text) => {
  const wantedPairs = countPairs(toWords(wanted));
  if (wantedPairs.size === 0 || !areComparable(String(wanted), text)) {
    return null;
  }
  return sharedPairs(wantedPairs, countPairs(toWords(text))) / total(wantedPairs);
};

/**
 * Estimate how well a YouTube video matches the reference track. Video titles carry extra words, so this
 * looks for the reference title and artist inside the video title and channel.
 * @param {{ title?: string, channel?: string, durationSec?: number | null }} video
 * @param {MatchReference} reference
 * @returns {MatchEstimate}
 */
const estimateVideoMatch = (video, reference) => {
  const text = [video.title, video.channel].filter(Boolean).join(' ');
  if (!text) {
    return { score: null, textScore: null, clearlyWrong: false };
  }
  const versionsIn = (value) => toWords(value).filter((word) => VERSION_WORDS.has(word));
  const wantedText = [reference.title, reference.artist, ...(reference.allArtists || [])].join(' ');

  let title = containment(parseTitle(reference.title).base, text);
  if (title !== null && !sameVersions(versionsIn(text), versionsIn(wantedText))) {
    title *= MATCH_VERSION_MISMATCH_FACTOR;
  }
  const artists = [reference.artist, ...(reference.allArtists || [])].map((name) => containment(name, text)).filter((value) => value !== null);
  const artist = artists.length > 0 ? Math.max(...artists) : null;
  return { ...toEstimate(title, artist, durationSimilarity(Number(video.durationSec) * 1000, reference.durationMs)), clearlyWrong: false };
};

/**
 * @param {number | null | undefined} score
 * @returns {string} `92%`, or `n/a` when unknown
 */
const formatMatchScore = (score) => (Number.isFinite(score) ? `${score}%` : 'n/a');

module.exports = { estimateMatch, estimateVideoMatch, formatMatchScore, textSimilarity };
