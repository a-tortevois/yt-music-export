const { copyFile, mkdir, readFile } = require('node:fs/promises');
const path = require('node:path');

const prompts = require('prompts');

const { extractAudioFromVideo, getMediaDuration, writeTagsToAudioFile, writeTagsToVideoFile } = require('./helpers/ffmpegHelper');
const { safeRemove, sanitizeFileName } = require('./helpers/fsHelper');
const { itunesService } = require('./services/itunesService');
const { spotifyService } = require('./services/spotifyService');
const { ytdlService } = require('./services/youtubeDownloadService');

const cacheDir = path.join(__dirname, '../.cache');
const coverFile = path.join(cacheDir, 'cover.jpg');
const defaultOutputFolder = process.env.OUTPUT_DIR || 'D:\\Downloads';
const SUPPORTED_PROVIDERS = new Set(['itunes', 'spotify']);

const HELP_TEXT = `Usage: node ./src/index.js [source] [options]

Sources (positional or flag):
  [source]                        YouTube video ID/URL, Spotify track ID/URL/URI, or Spotify playlist URL/URI
  --youtube-video-id, --url       YouTube video ID or URL
  --spotify-track-id              Spotify track ID, URL, or URI
  --spotify-playlist-id           Spotify playlist ID, URL, or URI

Metadata & Output Options:
  --provider <itunes|spotify>     Metadata provider (default: itunes)
  --spotify-fallback / --no-spotify-fallback  Auto-fallback to Spotify when iTunes finds no match (in --auto mode)
  --itunes-url <url|id>           Apple Music / iTunes song or album URL/ID
  --artist <name>                 Override artist name
  --title <name>                  Override track title
  --album <name>                  Override album name
  --output <dir>                  Output folder (default: OUTPUT_DIR env or D:\\Downloads)
  --video / --no-video            Download & export tagged .mp4 alongside .m4a
  --video-only / --no-video-only  Export only tagged .mp4 (skip .m4a)
  --auto / --no-auto              Auto-select top-ranked YouTube source and metadata tags without prompts
  -h, --help                      Show this help message
`;

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 * @returns {{ help: boolean, youtubeVideoId: string, spotifyTrackId: string, spotifyPlaylistId: string, artist: string, title: string, album: string, output: string, provider: string, spotifyFallback: boolean | undefined, itunesUrl: string, video: boolean | undefined, videoOnly: boolean | undefined, auto: boolean | undefined }}
 */
const parseCliArgs = (argv) => {
  const result = {
    help: false,
    youtubeVideoId: '',
    spotifyTrackId: '',
    spotifyPlaylistId: '',
    artist: '',
    title: '',
    album: '',
    output: '',
    provider: '',
    spotifyFallback: undefined,
    itunesUrl: '',
    video: undefined,
    videoOnly: undefined,
    auto: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }

    if (!arg.startsWith('-')) {
      if (!result.youtubeVideoId && !result.spotifyTrackId && !result.spotifyPlaylistId) {
        if (spotifyService.isSpotifyPlaylistInput(arg)) {
          result.spotifyPlaylistId = arg;
        } else if (spotifyService.isSpotifyTrackInput(arg)) {
          result.spotifyTrackId = arg;
        } else {
          result.youtubeVideoId = arg;
        }
      }
      continue;
    }

    if (!arg.startsWith('--')) {
      console.warn(`[WARN] Unknown CLI flag "${arg}" ignored.`);
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);
    const key = flag.slice(2);

    if (key === 'video') {
      result.video = inlineValue === undefined ? true : inlineValue === 'true';
      continue;
    }
    if (key === 'no-video') {
      result.video = false;
      continue;
    }
    if (key === 'video-only' || key === 'videoOnly') {
      result.videoOnly = inlineValue === undefined ? true : inlineValue === 'true';
      continue;
    }
    if (key === 'no-video-only' || key === 'no-videoOnly') {
      result.videoOnly = false;
      continue;
    }
    if (key === 'auto') {
      result.auto = inlineValue === undefined ? true : inlineValue === 'true';
      continue;
    }
    if (key === 'no-auto') {
      result.auto = false;
      continue;
    }
    if (key === 'spotify-fallback' || key === 'spotifyFallback') {
      result.spotifyFallback = inlineValue === undefined ? true : inlineValue === 'true';
      continue;
    }
    if (key === 'no-spotify-fallback' || key === 'no-spotifyFallback') {
      result.spotifyFallback = false;
      continue;
    }

    const nextArg = argv[i + 1];
    const hasNextValue = inlineValue === undefined && nextArg !== undefined && !nextArg.startsWith('-');
    const value = inlineValue !== undefined ? inlineValue : hasNextValue ? nextArg : undefined;
    if (hasNextValue) {
      i += 1;
    }

    if (key === 'youtube-video-id' || key === 'youtubeVideoId' || key === 'url' || key === 'videoId') {
      result.youtubeVideoId = value || '';
    } else if (key === 'spotify-track-id' || key === 'spotifyTrackId' || key === 'spotify-url' || key === 'spotifyUrl') {
      result.spotifyTrackId = value || '';
    } else if (key === 'spotify-playlist-id' || key === 'spotifyPlaylistId') {
      result.spotifyPlaylistId = value || '';
    } else if (key === 'itunes-url' || key === 'itunesUrl') {
      result.itunesUrl = value || '';
    } else if (key === 'artist' || key === 'title' || key === 'album' || key === 'output' || key === 'provider') {
      result[key] = value || '';
    } else {
      console.warn(`[WARN] Unknown CLI flag "${flag}" ignored.`);
    }
  }

  return result;
};

