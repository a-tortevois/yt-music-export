const { mkdir, readFile, readdir } = require('node:fs/promises');
const path = require('node:path');

const { isFileExists, safeRemove, sanitizeFileName } = require('../helpers/fsHelper');
const { SEARCH_LIMIT, getDurationDelta } = require('../helpers/mediaHelper');
const { fetchWithTimeout, urlHasHostname } = require('../helpers/networkHelper');
const {
  ARTIST_DASH_TITLE,
  BRACKETED_TITLE_NOISE,
  LINE_BREAK,
  TOPIC_CHANNEL,
  TOPIC_SUFFIX,
  TRAILING_TITLE_NOISE,
  VEVO_SUFFIX,
  WHITESPACE_RUN,
  YOUTUBE_HOSTNAME,
  YOUTUBE_URL_VIDEO_ID,
  YOUTUBE_VIDEO_ID,
  YOUTU_BE_HOSTNAME,
  YTDLP_WARNING_LINE,
} = require('../helpers/patterns');
const { execCommand } = require('../helpers/processHelper');
const { createProgressBar } = require('../helpers/progressHelper');
const { normalizeText } = require('../helpers/textHelper');

const youtubeBaseUrl = 'https://www.youtube.com';

/**
 * @param {string} videoId
 * @returns {string}
 */
const toWatchUrl = (videoId) => `${youtubeBaseUrl}/watch?v=${videoId}`;

const JS_RUNTIME_ARGS = ['--js-runtimes', 'deno', '--js-runtimes', `node:${process.execPath}`];

/**
 * @typedef {object} ytMetadata
 * @property {string} title
 * @property {string} artist
 * @property {string} album
 * @property {boolean} [isArtTrack]
 */

/**
 * @typedef {object} OembedMetadata
 * @property {string} rawTitle
 * @property {string} authorName
 * @property {string} artist
 * @property {string} title
 * @property {string} album
 */

/**
 * @class
 */
class YoutubeDownloadService {
  /**
   * @returns {YoutubeDownloadService}
   */
  static getInstance() {
    if (!this.instance) {
      this.instance = new YoutubeDownloadService();
    }
    return this.instance;
  }

