const prompts = require('prompts');

const { PROMPT_CHOICE_INDENT_COLUMNS, PROMPT_CHOICE_MIN_TEXT_COLUMNS } = require('../config');
const { formatMatchScore } = require('../helpers/matchHelper');
const { msToReadableString, secToReadableString } = require('../helpers/mediaHelper');
const { PromptCancelledError } = require('../models/errors');

/**
 * Ask a single prompts question and throw a clean cancellation error on Ctrl+C/Esc.
 * @template T
 * @param {import('prompts').PromptObject<string>} question
 * @param {string} cancelMessage
 * @returns {Promise<T>}
 */
const askOne = async (question, cancelMessage) => {
  let cancelled = false;
  const answers = await prompts([question], {
    onCancel: () => {
      cancelled = true;
    },
  });
  if (cancelled) {
    throw new PromptCancelledError(cancelMessage);
  }
  return answers[question.name];
};

/**
 * End a choice with its duration, delta and match estimate. On a narrow terminal the text before them is
 * shortened, so they stay visible.
 * @param {string} text
 * @param {string} duration
 * @param {string} deltaText
 * @param {number | null | undefined} matchScore
 * @returns {string}
 */
const formatChoiceLine = (text, duration, deltaText, matchScore) => {
  const ending = ` - ${duration}${deltaText ? ` (${deltaText})` : ''} - ${formatMatchScore(matchScore)}`;
  const available = Math.max(PROMPT_CHOICE_MIN_TEXT_COLUMNS, (process.stdout.columns || Number.POSITIVE_INFINITY) - PROMPT_CHOICE_INDENT_COLUMNS - ending.length);
  return `${text.length > available ? `${text.slice(0, available - 1)}…` : text}${ending}`;
};

/**
 * Format an iTunes/Spotify TrackMetadata candidate line with duration & delta display.
 * @param {import('../models/types').TrackMetadata} result
 * @param {import('../models/types').DurationComparison} delta
 * @param {number} index
 * @param {number | null} [matchScore]
 * @returns {string}
 */
const formatMetadataCandidateTitle = (result, delta, index, matchScore = null) => {
  const trackInfo = result.trackNumber !== undefined ? (result.trackCount !== undefined ? `#${result.trackNumber}/${result.trackCount}` : `#${result.trackNumber}`) : '';
  const parts = [
    `#${String(index + 1).padStart(2, '0')}: ${result.title || 'Unknown Title'}`,
    result.artist || 'Unknown Artist',
    result.album || '(no album)',
    result.releaseYear ?? 'N/A',
    trackInfo,
    result.genre || '',
  ].filter(Boolean);
  return formatChoiceLine(parts.join(' - '), msToReadableString(result.durationMs), delta.displayText, matchScore);
};

/**
 * Format a YouTube candidate line with Art Track badge, duration, and comparison reference.
 * Example: `#01: [Art Track] Title - Artist - Topic - 3:44 (+6.0s vs. iTunes entry) - 87%`
 * @param {{ title: string, channel: string, durationSec: number | null, isArtTrack: boolean, displayDelta: string, matchScore?: number | null }} candidate
 * @param {number} index
 * @returns {string}
 */
const formatYoutubeCandidateTitle = (candidate, index) => {
  const badge = candidate.isArtTrack ? '[Art Track] ' : '';
  const text = `#${String(index + 1).padStart(2, '0')}: ${badge}${candidate.title} - ${candidate.channel || 'Unknown'}`;
  return formatChoiceLine(text, secToReadableString(candidate.durationSec), candidate.displayDelta, candidate.matchScore);
};

/**
 * Create the interactive CLI PromptAdapter consumed by the core pipeline.
 * @returns {import('../core/pipeline').PromptAdapter}
 */