/**
 * Resolve track inputs from CLI args, src/info.json, and interactive prompts as fallback.
 * Priority: CLI > info.json > env/default > interactive prompt.
 * @returns {Promise<{ youtubeVideoId: string, spotifyTrackId: string, artist: string, title: string, album: string, outputFolder: string, provider: 'itunes' | 'spotify', itunesUrl: string, video: boolean, videoOnly: boolean }>}
 */
const resolveTrackInput = async () => {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  if (cliArgs.help) {
    return {
      help: true,
      youtubeVideoId: '',
      spotifyTrackId: '',
      spotifyPlaylistId: '',
      artist: '',
      title: '',
      album: '',
      outputFolder: defaultOutputFolder,
      provider: 'itunes',
      spotifyFallback: false,
      itunesUrl: '',
      video: false,
      videoOnly: false,
      auto: false,
    };
  }

  let infoJson = {};
  try {
    infoJson = JSON.parse((await readFile(path.join(__dirname, 'info.json'))).toString());
  } catch {
    infoJson = {};
  }

  let youtubeVideoId = String(cliArgs.youtubeVideoId || infoJson.youtubeVideoId || infoJson.videoId || '').trim();
  let spotifyTrackId = String(cliArgs.spotifyTrackId || infoJson.spotifyTrackId || infoJson.spotifyUrl || '').trim();
  let spotifyPlaylistId = String(cliArgs.spotifyPlaylistId || infoJson.spotifyPlaylistId || '').trim();
  const artist = String(cliArgs.artist || infoJson.artist || '').trim();
  const title = String(cliArgs.title || infoJson.title || '').trim();
  const album = String(cliArgs.album || infoJson.album || '').trim();
  const outputFolder = cliArgs.output || infoJson.output || defaultOutputFolder;
  const provider = String(cliArgs.provider || infoJson.provider || process.env.METADATA_PROVIDER || 'itunes')
    .trim()
    .toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    throw new Error(`Unsupported metadata provider "${provider}". Expected "itunes" or "spotify".`);
  }
  const itunesUrl = String(cliArgs.itunesUrl || infoJson.itunesUrl || '').trim();
  const spotifyFallback = cliArgs.spotifyFallback ?? Boolean(infoJson.spotifyFallback);
  const videoOnly = cliArgs.videoOnly ?? Boolean(infoJson.videoOnly);
  const video = videoOnly || (cliArgs.video ?? Boolean(infoJson.video));
  const auto = cliArgs.auto ?? Boolean(infoJson.auto);

  if (youtubeVideoId && !spotifyPlaylistId && spotifyService.isSpotifyPlaylistInput(youtubeVideoId)) {
    spotifyPlaylistId = youtubeVideoId;
    youtubeVideoId = '';
  } else if (youtubeVideoId && !spotifyTrackId && spotifyService.isSpotifyTrackInput(youtubeVideoId)) {
    spotifyTrackId = youtubeVideoId;
    youtubeVideoId = '';
  }

  if (spotifyTrackId && !spotifyPlaylistId && spotifyService.isSpotifyPlaylistInput(spotifyTrackId)) {
    spotifyPlaylistId = spotifyTrackId;
    spotifyTrackId = '';
  }

  if (!youtubeVideoId && !spotifyTrackId && !spotifyPlaylistId) {
    if (auto) {
      throw new Error('No YouTube videoId/URL or Spotify track/playlist ID/URL provided in --auto mode.');
    }
    let cancelled = false;
    const answers = await prompts([{ type: 'text', name: 'sourceInput', message: 'YouTube videoId/URL or Spotify track/playlist ID/URL:' }], {
      onCancel: () => {
        cancelled = true;
      },
    });
    if (cancelled) {
      throw new Error('Input cancelled by user.');
    }
    const rawSource = String(answers.sourceInput || '').trim();
    if (spotifyService.isSpotifyPlaylistInput(rawSource)) {
      spotifyPlaylistId = rawSource;
    } else if (spotifyService.isSpotifyTrackInput(rawSource)) {
      spotifyTrackId = rawSource;
    } else {
      youtubeVideoId = rawSource;
    }
  }

  if (!youtubeVideoId && !spotifyTrackId && !spotifyPlaylistId) {
    throw new Error('No YouTube videoId/URL or Spotify track/playlist ID/URL provided!');
  }

  return {
    help: false,
    youtubeVideoId,
    spotifyTrackId,
    spotifyPlaylistId,
    artist,
    title,
    album,
    outputFolder,
    provider,
    spotifyFallback,
    itunesUrl,
    video,
    videoOnly,
    auto,
  };
};