  /**
   * Run a `yt-dlp --flat-playlist --dump-json` search query and parse candidate entries.
   * @private
   * @param {string} searchSpec
   * @returns {Promise<Array<{ id: string, url: string, title: string, channel: string, durationSec: number | null, description: string, isArtTrack: boolean, viewCount: number }>>}
   */
  async runYoutubeSearch(searchSpec) {
    const args = ['--flat-playlist', '--dump-json', '--no-warnings', ...JS_RUNTIME_ARGS, searchSpec];
    const stdout = await execCommand('yt-dlp', args);
    const entries = [];

    for (const rawLine of stdout.split(LINE_BREAK)) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) {
        continue;
      }
      try {
        const entry = JSON.parse(line);
        const id = String(entry.id || '').trim();
        if (!id) {
          continue;
        }
        const channel = String(entry.channel || entry.uploader || '').trim();
        const description = String(entry.description || '');
        const isArtTrack = description.includes('Provided to YouTube by') || TOPIC_CHANNEL.test(channel);
        const durationSec = Number.isFinite(Number(entry.duration)) && Number(entry.duration) > 0 ? Number(entry.duration) : null;
        entries.push({
          id,
          url: String(entry.webpage_url || entry.url || toWatchUrl(id)),
          title: String(entry.title || '').trim(),
          channel,
          durationSec,
          description,
          isArtTrack,
          viewCount: Number(entry.view_count) || 0,
        });
      } catch {
        // Ignore malformed JSON lines from yt-dlp
      }
    }

    return entries;
  }

  /**
   * Search YouTube for tracks matching metadata (ISRC first when available, then artist + title),
   * ranking YouTube Music Art Tracks and duration matches at the top (returns up to 25 candidates).
   * @param {{ artist?: string, title?: string, allArtists?: string[], isrc?: string, durationMs?: number, referenceLabel?: string }} query
   * @returns {Promise<Array<{ id: string, url: string, title: string, channel: string, durationSec: number | null, isArtTrack: boolean, deltaSec: number | null, isDurationMismatch: boolean, deltaLabel: string, displayDelta: string, referenceLabel: string }>>}
   */
  async searchYoutubeCandidates({ artist = '', title = '', allArtists = [], isrc = '', durationMs = 0, referenceLabel = 'reference' }) {
    const targetDurationMs = Number(durationMs) > 0 ? Number(durationMs) : null;
    const cleanArtist = String(artist || '').trim();
    const cleanTitle = String(title || '').trim();
    const cleanIsrc = String(isrc || '').trim();
    const artistString = Array.isArray(allArtists) && allArtists.length > 0 ? allArtists.join(' ') : cleanArtist;
    const textQuery = [artistString, cleanTitle].filter(Boolean).join(' ').trim();

    if (!cleanIsrc && !textQuery) {
      throw new Error('Cannot search YouTube: both ISRC and artist/title metadata are empty.');
    }

    const searchTasks = [];
    if (cleanIsrc) {
      console.log(`-- Searching YouTube by ISRC (${cleanIsrc})`);
      searchTasks.push(
        this.runYoutubeSearch(`ytsearch5:${cleanIsrc}`).then(
          (items) => ({ ok: true, items }),
          (err) => ({ ok: false, err }),
        ),
      );
    }
    if (textQuery) {
      console.log(`-- Searching YouTube by metadata (${textQuery})`);
      searchTasks.push(
        this.runYoutubeSearch(`ytsearch${SEARCH_LIMIT}:${textQuery}`).then(
          (items) => ({ ok: true, items }),
          (err) => ({ ok: false, err }),
        ),
      );
    }

    const settled = await Promise.all(searchTasks);
    const allFailed = settled.length > 0 && settled.every((r) => !r.ok);
    if (allFailed) {
      throw settled[0].err;
    }

    const batches = settled.filter((r) => r.ok).map((r) => r.items);
    for (const r of settled) {
      if (!r.ok) {
        console.warn(`[WARN] Partial YouTube search failed: ${r.err?.message || r.err}`);
      }
    }
    const deduped = new Map();
    for (const batch of batches) {
      for (const item of batch) {
        if (!deduped.has(item.id)) {
          deduped.set(item.id, item);
        }
      }
    }

    const candidates = [...deduped.values()].map((item, originalIndex) => {
      const comparison = getDurationDelta(item.durationSec, targetDurationMs, referenceLabel);
      const isDurationMismatch = comparison.isMismatch;

      let bucket = 3;
      if (item.isArtTrack && !isDurationMismatch) {
        bucket = 0;
      } else if (!isDurationMismatch && comparison.deltaSec !== null) {
        bucket = 1;
      } else if (item.isArtTrack) {
        bucket = 2;
      }

      return {
        ...item,
        originalIndex,
        deltaSec: comparison.deltaSec,
        isDurationMismatch,
        deltaLabel: comparison.label,
        displayDelta: comparison.displayText,
        referenceLabel,
        bucket,
      };
    });

    candidates.sort((a, b) => {
      if (a.bucket !== b.bucket) {
        return a.bucket - b.bucket;
      }
      if (a.deltaSec !== null && b.deltaSec !== null) {
        const absDiff = Math.abs(a.deltaSec) - Math.abs(b.deltaSec);
        if (Math.abs(absDiff) > 0.5) {
          return absDiff;
        }
      }
      return a.originalIndex - b.originalIndex;
    });

    return candidates.slice(0, SEARCH_LIMIT);
  }

  /**
   * Check whether an input looks like a YouTube URL (`youtube.com`, `youtu.be`, `music.youtube.com`).
   * @param {string} input
   * @returns {boolean}
   */
  isYoutubeUrl(input) {
    return urlHasHostname(input, YOUTUBE_HOSTNAME);
  }

  /**
   * Extract a normalized YouTube video ID from a raw ID or YouTube URL (`watch?v=`, `youtu.be/`, `/shorts/`, `/embed/`, `music.youtube.com`).
   * @param {string} input
   * @returns {{ videoId: string, canonicalUrl: string }}
   */
  parseYoutubeVideoUrl(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error('No YouTube videoId or URL provided.');
    }

    if (YOUTUBE_VIDEO_ID.test(trimmed)) {
      return {
        videoId: trimmed,
        canonicalUrl: toWatchUrl(trimmed),
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid YouTube video URL or ID: "${trimmed}"`);
    }

    if (!YOUTUBE_HOSTNAME.test(parsedUrl.hostname)) {
      throw new Error(`Unsupported YouTube hostname: "${parsedUrl.hostname}"`);
    }

    let videoId = '';
    if (YOUTU_BE_HOSTNAME.test(parsedUrl.hostname)) {
      videoId = parsedUrl.pathname.split('/').filter(Boolean)[0] || '';
    } else {
      videoId = parsedUrl.searchParams.get('v') || '';
      if (!videoId) {
        const segments = parsedUrl.pathname.split('/').filter(Boolean);
        const markerIndex = segments.findIndex((seg) => ['shorts', 'embed', 'live', 'v'].includes(seg.toLowerCase()));
        if (markerIndex !== -1 && segments[markerIndex + 1]) {
          videoId = segments[markerIndex + 1];
        }
      }
    }

    if (!videoId || !YOUTUBE_URL_VIDEO_ID.test(videoId)) {
      throw new Error(`Could not extract a YouTube video ID from URL: "${trimmed}"`);
    }

    return {
      videoId,
      canonicalUrl: toWatchUrl(videoId),
    };
  }

  /**
   * @param {string} authorName
   * @returns {string}
   */
  cleanAuthorName(authorName) {
    return String(authorName || '')
      .replace(TOPIC_SUFFIX, '')
      .replace(VEVO_SUFFIX, '')
      .trim();
  }

  /**
   * Strip common YouTube noise tags from video titles.
   * @param {string} rawTitle
   * @returns {string}
   */
  cleanYoutubeTitle(rawTitle) {
    return String(rawTitle || '')
      .replace(BRACKETED_TITLE_NOISE, '')
      .replace(TRAILING_TITLE_NOISE, '')
      .replace(WHITESPACE_RUN, ' ')
      .trim();
  }

  /**
   * Parse artist & title from YouTube oEmbed title and author_name.
   * @param {string} rawTitle
   * @param {string} authorName
   * @returns {OembedMetadata}
   */
  parseTitleAndAuthor(rawTitle, authorName) {
    const cleanedTitle = this.cleanYoutubeTitle(rawTitle);
    const cleanedAuthor = this.cleanAuthorName(authorName);

    const dashMatch = cleanedTitle.match(ARTIST_DASH_TITLE);
    if (dashMatch) {
      return {
        rawTitle: String(rawTitle || ''),
        authorName: String(authorName || ''),
        artist: dashMatch[1].trim(),
        title: dashMatch[2].trim(),
        album: '',
      };
    }

    return {
      rawTitle: String(rawTitle || ''),
      authorName: String(authorName || ''),
      artist: cleanedAuthor,
      title: cleanedTitle,
      album: '',
    };
  }

  /**
   * Fetch quick metadata from YouTube oEmbed endpoint and validate URL accessibility.
   * @param {string} videoIdOrUrl
   * @returns {Promise<OembedMetadata>}
   */
  async getOembedMetadata(videoIdOrUrl) {
    const videoUrl = this.parseYoutubeVideoUrl(videoIdOrUrl).canonicalUrl;
    const oembedUrl = `${youtubeBaseUrl}/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;

    const emptyMetadata = { rawTitle: '', authorName: '', artist: '', title: '', album: '' };
    let response;
    try {
      response = await fetchWithTimeout(oembedUrl, { method: 'GET' }, 'YouTube oEmbed network error');
    } catch (err) {
      console.warn(`[WARN] ${err.message}. Continuing with yt-dlp.`);
      return emptyMetadata;
    }
    if (response.status === 404 || response.status === 400) {
      throw new Error(`YouTube video not found or invalid URL (${response.status}): ${videoUrl}`);
    }
    if (response.status === 401 || response.status === 403) {
      console.warn(`[WARN] YouTube oEmbed unavailable (${response.status} - embedding may be disabled). Falling back to yt-dlp metadata.`);
      return emptyMetadata;
    }
    if (!response.ok) {
      console.warn(`[WARN] YouTube oEmbed request failed (${response.status} ${response.statusText}). Continuing with yt-dlp.`);
      return emptyMetadata;
    }

    const data = await response.json();
    const parsed = this.parseTitleAndAuthor(data.title, data.author_name);
    console.log('YouTube oEmbed:', { rawTitle: parsed.rawTitle, authorName: parsed.authorName, artist: parsed.artist, title: parsed.title });
    return parsed;
  }
  /**
   * Extract structured music metadata from yt-dlp .info.json.
   * @param {*} ytInfoJson
   * @returns {ytMetadata}
   */
  extractStructuredMetadata(ytInfoJson) {
    if (!ytInfoJson || typeof ytInfoJson !== 'object') {
      return { artist: '', title: '', album: '', isArtTrack: false };
    }

    let title = String(ytInfoJson.track || '').trim();
    let artist = String(ytInfoJson.artist || (Array.isArray(ytInfoJson.artists) ? ytInfoJson.artists[0] : '') || '').trim();
    let album = String(ytInfoJson.album || '').trim();
    const isArtTrack = typeof ytInfoJson.description === 'string' && ytInfoJson.description.includes('Provided to YouTube by');

    if ((!title || !artist || !album) && isArtTrack) {
      const lines = ytInfoJson.description
        .split(LINE_BREAK)
        .map((line) => line.trim())
        .filter(Boolean);
      const trackLineIndex = lines.findIndex((line) => line.includes('·'));
      if (trackLineIndex !== -1) {
        const parts = lines[trackLineIndex].split('·').map((part) => part.trim());
        if (!title && parts[0]) {
          title = parts[0];
        }
        if (!artist && parts[1]) {
          artist = parts[1];
        }
        if (!album && lines[trackLineIndex + 1] && !lines[trackLineIndex + 1].startsWith('℗')) {
          album = lines[trackLineIndex + 1];
        }
      }
    }

    return { artist, title, album, isArtTrack };
  }

  /**
   * Merge metadata following strict priority:
   * 1. User explicit values (CLI / info.json)
   * 2. Cleaned YouTube oEmbed
   * 3. yt-dlp structured .info.json
   * Logs a warning whenever non-empty values differ between layers.
   * @param {Partial<ytMetadata>} userMeta
   * @param {Partial<ytMetadata>} oembedMeta
   * @param {Partial<ytMetadata>} ytDlpMeta
   * @returns {{ artist: string, title: string, album: string, warnings: string[] }}
   */
  mergeMetadata(userMeta = {}, oembedMeta = {}, ytDlpMeta = {}) {
    const warnings = [];
    const resolved = { artist: '', title: '', album: '' };

    for (const field of ['artist', 'title', 'album']) {
      const layers = [
        { source: 'user', value: String(userMeta[field] || '').trim() },
        { source: 'oEmbed', value: String(oembedMeta[field] || '').trim() },
        { source: 'yt-dlp', value: String(ytDlpMeta[field] || '').trim() },
      ].filter((layer) => layer.value.length > 0);

      if (layers.length === 0) {
        resolved[field] = '';
        continue;
      }

      const winner = layers[0];
      resolved[field] = winner.value;

      const uniqueNormalized = new Set(layers.map((layer) => normalizeText(layer.value)));
      if (uniqueNormalized.size > 1) {
        const details = layers.map((layer) => `${layer.source}="${layer.value}"`).join(' vs ');
        const warning = `[WARN] Metadata mismatch for "${field}": ${details} -> keeping "${winner.value}" (from ${winner.source})`;
        console.warn(warning);
        warnings.push(warning);
      }
    }

    return { ...resolved, warnings };
  }

  /**
   * Run yt-dlp with a terminal progress bar parsed from structured stdout progress lines.
   * @private
   * @param {string[]} args
   * @returns {Promise<void>}
   */
  async runYtDlp(args) {
    const progressPrefix = '__YTDLP_PROGRESS__:';
    const ytDlpArgs = ['--newline', '--progress', '--progress-template', `download:${progressPrefix}%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.ext)s`, ...JS_RUNTIME_ARGS, ...args];

    let progressBar = createProgressBar('Downloading');
    let lastExt = '';

    const cleanField = (val) => {
      const trimmed = String(val || '').trim();
      return !trimmed || trimmed === 'NA' || trimmed === 'N/A' || trimmed === 'Unknown' ? '' : trimmed;
    };

    try {
      await execCommand('yt-dlp', ytDlpArgs, {
        onStdoutLine: (line) => {
          if (!line.startsWith(progressPrefix)) {
            return;
          }
          const payload = line.slice(progressPrefix.length);
          const [percentRaw, speedRaw, etaRaw, extRaw] = payload.split('|');
          const percent = Number.parseFloat(
            String(percentRaw || '')
              .replace('%', '')
              .trim(),
          );
          if (!Number.isFinite(percent)) {
            return;
          }

          const ext = cleanField(extRaw);
          if (ext && lastExt && ext !== lastExt && progressBar.getPercent() >= 0) {
            progressBar.complete();
            progressBar = createProgressBar(`Downloading (${ext})`);
          } else if (ext && !lastExt) {
            progressBar.setLabel(`Downloading (${ext})`);
          }
          if (ext) {
            lastExt = ext;
          }

          const speed = cleanField(speedRaw);
          const eta = cleanField(etaRaw);
          const details = [speed, eta ? `ETA ${eta}` : ''].filter(Boolean).join(' | ');

          progressBar.update(percent, details);
        },
        onStderrLine: (line) => {
          const trimmed = line.trim();
          if (trimmed && YTDLP_WARNING_LINE.test(trimmed)) {
            progressBar.clearLine();
            console.warn(trimmed);
          }
        },
      });
      if (progressBar.getPercent() >= 0) {
        progressBar.complete();
      }
    } finally {
      progressBar.stop();
    }
  }

  /**
   * Pre-download metadata probe for YouTube inputs (`oEmbed` + `yt-dlp --dump-single-json --skip-download`).
   * Gathers title, artist, album, Art Track status, and durationSec before iTunes matching without downloading media.
   * @param {string} videoIdOrUrl
   * @returns {Promise<{ videoId: string, url: string, oembed: OembedMetadata, ytDlp: ytMetadata, durationSec: number | null, durationMs: number | undefined, merged: { artist: string, title: string, album: string, warnings: string[] } }>}
   */
  async probeVideoMetadata(videoIdOrUrl) {
    const { videoId, canonicalUrl } = this.parseYoutubeVideoUrl(videoIdOrUrl);
    const oembed = await this.getOembedMetadata(canonicalUrl);

    let ytInfo = null;
    try {
      const args = ['--no-playlist', '--dump-single-json', '--skip-download', '--no-warnings', ...JS_RUNTIME_ARGS, canonicalUrl];
      const stdout = await execCommand('yt-dlp', args);
      ytInfo = JSON.parse(stdout);
    } catch (err) {
      console.warn(`[WARN] yt-dlp metadata probe failed (${err?.message || err}). Continuing with oEmbed metadata.`);
    }

    const ytDlp = this.extractStructuredMetadata(ytInfo);
    const rawDuration = Number(ytInfo?.duration);
    const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
    const durationMs = durationSec !== null ? Math.round(durationSec * 1000) : undefined;
    const merged = this.mergeMetadata({}, oembed, ytDlp);

    return {
      videoId,
      url: canonicalUrl,
      oembed,
      ytDlp,
      durationSec,
      durationMs,
      merged,
    };
  }

  /**
   * Remove any stale files matching a prefix in `workDir` before a new yt-dlp download.
   * @private
   * @param {string} workDir
   * @param {string} prefix
   * @returns {Promise<void>}
   */
  async cleanupPrefix(workDir, prefix) {
    const entries = await readdir(workDir);
    await Promise.all(entries.filter((entry) => entry.startsWith(prefix)).map((entry) => safeRemove(path.join(workDir, entry))));
  }

  /**
   * Locate the downloaded media file in `workDir` matching the given prefix (excluding .info.json).
   * @private
   * @param {string} workDir
   * @param {string} prefix
   * @returns {Promise<string>}
   */
  async findDownloadedFile(workDir, prefix) {
    const entries = await readdir(workDir);
    const match = entries.find((entry) => entry.startsWith(prefix) && !entry.endsWith('.part') && !entry.endsWith('.ytdl') && !entry.endsWith('.info.json'));
    if (!match) {
      throw new Error(`Downloaded file not found in ${workDir} for prefix: ${prefix}`);
    }
    return path.join(workDir, match);
  }

  /**
   * Extract audio format_id from yt-dlp .info.json (supports single-format audio and merged video+audio formats).
   * @param {*} ytInfoJson
   * @returns {string | null}
   */
  extractAudioFormatId(ytInfoJson) {
    if (!ytInfoJson || typeof ytInfoJson !== 'object') {
      return null;
    }
    if (Array.isArray(ytInfoJson.requested_formats)) {
      const audioFormat = ytInfoJson.requested_formats.find((f) => f?.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')) || ytInfoJson.requested_formats.find((f) => f?.acodec && f.acodec !== 'none');
      if (audioFormat?.format_id) {
        return String(audioFormat.format_id);
      }
    }
    if (ytInfoJson.format_id) {
      return String(ytInfoJson.format_id);
    }
    return null;
  }

  /**
   * Read and remove the .info.json generated by yt-dlp for the given prefix.
   * @private
   * @param {string} workDir
   * @param {string} prefix
   * @returns {Promise<{ metadata: ytMetadata, formatId: string | null }>}
   */
  async readAndCleanupInfoJson(workDir, prefix) {
    const entries = await readdir(workDir);
    const infoEntry = entries.find((entry) => entry.startsWith(prefix) && entry.endsWith('.info.json'));
    if (!infoEntry) {
      return { metadata: { artist: '', title: '', album: '', isArtTrack: false }, formatId: null };
    }
    const infoPath = path.join(workDir, infoEntry);
    try {
      const rawJson = JSON.parse((await readFile(infoPath)).toString());
      return {
        metadata: this.extractStructuredMetadata(rawJson),
        formatId: this.extractAudioFormatId(rawJson),
      };
    } catch {
      return { metadata: { artist: '', title: '', album: '', isArtTrack: false }, formatId: null };
    } finally {
      await safeRemove(infoPath);
    }
  }

  /**
   * Validate the request, create `workDir` and clear stale files before a download.
   * @private
   * @param {string} videoIdOrUrl
   * @param {{ artist: string, title: string, workDir?: string, suffix: string, fallbackName: string }} params
   * @returns {Promise<{ videoUrl: string, workDir: string, prefix: string, outputTemplate: string }>}
   */
  async prepareDownload(videoIdOrUrl, { artist, title, workDir, suffix, fallbackName }) {
    const videoUrl = this.parseYoutubeVideoUrl(videoIdOrUrl).canonicalUrl;
    if (!workDir) {
      throw new Error('A workDir is required to download media.');
    }
    await mkdir(workDir, { recursive: true });

    const baseName = sanitizeFileName(`${artist}_${title}`) || fallbackName;
    const prefix = `${baseName}.${suffix}.`;
    await this.cleanupPrefix(workDir, prefix);

    return { videoUrl, workDir, prefix, outputTemplate: path.join(workDir, `${prefix}%(ext)s`) };
  }

  /**
   * Download the highest quality audio stream available into `workDir` (raw container/codec, no conversion).
   * Also extracts structured metadata and `sourceFormatId` via --write-info-json in a single yt-dlp run.
   * @param {string} videoIdOrUrl
   * @param {string} [artist]
   * @param {string} [title]
   * @param {{ workDir: string }} options
   * @returns {Promise<{ filePath: string, ytDlpMetadata: ytMetadata, sourceFormatId: string | null }>}
   */
  async downloadAudioFromVideoId(videoIdOrUrl, artist = '', title = '', options = {}) {
    const { videoUrl, workDir, prefix, outputTemplate } = await this.prepareDownload(videoIdOrUrl, { artist, title, workDir: options.workDir, suffix: 'raw', fallbackName: 'audio_download' });
    const args = ['--no-playlist', '--write-info-json', '-f', 'bestaudio/best', '-o', outputTemplate, videoUrl];

    console.log(`-- Downloading best quality audio from YouTube via yt-dlp (${videoUrl})`);
    await this.runYtDlp(args);

    const { metadata: ytDlpMetadata, formatId: sourceFormatId } = await this.readAndCleanupInfoJson(workDir, prefix);
    const downloadedRawFile = await this.findDownloadedFile(workDir, prefix);

    return { filePath: downloadedRawFile, ytDlpMetadata, sourceFormatId };
  }

  /**
   * Download the highest quality video + audio merged into .mp4 into `workDir` using yt-dlp.
   * Also extracts structured metadata and `sourceFormatId` via --write-info-json in a single yt-dlp run.
   * @param {string} videoIdOrUrl
   * @param {string} [artist]
   * @param {string} [title]
   * @param {{ workDir: string }} options
   * @returns {Promise<{ filePath: string, ytDlpMetadata: ytMetadata, sourceFormatId: string | null }>}
   */
  async downloadVideoFromVideoId(videoIdOrUrl, artist = '', title = '', options = {}) {
    const { videoUrl, workDir, prefix, outputTemplate } = await this.prepareDownload(videoIdOrUrl, { artist, title, workDir: options.workDir, suffix: 'rawvideo', fallbackName: 'video_download' });
    const expectedVideoFile = path.join(workDir, `${prefix}mp4`);

    const args = [
      '--no-playlist',
      '--write-info-json',
      '-f',
      'bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
      '--merge-output-format',
      'mp4',
      '-o',
      outputTemplate,
      videoUrl,
    ];

    console.log(`-- Downloading best quality video from YouTube via yt-dlp (${videoUrl})`);
    await this.runYtDlp(args);

    const { metadata: ytDlpMetadata, formatId: sourceFormatId } = await this.readAndCleanupInfoJson(workDir, prefix);
    const filePath = (await isFileExists(expectedVideoFile)) ? expectedVideoFile : await this.findDownloadedFile(workDir, prefix);

    return { filePath, ytDlpMetadata, sourceFormatId };
  }
}

module.exports = {
  YoutubeDownloadService,
  ytdlService: YoutubeDownloadService.getInstance(),
};