const createCliPromptAdapter = () => ({
  /**
   * Ask once whether a batch file with invalid lines should still be processed.
   */
  async confirmInvalidLines({ invalidLines, validCount }) {
    return askOne(
      {
        type: 'confirm',
        name: 'proceed',
        message: `${invalidLines.length} invalid line(s). Continue with the ${validCount} valid line(s)?`,
        initial: true,
      },
      'Batch confirmation was cancelled by user.',
    );
  },

  /**
   * Choose an iTunes entry, enter an Apple Music/iTunes URL or ID, refine search, switch to Spotify, keep original metadata, or skip track.
   */
  async selectItunesMatch({ rankedCandidates, hasSpotifyCredentials, error, allowBack = false }) {
    const choices = rankedCandidates.map(({ result, delta, match }, index) => ({
      title: formatMetadataCandidateTitle(result, delta, index, match.score),
      value: { type: 'select', index },
    }));

    choices.push({ title: '[Other] Try another Apple Music / iTunes URL or ID...', value: { type: 'manual_url' } }, { title: '[Retry] Refine artist / title / album search query...', value: { type: 'retry' } });

    if (hasSpotifyCredentials) {
      choices.push({ title: '[Fallback] Switch to Spotify metadata...', value: { type: 'spotify_fallback' } });
    } else {
      choices.push({ title: '[Fallback] Enter a Spotify track URL / ID for metadata...', value: { type: 'spotify_fallback' } });
    }

    choices.push({ title: '[Cover] Keep original metadata, use the cover of an Apple Music / Spotify URL or ID...', value: { type: 'cover_url' } });

    if (allowBack) {
      choices.push({ title: '[Back] Keep current entry', value: { type: 'back' } });
    }

    choices.push({ title: '[Keep] Keep original metadata without iTunes enrichment', value: { type: 'keep_original' } }, { title: '[Pass] Skip this track', value: { type: 'skip_track' } });

    const message = error
      ? `iTunes request failed (${error.message}). Choose how to proceed:`
      : rankedCandidates.length > 0
        ? 'Select iTunes entry (Decision 1: track & edition):'
        : 'No iTunes match found. Choose how to proceed:';

    const selected = await askOne(
      {
        type: 'select',
        name: 'choice',
        message,
        choices,
      },
      'iTunes selection was cancelled by user.',
    );

    if (selected.type === 'select') {
      return { action: 'select', item: rankedCandidates[selected.index].result };
    }
    if (selected.type === 'manual_url') {
      const urlOrId = await askOne({ type: 'text', name: 'itunesUrl', message: 'Apple Music / iTunes URL or ID:' }, 'iTunes URL input was cancelled by user.');
      return { action: 'manual_url', urlOrId: String(urlOrId || '').trim() };
    }
    if (selected.type === 'cover_url') {
      const urlOrId = await askOne({ type: 'text', name: 'coverUrl', message: 'Apple Music / Spotify URL or ID of the cover:' }, 'Cover URL input was cancelled by user.');
      return { action: 'cover_url', urlOrId: String(urlOrId || '').trim() };
    }
    return { action: selected.type };
  },

  /**
   * Prompt user to edit/refine artist / title / album search terms.
   * @param {{ artist: string, title: string, album: string }} initial
   * @param {boolean} [includeAlbum]
   * @returns {Promise<{ artist: string, title: string, album: string }>}
   */
  async promptRefineQuery(initial, includeAlbum = true) {
    let cancelled = false;
    const questions = [
      { type: 'text', name: 'artist', message: 'Artist:', initial: initial.artist || '' },
      { type: 'text', name: 'title', message: 'Track title:', initial: initial.title || '' },
    ];
    if (includeAlbum) {
      questions.push({ type: 'text', name: 'album', message: 'Album (optional):', initial: initial.album || '' });
    }
    const answers = await prompts(questions, {
      onCancel: () => {
        cancelled = true;
      },
    });
    if (cancelled) {
      throw new PromptCancelledError('Query input was cancelled by user.');
    }
    return {
      artist: String(answers.artist ?? initial.artist ?? '').trim(),
      title: String(answers.title ?? initial.title ?? '').trim(),
      album: includeAlbum ? String(answers.album ?? initial.album ?? '').trim() : initial.album || '',
    };
  },

  /**
   * Choose a Spotify track from search results, enter a Spotify URL/ID manually, refine query, or return.
   */
  async selectSpotifyTrack({ rankedCandidates, error, allowKeepOriginal = true, allowReturn = false }) {
    const choices = rankedCandidates.map(({ result, delta, match }, index) => ({
      title: formatMetadataCandidateTitle(result, delta, index, match.score),
      value: { type: 'select', index },
    }));

    choices.push({ title: '[Other] Enter a Spotify track URL or ID...', value: { type: 'manual_url' } }, { title: '[Retry] Refine Spotify search query...', value: { type: 'retry' } });

    if (allowReturn) {
      choices.push({ title: '[Back] Return to previous menu', value: { type: 'back' } });
    }
    if (allowKeepOriginal) {
      choices.push({ title: '[Keep] Keep original metadata without store tags', value: { type: 'keep_original' } });
    }
    choices.push({ title: '[Pass] Skip this track', value: { type: 'skip_track' } });

    const message = error ? `Spotify request failed (${error.message}). Choose how to proceed:` : rankedCandidates.length > 0 ? 'Select Spotify track:' : 'No Spotify tracks found. Choose how to proceed:';

    const selected = await askOne(
      {
        type: 'select',
        name: 'choice',
        message,
        choices,
      },
      'Spotify selection was cancelled by user.',
    );

    if (selected.type === 'select') {
      return { action: 'select', item: rankedCandidates[selected.index].result };
    }
    if (selected.type === 'manual_url') {
      const urlOrId = await askOne({ type: 'text', name: 'spotifyUrl', message: 'Spotify track URL, URI, or ID:' }, 'Spotify URL input was cancelled by user.');
      return { action: 'manual_url', urlOrId: String(urlOrId || '').trim() };
    }
    return { action: selected.type };
  },

  /**
   * Choose a YouTube candidate, refine search, search Spotify for ISRC, enter a video manually, or skip track.
   */
  async selectYoutubeCandidate({ candidates, error }) {
    const choices = candidates.map((candidate, index) => ({
      title: formatYoutubeCandidateTitle(candidate, index),
      value: { type: 'select', index },
    }));

    choices.push(
      { title: '[Retry] Refine YouTube search query...', value: { type: 'retry' } },
      { title: '[Fallback] Search Spotify for ISRC and re-search YouTube...', value: { type: 'spotify_isrc_fallback' } },
      { title: '[Other] Enter a YouTube video ID or URL manually...', value: { type: 'manual_video' } },
      { title: '[Pass] Skip this track', value: { type: 'skip_track' } },
    );

    const message = error
      ? `YouTube search failed (${error.message}). Choose how to proceed:`
      : candidates.length > 0
        ? 'Select YouTube recording (Decision 2: correct recording):'
        : 'No YouTube videos found. Choose how to proceed:';

    const selected = await askOne(
      {
        type: 'select',
        name: 'choice',
        message,
        choices,
      },
      'YouTube selection was cancelled by user.',
    );

    if (selected.type === 'select') {
      return { action: 'select', candidate: candidates[selected.index] };
    }
    if (selected.type === 'manual_video') {
      const videoIdOrUrl = await askOne({ type: 'text', name: 'videoInput', message: 'YouTube video ID or URL:' }, 'Manual YouTube input was cancelled by user.');
      return { action: 'manual_video', videoIdOrUrl: String(videoIdOrUrl || '').trim() };
    }
    return { action: selected.type };
  },

  /**
   * Handle a duration mismatch, from the duration announced by YouTube or (after the download) from ffprobe.
   */
  async handleDurationMismatch({ delta, canRematch = false, matchScore = null, videoMatchScore = null, isDownloaded = true }) {
    const rematchChoices = canRematch ? [{ title: `[Re-match] Search iTunes again using the ${isDownloaded ? 'file' : 'video'}'s duration`, value: 'rematch' }] : [];
    return askOne(
      {
        type: 'select',
        name: 'action',
        message: `${isDownloaded ? 'Downloaded file' : 'YouTube video'} duration mismatch (${delta.displayText}) - entry match ${formatMatchScore(matchScore)}, video match ${formatMatchScore(videoMatchScore)}. Choose how to proceed:`,
        choices: [
          { title: isDownloaded ? '[Continue] Keep downloaded file and proceed with tagging/export' : '[Continue] Keep this video and download it', value: 'continue' },
          ...rematchChoices,
          { title: '[Retry] Pick a different YouTube video', value: 'reselect_video' },
          { title: '[Pass] Skip this track', value: 'skip_track' },
        ],
      },
      'Duration mismatch prompt was cancelled by user.',
    );
  },

  /**
   * Handle cover download failure.
   */
  async handleCoverFailure({ errorMessage, hasSpotifyCoverFallback, delta = null, matchScore = null }) {
    const choices = [{ title: '[Retry] Retry downloading this cover image', value: 'retry' }];
    if (hasSpotifyCoverFallback) {
      choices.push({ title: '[Fallback] Use Spotify cover artwork instead', value: 'spotify_cover' });
    }
    choices.push({ title: '[Continue] Export without embedded cover artwork', value: 'no_cover' }, { title: '[Pass] Skip this track', value: 'skip_track' });

    return askOne(
      {
        type: 'select',
        name: 'action',
        message: `Cover artwork download failed (${errorMessage}). Current entry: ${delta?.displayText || 'difference unavailable'} - ${formatMatchScore(matchScore)}. Choose a fallback:`,
        choices,
      },
      'Cover fallback prompt was cancelled by user.',
    );
  },
});

module.exports = {
  createCliPromptAdapter,
  formatMetadataCandidateTitle,
  formatYoutubeCandidateTitle,
};