/**
 * Prompt the user to fill or refine Spotify search metadata.
 * @param {{ artist: string, title: string, album: string }} initial
 * @param {boolean} [forceAll]
 * @returns {Promise<{ artist: string, title: string, album: string }>}
 */
const promptTrackMetadata = async (initial, forceAll = false) => {
  const questions = [];
  if (forceAll || !initial.artist) {
    questions.push({ type: 'text', name: 'artist', message: 'Artist:', initial: initial.artist });
  }
  if (forceAll || !initial.title) {
    questions.push({ type: 'text', name: 'title', message: 'Track title:', initial: initial.title });
  }
  if (forceAll) {
    questions.push({ type: 'text', name: 'album', message: 'Album (optional):', initial: initial.album });
  }

  if (questions.length === 0) {
    return initial;
  }

  let cancelled = false;
  const answers = await prompts(questions, {
    onCancel: () => {
      cancelled = true;
    },
  });
  if (cancelled) {
    throw new Error('Input cancelled by user.');
  }

  return {
    artist: (answers.artist ?? initial.artist).trim(),
    title: (answers.title ?? initial.title).trim(),
    album: (answers.album ?? initial.album).trim(),
  };
};

/**
 * Build local fallback tags from merged YouTube/user/Spotify metadata when store providers have no match.
 * @param {{ artist: string, title: string, album: string }} searchQuery
 * @param {any} spotifyTrackMeta
 * @returns {import('./services/itunesService').ItunesTags}
 */
const buildLocalFallbackTags = (searchQuery, spotifyTrackMeta) => ({
  title: searchQuery.title || spotifyTrackMeta?.title || 'Unknown Title',
  artist: searchQuery.artist || spotifyTrackMeta?.artist || 'Unknown Artist',
  albumArtist: spotifyTrackMeta?.albumArtist || searchQuery.artist || spotifyTrackMeta?.artist || 'Unknown Artist',
  album: searchQuery.album || spotifyTrackMeta?.album || '',
  releaseYear: spotifyTrackMeta?.releaseYear,
  trackNumber: spotifyTrackMeta?.trackNumber || 1,
  trackCount: spotifyTrackMeta?.trackCount,
  discNumber: spotifyTrackMeta?.discNumber || 1,
  discCount: spotifyTrackMeta?.discCount,
  duration: spotifyTrackMeta?.duration || '0:00',
  durationMs: spotifyTrackMeta?.durationMs || 0,
  coverUrl: spotifyTrackMeta?.coverUrl || null,
  genre: spotifyTrackMeta?.genre || '',
});

/**
 * Format a Spotify playlist summary + track list for detailed console inspection.
 * @param {{ id: string, name: string, owner: string, canonicalUrl: string, source?: 'api' | 'embed', fallbackReason?: string, skippedCount?: number, tracks: any[] }} playlist
 * @returns {string[]}
 */
const formatSpotifyPlaylistDetails = (playlist) => {
  const sourceLabel = playlist.source === 'embed' ? `Spotify Embed fallback (${playlist.fallbackReason || 'limited metadata: max ~100 tracks, no ISRC/album'})` : 'Spotify Web API';
  const lines = [
    `Spotify playlist: "${playlist.name}" by ${playlist.owner || 'Unknown'} (${playlist.tracks.length} tracks)`,
    `  ID: ${playlist.id} | URL: ${playlist.canonicalUrl}`,
    `  Source: ${sourceLabel}${playlist.skippedCount ? ` | Ignored non-track/local entries: ${playlist.skippedCount}` : ''}`,
  ];

  playlist.tracks.forEach((track, index) => {
    const idx = `#${String(index + 1).padStart(2, '0')}`;
    const artists = Array.isArray(track.allArtists) && track.allArtists.length > 0 ? track.allArtists.join(', ') : track.artist || 'Unknown Artist';
    const album = track.album || '(no album)';
    const year = track.releaseYear ? ` (${track.releaseYear})` : '';
    const isrc = track.isrc || '(none)';
    const id = track.id || '(none)';
    lines.push(`  ${idx} ${artists} - ${track.title} | Album: ${album}${year} | ${track.duration || '0:00'} | ISRC: ${isrc} | ID: ${id}`);
  });

  return lines;
};

