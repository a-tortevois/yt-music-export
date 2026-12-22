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

/**
 * Parse CLI arguments (`--youtube-video-id`, `--youtubeVideoId`, `--spotify-track-id`, `--spotifyTrackId`, `--artist`, `--title`, `--album`, `--output`, `--provider`, `--itunes-url`, `--video`, `--video-only`).
 * Legacy aliases `--videoId`, `--url`, `--spotify-url`, `--spotifyUrl` are also supported.
 * Supports positional first arg as YouTube videoId/url or Spotify track ID/URL/URI for convenience.
 * @param {string[]} argv
 * @returns {{ youtubeVideoId: string, spotifyTrackId: string, artist: string, title: string, album: string, output: string, provider: string, itunesUrl: string, video: boolean | undefined, videoOnly: boolean | undefined }}
 */
const parseCliArgs = (argv) => {
  const result = {
    youtubeVideoId: '',
    spotifyTrackId: '',
    artist: '',
    title: '',
    album: '',
    output: '',
    provider: '',
    itunesUrl: '',
    video: undefined,
    videoOnly: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--') && !result.youtubeVideoId && !result.spotifyTrackId) {
      if (spotifyService.isSpotifyTrackInput(arg)) {
        result.spotifyTrackId = arg;
      } else {
        result.youtubeVideoId = arg;
      }
      continue;
    }
    const [flag, inlineValue] = arg.split('=', 2);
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

    const value = inlineValue !== undefined ? inlineValue : argv[i + 1];
    if (inlineValue === undefined && value !== undefined && !value.startsWith('--')) {
      i += 1;
    }
    if (key === 'youtube-video-id' || key === 'youtubeVideoId' || key === 'url' || key === 'videoId') {
      result.youtubeVideoId = value || '';
    } else if (key === 'spotify-track-id' || key === 'spotifyTrackId' || key === 'spotify-url' || key === 'spotifyUrl') {
      result.spotifyTrackId = value || '';
    } else if (key === 'itunes-url' || key === 'itunesUrl') {
      result.itunesUrl = value || '';
    } else if (key in result) {
      result[key] = value || '';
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

  let infoJson = {};
  try {
    infoJson = JSON.parse((await readFile(path.join(__dirname, 'info.json'))).toString());
  } catch {
    infoJson = {};
  }

  let youtubeVideoId = cliArgs.youtubeVideoId || infoJson.youtubeVideoId || infoJson.videoId || '';
  let spotifyTrackId = String(cliArgs.spotifyTrackId || infoJson.spotifyTrackId || infoJson.spotifyUrl || '').trim();
  const artist = cliArgs.artist || infoJson.artist || '';
  const title = cliArgs.title || infoJson.title || '';
  const album = cliArgs.album || infoJson.album || '';
  const outputFolder = cliArgs.output || infoJson.output || defaultOutputFolder;
  const provider = String(cliArgs.provider || infoJson.provider || process.env.METADATA_PROVIDER || 'itunes')
    .trim()
    .toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    throw new Error(`Unsupported metadata provider "${provider}". Expected "itunes" or "spotify".`);
  }
  const itunesUrl = String(cliArgs.itunesUrl || infoJson.itunesUrl || '').trim();
  const videoOnly = cliArgs.videoOnly ?? Boolean(infoJson.videoOnly);
  const video = videoOnly || (cliArgs.video ?? Boolean(infoJson.video));

  if (youtubeVideoId && !spotifyTrackId && spotifyService.isSpotifyTrackInput(youtubeVideoId)) {
    spotifyTrackId = youtubeVideoId.trim();
    youtubeVideoId = '';
  }

  if (!youtubeVideoId && !spotifyTrackId) {
    let cancelled = false;
    const answers = await prompts([{ type: 'text', name: 'sourceInput', message: 'YouTube videoId/URL or Spotify track ID/URL:' }], {
      onCancel: () => {
        cancelled = true;
      },
    });
    if (cancelled) {
      throw new Error('Input cancelled by user.');
    }
    const rawSource = String(answers.sourceInput || '').trim();
    if (spotifyService.isSpotifyTrackInput(rawSource)) {
      spotifyTrackId = rawSource;
    } else {
      youtubeVideoId = rawSource;
    }
  }

  if (!youtubeVideoId.trim() && !spotifyTrackId.trim()) {
    throw new Error('No YouTube videoId/URL or Spotify track ID/URL provided!');
  }

  return {
    youtubeVideoId: youtubeVideoId.trim(),
    spotifyTrackId: spotifyTrackId.trim(),
    artist: artist.trim(),
    title: title.trim(),
    album: album.trim(),
    outputFolder,
    provider,
    itunesUrl,
    video,
    videoOnly,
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

const main = async () => {
  console.time('exec_time');

  const userInput = await resolveTrackInput();
  const { spotifyTrackId, outputFolder, provider, itunesUrl, video, videoOnly } = userInput;
  const metadataService = provider === 'spotify' ? spotifyService : itunesService;
  const providerLabel = provider === 'spotify' ? 'Spotify' : 'iTunes';
  console.log(JSON.stringify(userInput, null, 2));

  let rawVideoFile = null;
  let rawAudioFile = null;
  let taggedAudioFile = null;
  let taggedVideoFile = null;
  let downloadedCover = null;

  try {
    await metadataService.init();

    let resolvedYoutubeVideoId = userInput.youtubeVideoId;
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

      if (!resolvedYoutubeVideoId) {
        const ytCandidates = await ytdlService.searchYoutubeCandidates({
          artist: userInput.artist || spotifyTrackMeta.artist,
          title: userInput.title || spotifyTrackMeta.title,
          allArtists: spotifyTrackMeta.allArtists,
          isrc: spotifyTrackMeta.isrc,
          durationMs: spotifyTrackMeta.durationMs,
        });
        if (ytCandidates.length === 0) {
          throw new Error(`No YouTube results found for Spotify track "${spotifyTrackMeta.artist} - ${spotifyTrackMeta.title}".`);
        }
        resolvedYoutubeVideoId = await ytdlService.selectYoutubeCandidate(ytCandidates);
      }
    }

    console.log('-- Fetch YouTube oEmbed metadata');
    const oembedMetadata = await ytdlService.getOembedMetadata(resolvedYoutubeVideoId);
    const tempArtist = userInput.artist || spotifyTrackMeta?.artist || oembedMetadata.artist || 'yt';
    const tempTitle = userInput.title || spotifyTrackMeta?.title || oembedMetadata.title || 'media';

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
        artist: userInput.artist || spotifyTrackMeta?.artist || '',
        title: userInput.title || spotifyTrackMeta?.title || '',
        album: userInput.album || spotifyTrackMeta?.album || '',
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
    } else if (provider === 'spotify' && spotifyTrackMeta && spotifyTrackMeta.artist && spotifyTrackMeta.title) {
      console.log('-- Using tags from Spotify track URL');
      searchResults = [spotifyTrackMeta];
    } else {
      searchQuery = await promptTrackMetadata(searchQuery);

      if (!searchQuery.artist || !searchQuery.title) {
        throw new Error(`Both artist and track title are required to search ${providerLabel}.`);
      }

      console.log(`-- Get tags from ${providerLabel}`);
      searchResults = await metadataService.searchForItem({
        artist: searchQuery.artist,
        album: searchQuery.album,
        track: searchQuery.title,
      });
    }

    while (searchResults.length === 0) {
      console.warn(`[WARN] No tracks found on ${providerLabel} for current metadata. Please refine your search query.`);
      if (provider === 'itunes') {
        let cancelled = false;
        const { retryMode } = await prompts(
          [
            {
              type: 'select',
              name: 'retryMode',
              message: 'How would you like to retry iTunes search?',
              choices: [
                { title: 'Refine artist / title / album query', value: 'query' },
                { title: 'Enter an Apple Music / iTunes URL or ID', value: 'url' },
              ],
            },
          ],
          {
            onCancel: () => {
              cancelled = true;
            },
          },
        );
        if (cancelled || !retryMode) {
          throw new Error('iTunes search retry was cancelled by user.');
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
      }

      searchQuery = await promptTrackMetadata(searchQuery, true);
      if (!searchQuery.artist && !searchQuery.title && !searchQuery.album) {
        throw new Error(`No search criteria provided for ${providerLabel}.`);
      }
      searchResults = await metadataService.searchForItem({
        artist: searchQuery.artist,
        album: searchQuery.album,
        track: searchQuery.title,
      });
    }

    const selectedTags = await metadataService.selectTagsFromResults(searchResults, { audioDurationSec });
    console.log('Selected:', selectedTags);

    console.log('-- Download cover image');
    downloadedCover = await metadataService.downloadCoverFromUrl(coverFile, selectedTags.coverUrl);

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
  } finally {
    await safeRemove(rawVideoFile);
    await safeRemove(rawAudioFile);
    await safeRemove(taggedAudioFile);
    await safeRemove(taggedVideoFile);
    await safeRemove(downloadedCover);
  }

  console.timeEnd('exec_time');
};

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
