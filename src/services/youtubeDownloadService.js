const { mkdir, readFile, readdir } = require('node:fs/promises');
const path = require('node:path');

const prompts = require('prompts');

const { extractAudioFromVideo } = require('../helpers/ffmpegHelper');
const { isFileExists, safeRemove, sanitizeFileName } = require('../helpers/fsHelper');
const { DEFAULT_FETCH_TIMEOUT_MS } = require('../helpers/mediaHelper');
const { execCommand } = require('../helpers/processHelper');
const { createProgressBar } = require('../helpers/progressHelper');

const cacheDir = path.join(__dirname, '../../.cache');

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
   * Format seconds as `m:ss`.
   * @private
   * @param {number | null | undefined} seconds
   * @returns {string}
   */
  formatDurationSec(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return '?:??';
    }
    const rounded = Math.round(seconds);
    const minutes = Math.floor(rounded / 60);
    const secs = rounded % 60;
    return `${minutes}:${String(secs).padStart(2, '0')}`;
  }

  /**
   * Run a `yt-dlp --flat-playlist --dump-json` search query and parse candidate entries.
   * @private
   * @param {string} searchSpec
   * @returns {Promise<Array<{ id: string, url: string, title: string, channel: string, durationSec: number | null, description: string, isArtTrack: boolean, viewCount: number }>>}
   */
  async runYoutubeSearch(searchSpec) {
    const args = ['--flat-playlist', '--dump-json', '--no-warnings', '--js-runtimes', 'deno', '--js-runtimes', `node:${process.execPath}`, searchSpec];
    const stdout = await execCommand('yt-dlp', args);
    const entries = [];

    for (const rawLine of stdout.split(/\r?\n/)) {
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
        const isArtTrack = description.includes('Provided to YouTube by') || /\s-\sTopic$/i.test(channel);
        const durationSec = Number.isFinite(Number(entry.duration)) && Number(entry.duration) > 0 ? Number(entry.duration) : null;
        entries.push({
          id,
          url: String(entry.webpage_url || entry.url || `https://www.youtube.com/watch?v=${id}`),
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
   * Search YouTube for tracks matching Spotify metadata (ISRC first, then artist + title),
   * ranking YouTube Music Art Tracks and duration matches at the top.
   * @param {{ artist?: string, title?: string, allArtists?: string[], isrc?: string, durationMs?: number }} query
   * @returns {Promise<Array<{ id: string, url: string, title: string, channel: string, durationSec: number | null, isArtTrack: boolean, deltaSec: number | null, isDurationMismatch: boolean, deltaLabel: string }>>}
   */
  async searchYoutubeCandidates({ artist = '', title = '', allArtists = [], isrc = '', durationMs = 0 }) {
    const targetDurationSec = Number(durationMs) > 0 ? Number(durationMs) / 1000 : null;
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
        this.runYoutubeSearch(`ytsearch3:${cleanIsrc}`).then(
          (items) => ({ ok: true, items }),
          (err) => ({ ok: false, err }),
        ),
      );
    }
    if (textQuery) {
      console.log(`-- Searching YouTube by metadata (${textQuery})`);
      searchTasks.push(
        this.runYoutubeSearch(`ytsearch6:${textQuery}`).then(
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

    const DURATION_TOLERANCE_SEC = 2.5;
    const candidates = [...deduped.values()].map((item, originalIndex) => {
      const deltaSec = targetDurationSec !== null && item.durationSec !== null ? item.durationSec - targetDurationSec : null;
      const isDurationMismatch = deltaSec !== null && Math.abs(deltaSec) > DURATION_TOLERANCE_SEC;
      let deltaLabel = '';
      if (deltaSec !== null) {
        const sign = deltaSec >= 0 ? '+' : '';
        deltaLabel = `Δ ${sign}${deltaSec.toFixed(1)}s${isDurationMismatch ? ' [!]' : ''}`;
      }

      let bucket = 3;
      if (item.isArtTrack && !isDurationMismatch) {
        bucket = 0;
      } else if (!isDurationMismatch && deltaSec !== null) {
        bucket = 1;
      } else if (item.isArtTrack) {
        bucket = 2;
      }

      return {
        ...item,
        originalIndex,
        deltaSec,
        isDurationMismatch,
        deltaLabel,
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

    return candidates;
  }

  /**
   * Prompt the user to pick a YouTube source candidate (with Art Track & duration delta indicators),
   * refine the YouTube search query, enter a YouTube URL / videoId manually, or pass/skip the track.
   * When `options.auto` is true, picks the top-ranked candidate.
   * @param {Array<{ id: string, url: string, title: string, channel: string, durationSec: number | null, isArtTrack: boolean, deltaLabel: string }>} candidates
   * @param {{ auto?: boolean, allowActions?: boolean }} [options]
   * @returns {Promise<string | { action: 'retry' | 'pass' }>} Selected YouTube URL or action
   */
  async selectYoutubeCandidate(candidates, options = {}) {
    if (options.auto && candidates.length > 0) {
      const top = candidates[0];
      const badge = top.isArtTrack ? '[Art Track] ' : '';
      const durationStr = this.formatDurationSec(top.durationSec);
      const deltaInfo = top.deltaLabel ? ` (${top.deltaLabel})` : '';
      console.log(`Auto-selected YouTube source: ${badge}${top.title} - ${top.channel || 'Unknown'} - ${durationStr}${deltaInfo}`);
      return top.url;
    }

    const { allowActions = false } = options;
    const choices = candidates.map((candidate, index) => {
      const badge = candidate.isArtTrack ? '[Art Track] ' : '';
      const durationStr = this.formatDurationSec(candidate.durationSec);
      const deltaInfo = candidate.deltaLabel ? ` (${candidate.deltaLabel})` : '';
      return {
        title: `#${String(index + 1).padStart(2, '0')}: ${badge}${candidate.title} - ${candidate.channel || 'Unknown'} - ${durationStr}${deltaInfo}`,
        value: candidate.url,
      };
    });

    if (allowActions) {
      choices.push({
        title: '[Retry] Refine YouTube search query (artist / title)...',
        value: '__retry__',
      });
    }

    choices.push({
      title: '[Other] Enter a YouTube videoId or URL manually...',
      value: '__manual__',
    });

    if (allowActions) {
      choices.push({
        title: '[Pass] Skip / pass this track',
        value: '__pass__',
      });
    }

    let cancelled = false;
    const { selectedUrl } = await prompts(
      [
        {
          type: 'select',
          name: 'selectedUrl',
          message: candidates.length > 0 ? 'Select YouTube audio/video source:' : 'No YouTube results found. Choose a fallback:',
          choices,
        },
      ],
      {
        onCancel: () => {
          cancelled = true;
        },
      },
    );

    if (cancelled || !selectedUrl) {
      throw new Error('YouTube source selection was cancelled by user.');
    }

    if (selectedUrl === '__retry__') {
      return { action: 'retry' };
    }
    if (selectedUrl === '__pass__') {
      return { action: 'pass' };
    }

    if (selectedUrl === '__manual__') {
      let manualCancelled = false;
      const { manualInput } = await prompts(
        [
          {
            type: 'text',
            name: 'manualInput',
            message: 'YouTube videoId or URL:',
          },
        ],
        {
          onCancel: () => {
            manualCancelled = true;
          },
        },
      );
      if (manualCancelled || !String(manualInput || '').trim()) {
        throw new Error('Manual YouTube URL input was cancelled by user.');
      }
      return this.normalizeVideoUrl(manualInput);
    }

    return selectedUrl;
  }

  /**
   * Extract a YouTube video URL from a raw ID or full YouTube URL.
   * @param {string} input
   * @returns {string}
   */
  normalizeVideoUrl(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) {
      throw new Error('No YouTube videoId or URL provided.');
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    return `https://www.youtube.com/watch?v=${trimmed}`;
  }

  /**
   * @param {string} authorName
   * @returns {string}
   */
  cleanAuthorName(authorName) {
    return String(authorName || '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\s+VEVO$/i, '')
      .trim();
  }

  /**
   * Strip common YouTube noise tags from video titles.
   * @param {string} rawTitle
   * @returns {string}
   */
  cleanYoutubeTitle(rawTitle) {
    return String(rawTitle || '')
      .replace(/\s*[[(](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visualizer)|clip\s*officiel|lyric(?:s)?|audio|hd|4k|hq|mv)[\])]/gi, '')
      .replace(/\s+(?:official\s*(?:music\s*)?(?:video|audio)|clip\s*officiel)$/i, '')
      .replace(/\s+/g, ' ')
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

    const dashMatch = cleanedTitle.match(/^(.+?)\s+[-–—]\s+(.+)$/);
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
    const videoUrl = this.normalizeVideoUrl(videoIdOrUrl);
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;

    const response = await fetch(oembedUrl, { method: 'GET', signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
    if (response.status === 404 || response.status === 400) {
      throw new Error(`YouTube video not found or invalid URL (${response.status}): ${videoUrl}`);
    }
    if (response.status === 401 || response.status === 403) {
      console.warn(`[WARN] YouTube oEmbed unavailable (${response.status} - embedding may be disabled). Falling back to yt-dlp metadata.`);
      return { rawTitle: '', authorName: '', artist: '', title: '', album: '' };
    }
    if (!response.ok) {
      console.warn(`[WARN] YouTube oEmbed request failed (${response.status} ${response.statusText}). Continuing with yt-dlp.`);
      return { rawTitle: '', authorName: '', artist: '', title: '', album: '' };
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
        .split(/\r?\n/)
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
    const normalize = (val) =>
      String(val || '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();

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

      const uniqueNormalized = new Set(layers.map((layer) => normalize(layer.value)));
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
    const ytDlpArgs = [
      '--newline',
      '--progress',
      '--progress-template',
      `download:${progressPrefix}%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.ext)s`,
      '--js-runtimes',
      'deno',
      '--js-runtimes',
      `node:${process.execPath}`,
      ...args,
    ];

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
          if (trimmed && /^warning:/i.test(trimmed)) {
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
   * Remove any stale cache files matching a prefix before a new yt-dlp download.
   * @private
   * @param {string} prefix
   * @returns {Promise<void>}
   */
  async cleanupPrefix(prefix) {
    const entries = await readdir(cacheDir);
    await Promise.all(entries.filter((entry) => entry.startsWith(prefix)).map((entry) => safeRemove(path.join(cacheDir, entry))));
  }

  /**
   * Locate the downloaded media file in .cache matching the given prefix (excluding .info.json).
   * @private
   * @param {string} prefix
   * @returns {Promise<string>}
   */
  async findDownloadedFile(prefix) {
    const entries = await readdir(cacheDir);
    const match = entries.find((entry) => entry.startsWith(prefix) && !entry.endsWith('.part') && !entry.endsWith('.ytdl') && !entry.endsWith('.info.json'));
    if (!match) {
      throw new Error(`Downloaded file not found in .cache for prefix: ${prefix}`);
    }
    return path.join(cacheDir, match);
  }

  /**
   * Read and remove the .info.json generated by yt-dlp for the given prefix.
   * @private
   * @param {string} prefix
   * @returns {Promise<ytMetadata>}
   */
  async readAndCleanupInfoJson(prefix) {
    const entries = await readdir(cacheDir);
    const infoEntry = entries.find((entry) => entry.startsWith(prefix) && entry.endsWith('.info.json'));
    if (!infoEntry) {
      return { artist: '', title: '', album: '', isArtTrack: false };
    }
    const infoPath = path.join(cacheDir, infoEntry);
    try {
      const rawJson = JSON.parse((await readFile(infoPath)).toString());
      return this.extractStructuredMetadata(rawJson);
    } catch {
      return { artist: '', title: '', album: '', isArtTrack: false };
    } finally {
      await safeRemove(infoPath);
    }
  }

  /**
   * Download the highest quality audio stream available and ensure .m4a output.
   * Also extracts structured metadata via --write-info-json in a single yt-dlp run.
   * @param {string} videoIdOrUrl
   * @param {string} [artist]
   * @param {string} [title]
   * @returns {Promise<{ filePath: string, ytDlpMetadata: ytMetadata }>}
   */
  async downloadAudioFromVideoId(videoIdOrUrl, artist = '', title = '') {
    const videoUrl = this.normalizeVideoUrl(videoIdOrUrl);
    await mkdir(cacheDir, { recursive: true });

    const baseName = sanitizeFileName(`${artist}_${title}`) || 'audio_download';
    const rawPrefix = `${baseName}.raw.`;
    await this.cleanupPrefix(rawPrefix);

    const outputTemplate = path.join(cacheDir, `${rawPrefix}%(ext)s`);
    const finalM4aFile = path.join(cacheDir, `${baseName}.extracted.m4a`);
    await safeRemove(finalM4aFile);

    const args = ['--no-playlist', '--write-info-json', '-f', 'bestaudio/best', '-o', outputTemplate, videoUrl];

    console.log(`-- Downloading best quality audio from YouTube via yt-dlp (${videoUrl})`);
    await this.runYtDlp(args);

    const ytDlpMetadata = await this.readAndCleanupInfoJson(rawPrefix);
    const downloadedRawFile = await this.findDownloadedFile(rawPrefix);
    try {
      await extractAudioFromVideo(downloadedRawFile, finalM4aFile);
    } finally {
      await safeRemove(downloadedRawFile);
    }

    if (!(await isFileExists(finalM4aFile))) {
      throw new Error(`Expected extracted .m4a file not found: ${finalM4aFile}`);
    }

    return { filePath: finalM4aFile, ytDlpMetadata };
  }

  /**
   * Download the highest quality video + audio merged into .mp4 into .cache using yt-dlp.
   * Also extracts structured metadata via --write-info-json in a single yt-dlp run.
   * @param {string} videoIdOrUrl
   * @param {string} [artist]
   * @param {string} [title]
   * @returns {Promise<{ filePath: string, ytDlpMetadata: ytMetadata }>}
   */
  async downloadVideoFromVideoId(videoIdOrUrl, artist = '', title = '') {
    const videoUrl = this.normalizeVideoUrl(videoIdOrUrl);
    await mkdir(cacheDir, { recursive: true });

    const baseName = sanitizeFileName(`${artist}_${title}`) || 'video_download';
    const videoPrefix = `${baseName}.rawvideo.`;
    await this.cleanupPrefix(videoPrefix);

    const outputTemplate = path.join(cacheDir, `${videoPrefix}%(ext)s`);
    const expectedVideoFile = path.join(cacheDir, `${videoPrefix}mp4`);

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

    const ytDlpMetadata = await this.readAndCleanupInfoJson(videoPrefix);
    const filePath = (await isFileExists(expectedVideoFile)) ? expectedVideoFile : await this.findDownloadedFile(videoPrefix);

    return { filePath, ytDlpMetadata };
  }
}

module.exports = {
  YoutubeDownloadService,
  ytdlService: YoutubeDownloadService.getInstance(),
};