/**
 * Resolve YouTube source URL for a Spotify track with interactive Retry / Manual URL / Pass fallbacks.
 * @param {any} spotifyTrackMeta
 * @param {{ artist?: string, title?: string, auto: boolean }} options
 * @returns {Promise<{ skipped: boolean, youtubeVideoId: string }>}
 */
const resolveYoutubeSourceForSpotifyTrack = async (spotifyTrackMeta, { artist = '', title = '', auto }) => {
  let ytQuery = {
    artist: artist || spotifyTrackMeta.artist,
    title: title || spotifyTrackMeta.title,
    allArtists: spotifyTrackMeta.allArtists,
    isrc: spotifyTrackMeta.isrc,
    durationMs: spotifyTrackMeta.durationMs,
  };

  while (true) {
    const ytCandidates = await ytdlService.searchYoutubeCandidates(ytQuery);
    if (auto && ytCandidates.length === 0) {
      throw new Error(`No YouTube results found for Spotify track "${ytQuery.artist} - ${ytQuery.title}".`);
    }

    const selection = await ytdlService.selectYoutubeCandidate(ytCandidates, { auto, allowActions: true });
    if (typeof selection === 'string') {
      return { skipped: false, youtubeVideoId: selection };
    }

    if (selection.action === 'pass') {
      return { skipped: true, youtubeVideoId: '' };
    }

    if (selection.action === 'retry') {
      const refined = await promptTrackMetadata({ artist: ytQuery.artist, title: ytQuery.title, album: '' }, false);
      ytQuery = {
        ...ytQuery,
        artist: refined.artist,
        title: refined.title,
        allArtists: refined.artist ? [refined.artist] : [],
        isrc: '',
      };
    }
  }
};

/**
 * Attempt to fetch Spotify tags as a fallback from iTunes (uses existing complete Spotify track metadata or searches Spotify API).
 * @param {{ searchQuery: { artist: string, title: string, album: string }, spotifyTrackMeta: any, audioDurationSec: number | null, auto: boolean }} params
 * @returns {Promise<{ matched: boolean, tags?: any, action?: 'retry' | 'local_fallback' | 'pass' }>}
 */
const trySpotifyFallbackTags = async ({ searchQuery, spotifyTrackMeta, audioDurationSec, auto }) => {
  if (spotifyTrackMeta?.artist && spotifyTrackMeta.title && spotifyTrackMeta.album) {
    console.log('-- Fallback to Spotify playlist/track metadata');
    return { matched: true, tags: spotifyTrackMeta };
  }

  if (!spotifyService.hasCredentials()) {
    console.warn('[WARN] Spotify fallback unavailable: clientId/clientSecret not configured in src/services/spotify.secret.js.');
    if (spotifyTrackMeta?.artist && spotifyTrackMeta.title) {
      console.log('-- Using partial Spotify track metadata as fallback');
      return { matched: true, tags: spotifyTrackMeta };
    }
    return { matched: false };
  }

  await spotifyService.init();
  let query = { ...searchQuery };

  while (true) {
    if (!query.artist && !query.title && !query.album) {
      return { matched: false };
    }

    console.log('-- Fallback: searching tags on Spotify');
    const results = await spotifyService.searchForItem({
      artist: query.artist,
      album: query.album,
      track: query.title,
    });

    if (results.length > 0) {
      const selection = await spotifyService.selectTagsFromResults(results, { audioDurationSec, auto, allowActions: true });
      if (selection && typeof selection === 'object' && 'action' in selection) {
        if (selection.action === 'retry') {
          query = await promptTrackMetadata(query, true);
          continue;
        }
        return { matched: false, action: selection.action };
      }
      return { matched: true, tags: selection };
    }

    console.warn(`[WARN] No tracks found on Spotify for "${query.artist} - ${query.title}".`);
    if (auto) {
      return { matched: false };
    }

    let cancelled = false;
    const { fallbackChoice } = await prompts(
      [
        {
          type: 'select',
          name: 'fallbackChoice',
          message: 'No match on Spotify either. Choose next fallback:',
          choices: [
            { title: '[Retry] Refine Spotify search query (artist / title / album)', value: 'retry_spotify' },
            { title: '[Back] Return to iTunes retry options', value: 'back' },
            { title: '[Fallback] Use local YouTube/Spotify metadata without store tags', value: 'local_fallback' },
            { title: '[Pass] Skip / pass this track', value: 'pass' },
          ],
        },
      ],
      {
        onCancel: () => {
          cancelled = true;
        },
      },
    );

    if (cancelled || !fallbackChoice) {
      throw new Error('Spotify fallback selection was cancelled by user.');
    }
    if (fallbackChoice === 'retry_spotify') {
      query = await promptTrackMetadata(query, true);
      continue;
    }
    if (fallbackChoice === 'back') {
      return { matched: false };
    }
    return { matched: false, action: fallbackChoice };
  }
};

/**
 * Download cover artwork with interactive Retry / Spotify Cover Fallback / Continue without cover / Pass options.
 * @param {any} metadataService
 * @param {string | null} coverUrl
 * @param {{ spotifyCoverUrl?: string | null, auto: boolean }} options
 * @returns {Promise<{ skipped: boolean, downloadedCover: string | null }>}
 */
const downloadCoverWithFallback = async (metadataService, coverUrl, { spotifyCoverUrl = null, auto }) => {
  let currentUrl = coverUrl;

  while (true) {
    if (!currentUrl) {
      return { skipped: false, downloadedCover: null };
    }

    try {
      const downloadedCover = await metadataService.downloadCoverFromUrl(coverFile, currentUrl);
      return { skipped: false, downloadedCover };
    } catch (err) {
      const message = err?.message || String(err);
      console.warn(`[WARN] Cover image download failed: ${message}`);

      if (auto) {
        if (spotifyCoverUrl && spotifyCoverUrl !== currentUrl) {
          console.log('-- Fallback: trying Spotify cover image');
          currentUrl = spotifyCoverUrl;
          continue;
        }
        console.warn('[WARN] Continuing export without cover artwork (--auto mode).');
        return { skipped: false, downloadedCover: null };
      }

      const choices = [{ title: '[Retry] Retry downloading this cover image', value: 'retry' }];
      if (spotifyCoverUrl && spotifyCoverUrl !== currentUrl) {
        choices.push({ title: '[Fallback] Use Spotify cover image instead', value: 'spotify_cover' });
      }
      choices.push({ title: '[Fallback] Continue export without cover image', value: 'no_cover' }, { title: '[Pass] Skip / pass this track', value: 'pass' });

      let cancelled = false;
      const { coverAction } = await prompts(
        [
          {
            type: 'select',
            name: 'coverAction',
            message: 'Cover image download failed. Choose a fallback:',
            choices,
          },
        ],
        {
          onCancel: () => {
            cancelled = true;
          },
        },
      );

      if (cancelled || !coverAction) {
        throw new Error('Cover fallback selection was cancelled by user.');
      }
      if (coverAction === 'retry') {
        continue;
      }
      if (coverAction === 'spotify_cover') {
        currentUrl = spotifyCoverUrl;
        continue;
      }
      if (coverAction === 'no_cover') {
        return { skipped: false, downloadedCover: null };
      }
      if (coverAction === 'pass') {
        return { skipped: true, downloadedCover: null };
      }
    }
  }
};

/**
 * Process and export a single track (download, metadata match, cover, tag, copy).
 * @param {{
 *   youtubeVideoId?: string,
 *   spotifyTrackMeta?: any,
 *   artist?: string,
 *   title?: string,
 *   album?: string,
 *   outputFolder: string,
 *   provider: 'itunes' | 'spotify',
 *   spotifyFallback?: boolean,
 *   itunesUrl?: string,
 *   video: boolean,
 *   videoOnly: boolean,
 *   auto: boolean,
 * }} options
 * @returns {Promise<{ skipped: boolean }>}
 */
const processSingleTrack = async ({ youtubeVideoId = '', spotifyTrackMeta = null, artist = '', title = '', album = '', outputFolder, provider, spotifyFallback = false, itunesUrl = '', video, videoOnly, auto }) => {
  const metadataService = provider === 'spotify' ? spotifyService : itunesService;
  const providerLabel = provider === 'spotify' ? 'Spotify' : 'iTunes';

  let rawVideoFile = null;
  let rawAudioFile = null;
  let taggedAudioFile = null;
  let taggedVideoFile = null;
  let downloadedCover = null;

  try {
    let resolvedYoutubeVideoId = youtubeVideoId;

    if (spotifyTrackMeta && !resolvedYoutubeVideoId) {
      const ytResolution = await resolveYoutubeSourceForSpotifyTrack(spotifyTrackMeta, { artist, title, auto });
      if (ytResolution.skipped) {
        console.log('-- Track skipped at YouTube source step.');
        return { skipped: true };
      }
      resolvedYoutubeVideoId = ytResolution.youtubeVideoId;
    }

    console.log('-- Fetch YouTube oEmbed metadata');
    const oembedMetadata = await ytdlService.getOembedMetadata(resolvedYoutubeVideoId);
    const tempArtist = artist || spotifyTrackMeta?.artist || oembedMetadata.artist || 'yt';
    const tempTitle = title || spotifyTrackMeta?.title || oembedMetadata.title || 'media';

    let ytDlpMetadata = { artist: '', title: '', album: '', isArtTrack: false };

    if (video) {
      const videoResult = await ytdlService.downloadVideoFromVideoId(resolvedYoutubeVideoId, tempArtist, tempTitle);
      rawVideoFile = videoResult.filePath;
      ytDlpMetadata = videoResult.ytDlpMetadata;

      if (!videoOnly) {
        console.log('-- Extract best quality audio from downloaded video');
        rawAudioFile = path.join(cacheDir, `${sanitizeFileName(`${tempArtist}_${tempTitle}`) || 'audio'}.extracted.m4a`);
        await extractAudioFromVideo(rawVideoFile, rawAudioFile);
      }
    } else {
      const audioResult = await ytdlService.downloadAudioFromVideoId(resolvedYoutubeVideoId, tempArtist, tempTitle);
      rawAudioFile = audioResult.filePath;
      ytDlpMetadata = audioResult.ytDlpMetadata;
    }

    if (!ytDlpMetadata.isArtTrack) {
      console.warn('[WARN] Source does not appear to be a YouTube Music Art Track ("Provided to YouTube by ..."). Music videos or reuploads may fail iTunes Match fingerprinting.');
    }

    const mediaForDuration = rawAudioFile || rawVideoFile;
    const audioDurationSec = mediaForDuration ? await getMediaDuration(mediaForDuration) : null;

    const merged = ytdlService.mergeMetadata(
      {
        artist: artist || spotifyTrackMeta?.artist || '',
        title: title || spotifyTrackMeta?.title || '',
        album: album || spotifyTrackMeta?.album || '',
      },
      oembedMetadata,
      ytDlpMetadata,
    );

    let searchResults = [];
    let searchQuery = {
      artist: merged.artist,
      title: merged.title,
      album: merged.album,
    };

    if (provider === 'itunes' && itunesUrl) {
      console.log('-- Lookup tags from iTunes URL/ID');
      searchResults = await itunesService.lookupByUrlOrId(itunesUrl);
    } else if (provider === 'spotify' && spotifyTrackMeta && spotifyTrackMeta.artist && spotifyTrackMeta.title && (spotifyTrackMeta.album || auto)) {
      console.log('-- Using tags from Spotify track metadata');
      searchResults = [spotifyTrackMeta];
    } else {
      if (!auto) {
        searchQuery = await promptTrackMetadata(searchQuery);
      }

      if (!searchQuery.artist || !searchQuery.title) {
        if (auto) {
          throw new Error(`Both artist and track title are required to search ${providerLabel}.`);
        }
        console.warn(`[WARN] Incomplete metadata (${searchQuery.artist || '?'} - ${searchQuery.title || '?'}) for ${providerLabel} search.`);
        searchResults = [];
      } else {
        console.log(`-- Get tags from ${providerLabel}`);
        searchResults = await metadataService.searchForItem({
          artist: searchQuery.artist,
          album: searchQuery.album,
          track: searchQuery.title,
        });
      }
    }

    let selectedTags = null;
    let activeTagService = metadataService;

    if (auto && searchResults.length === 0) {
      if (provider === 'itunes' && spotifyFallback) {
        const fb = await trySpotifyFallbackTags({ searchQuery, spotifyTrackMeta, audioDurationSec, auto: true });
        if (fb.matched) {
          selectedTags = fb.tags;
          activeTagService = spotifyService;
        }
      }
      if (!selectedTags) {
        throw new Error(`No tracks found on ${providerLabel} for "${searchQuery.artist} - ${searchQuery.title}".`);
      }
    }

    while (!selectedTags) {
      while (searchResults.length === 0) {
        console.warn(`[WARN] No tracks found on ${providerLabel} for current metadata.`);
        const choices = [{ title: '[Retry] Refine artist / title / album query', value: 'query' }];
        if (provider === 'itunes') {
          choices.push({ title: '[Other] Enter an Apple Music / iTunes URL or ID', value: 'url' }, { title: '[Fallback] Switch to Spotify metadata', value: 'spotify_fallback' });
        }
        choices.push({ title: '[Fallback] Use local YouTube/Spotify metadata without store tags', value: 'local_fallback' }, { title: '[Pass] Skip / pass this track', value: 'pass' });

        let cancelled = false;
        const { retryMode } = await prompts(
          [
            {
              type: 'select',
              name: 'retryMode',
              message: `No match on ${providerLabel}. Choose a fallback or retry:`,
              choices,
            },
          ],
          {
            onCancel: () => {
              cancelled = true;
            },
          },
        );
        if (cancelled || !retryMode) {
          throw new Error(`${providerLabel} search retry was cancelled by user.`);
        }

        if (retryMode === 'pass') {
          console.log('-- Track skipped at metadata search step.');
          return { skipped: true };
        }
        if (retryMode === 'local_fallback') {
          selectedTags = buildLocalFallbackTags(searchQuery, spotifyTrackMeta);
          break;
        }
        if (retryMode === 'spotify_fallback') {
          const fb = await trySpotifyFallbackTags({ searchQuery, spotifyTrackMeta, audioDurationSec, auto: false });
          if (fb.matched) {
            selectedTags = fb.tags;
            activeTagService = spotifyService;
            break;
          }
          if (fb.action === 'pass') {
            console.log('-- Track skipped at Spotify fallback step.');
            return { skipped: true };
          }
          if (fb.action === 'local_fallback') {
            selectedTags = buildLocalFallbackTags(searchQuery, spotifyTrackMeta);
            break;
          }
          continue;
        }
        if (retryMode === 'url') {
          const manualUrl = await itunesService.promptForUrlOrId();
          if (manualUrl) {
            try {
              searchResults = await itunesService.lookupByUrlOrId(manualUrl);
            } catch (err) {
              console.warn(`[WARN] ${err.message || err}`);
            }
          }
          continue;
        }

        searchQuery = await promptTrackMetadata(searchQuery, true);
        if (!searchQuery.artist && !searchQuery.title && !searchQuery.album) {
          console.warn('[WARN] Search query is empty.');
          continue;
        }
        searchResults = await metadataService.searchForItem({
          artist: searchQuery.artist,
          album: searchQuery.album,
          track: searchQuery.title,
        });
      }

      if (selectedTags) {
        break;
      }

      const selection = await metadataService.selectTagsFromResults(searchResults, { audioDurationSec, auto, allowActions: true });
      if (selection && typeof selection === 'object' && 'action' in selection) {
        if (selection.action === 'pass') {
          console.log('-- Track skipped at tag selection step.');
          return { skipped: true };
        }
        if (selection.action === 'local_fallback') {
          selectedTags = buildLocalFallbackTags(searchQuery, spotifyTrackMeta);
          break;
        }
        if (selection.action === 'spotify_fallback') {
          const fb = await trySpotifyFallbackTags({ searchQuery, spotifyTrackMeta, audioDurationSec, auto: false });
          if (fb.matched) {
            selectedTags = fb.tags;
            activeTagService = spotifyService;
            break;
          }
          if (fb.action === 'pass') {
            console.log('-- Track skipped at Spotify fallback step.');
            return { skipped: true };
          }
          if (fb.action === 'local_fallback') {
            selectedTags = buildLocalFallbackTags(searchQuery, spotifyTrackMeta);
            break;
          }
          continue;
        }
        if (selection.action === 'retry') {
          searchQuery = await promptTrackMetadata(searchQuery, true);
          if (!searchQuery.artist && !searchQuery.title && !searchQuery.album) {
            searchResults = [];
            continue;
          }
          searchResults = await metadataService.searchForItem({
            artist: searchQuery.artist,
            album: searchQuery.album,
            track: searchQuery.title,
          });
          continue;
        }
      }

      selectedTags = selection;
    }

    console.log('Selected:', selectedTags);

    console.log('-- Download cover image');
    const coverResult = await downloadCoverWithFallback(activeTagService, selectedTags.coverUrl, {
      spotifyCoverUrl: spotifyTrackMeta?.coverUrl || null,
      auto,
    });
    if (coverResult.skipped) {
      console.log('-- Track skipped at cover download step.');
      return { skipped: true };
    }
    downloadedCover = coverResult.downloadedCover;

    const trackTag = selectedTags.trackCount ? `${selectedTags.trackNumber}/${selectedTags.trackCount}` : selectedTags.trackNumber;
    const discTag = selectedTags.discCount ? `${selectedTags.discNumber || 1}/${selectedTags.discCount}` : selectedTags.discNumber;

    const metadata = {
      title: selectedTags.title,
      artist: selectedTags.artist,
      album_artist: selectedTags.albumArtist || selectedTags.artist,
      album: selectedTags.album,
      date: selectedTags.releaseYear,
      track: trackTag,
      disc: discTag,
      genre: selectedTags.genre,
    };

    const trackPrefix = String(selectedTags.trackNumber || 1).padStart(2, '0');
    const safeOutputName = sanitizeFileName(`${trackPrefix} ${selectedTags.artist} - ${selectedTags.title}`) || 'export';

    await mkdir(outputFolder, { recursive: true });

    if (!videoOnly && rawAudioFile) {
      console.log('-- Write tags to audio file (.m4a)');
      const audioFileName = `${safeOutputName}.m4a`;
      taggedAudioFile = path.join(cacheDir, audioFileName);
      await writeTagsToAudioFile(rawAudioFile, downloadedCover, metadata, taggedAudioFile);

      const audioDestination = path.join(outputFolder, audioFileName);
      await copyFile(taggedAudioFile, audioDestination);
      console.log(`Exported audio: ${audioDestination}`);
    }

    if (video && rawVideoFile) {
      console.log('-- Write tags to video file (.mp4)');
      const videoFileName = `${safeOutputName}.mp4`;
      taggedVideoFile = path.join(cacheDir, videoFileName);
      await writeTagsToVideoFile(rawVideoFile, downloadedCover, metadata, taggedVideoFile);

      const videoDestination = path.join(outputFolder, videoFileName);
      await copyFile(taggedVideoFile, videoDestination);
      console.log(`Exported video: ${videoDestination}`);
    }

    return { skipped: false };
  } finally {
    await safeRemove(rawVideoFile);
    await safeRemove(rawAudioFile);
    await safeRemove(taggedAudioFile);
    await safeRemove(taggedVideoFile);
    await safeRemove(downloadedCover);
  }
};

const main = async () => {
  console.time('exec_time');

  const userInput = await resolveTrackInput();
  if (userInput.help) {
    console.log(HELP_TEXT);
    return;
  }

  const { youtubeVideoId, spotifyTrackId, spotifyPlaylistId, artist, title, album, outputFolder, provider, spotifyFallback, itunesUrl, video, videoOnly, auto } = userInput;
  const metadataService = provider === 'spotify' ? spotifyService : itunesService;
  console.log(JSON.stringify(userInput, null, 2));

  await metadataService.init();

  if (spotifyPlaylistId) {
    console.log('-- Fetch Spotify playlist metadata');
    const playlist = await spotifyService.getPlaylistByUrlOrId(spotifyPlaylistId);
    for (const line of formatSpotifyPlaylistDetails(playlist)) {
      console.log(line);
    }

    const playlistFolderName = sanitizeFileName(playlist.name) || 'spotify-playlist';
    const playlistOutputFolder = path.join(outputFolder, playlistFolderName);
    let succeeded = 0;
    const skippedTracks = [];
    const failures = [];

    for (let i = 0; i < playlist.tracks.length; i += 1) {
      const track = playlist.tracks[i];
      console.log(`\n=== [${i + 1}/${playlist.tracks.length}] ${track.artist} - ${track.title} ===`);
      console.log('Spotify track:', {
        id: track.id || '(none)',
        title: track.title,
        artists: track.allArtists?.length ? track.allArtists : [track.artist],
        album: track.album || '(none)',
        releaseYear: track.releaseYear ?? '(none)',
        duration: track.duration,
        isrc: track.isrc || '(none)',
      });
      try {
        const result = await processSingleTrack({
          spotifyTrackMeta: track,
          outputFolder: playlistOutputFolder,
          provider,
          spotifyFallback,
          video,
          videoOnly,
          auto,
        });
        if (result?.skipped) {
          skippedTracks.push({ index: i + 1, track: `${track.artist} - ${track.title}` });
        } else {
          succeeded += 1;
        }
      } catch (err) {
        const message = err?.message || String(err);
        console.error(`[ERROR] Track ${i + 1}/${playlist.tracks.length} failed (${track.artist} - ${track.title}): ${message}`);
        failures.push({ index: i + 1, track: `${track.artist} - ${track.title}`, error: message });
      }
    }

    console.log(`\n=== Playlist export complete: ${succeeded}/${playlist.tracks.length} succeeded, ${skippedTracks.length} skipped, ${failures.length} failed ===`);
    if (skippedTracks.length > 0) {
      for (const skipped of skippedTracks) {
        console.log(`  [SKIP] #${skipped.index} ${skipped.track}`);
      }
    }
    if (failures.length > 0) {
      for (const failure of failures) {
        console.error(`  - #${failure.index} ${failure.track}: ${failure.error}`);
      }
      if (succeeded === 0) {
        process.exitCode = 1;
      }
    }
    console.timeEnd('exec_time');
    return;
  }

  let spotifyTrackMeta = null;
  if (spotifyTrackId) {
    console.log('-- Fetch Spotify track metadata');
    spotifyTrackMeta = await spotifyService.getTrackByUrlOrId(spotifyTrackId);
    console.log('Spotify track:', {
      title: spotifyTrackMeta.title,
      artists: spotifyTrackMeta.allArtists?.length ? spotifyTrackMeta.allArtists : [spotifyTrackMeta.artist],
      album: spotifyTrackMeta.album,
      duration: spotifyTrackMeta.duration,
      isrc: spotifyTrackMeta.isrc || '(none)',
    });
  }

  await processSingleTrack({
    youtubeVideoId,
    spotifyTrackMeta,
    artist,
    title,
    album,
    outputFolder,
    provider,
    spotifyFallback,
    itunesUrl,
    video,
    videoOnly,
    auto,
  });

  console.timeEnd('exec_time');
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}

module.exports = {
  buildLocalFallbackTags,
  formatSpotifyPlaylistDetails,
  parseCliArgs,
};
