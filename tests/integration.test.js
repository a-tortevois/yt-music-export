const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readdir, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const { publishTrackOutputs } = require('../src/core/filePublisher');
const { runPipeline } = require('../src/core/pipeline');
const { convertM4aFile, probeMediaFile, validateMediaFile } = require('../src/helpers/ffmpegHelper');
const { execCommand } = require('../src/helpers/processHelper');

const createCoverFixture = async (filePath) => {
  await execCommand('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=0.1', '-frames:v', '1', filePath]);
  return filePath;
};

const createAacSource = async (filePath, durationSec = 1.5) => {
  await execCommand('ffmpeg', ['-y', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${durationSec}`, '-c:a', 'aac', '-b:a', '128k', filePath]);
  return filePath;
};

const createOpusSource = async (filePath, durationSec = 1.5) => {
  await execCommand('ffmpeg', ['-y', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${durationSec}`, '-c:a', 'libopus', '-b:a', '128k', filePath]);
  return filePath;
};

const createMp4AacSource = async (filePath, durationSec = 1.5) => {
  await execCommand('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=blue:s=64x64:r=24:d=${durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=44100:duration=${durationSec}`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-shortest',
    filePath,
  ]);
  return filePath;
};

const getCompressedAudioStreamHash = async (filePath) => {
  const stdout = await execCommand('ffmpeg', ['-v', 'error', '-i', filePath, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-']);
  return stdout.trim();
};

const readFullProbe = async (filePath) => {
  const stdout = await execCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name:format_tags:stream=codec_type,codec_name,sample_fmt:stream_disposition=attached_pic', '-of', 'json', filePath]);
  return JSON.parse(stdout || '{}');
};

describe('integration: dynamic audio strategy & dual output with real ffmpeg', () => {
  it('AAC source produces a single .m4a with bit-identical audio stream hash and no .320k.m4a', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-aac-'));
    const workDir = path.join(tmpRoot, 'work');
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const rawAac = await createAacSource(path.join(tmpRoot, 'source.m4a'));
      const coverFile = await createCoverFixture(path.join(tmpRoot, 'cover.jpg'));
      const sourceHash = await getCompressedAudioStreamHash(rawAac);

      const validation = await validateMediaFile(rawAac, { requireAudio: true, requireVideo: false });
      const res = await publishTrackOutputs({
        workDir,
        outputDir,
        metadata: { title: 'Song', artist: 'Artist', album: 'Album', releaseYear: 2024, trackNumber: 1, trackCount: 10 },
        coverFile,
        rawAudioFile: rawAac,
        rawVideoFile: null,
        audioProbe: validation,
        sourceFormatId: '140',
        video: false,
        videoOnly: false,
      });

      assert.equal(res.status, 'succeeded');
      assert.ok(res.audioFile);
      assert.equal(res.compactAudioFile, null);
      assert.equal(res.audio.sourceCodec, 'aac');
      assert.equal(res.audio.sourceFormatId, '140');
      assert.equal(res.audio.main.strategy, 'remux');
      assert.equal(res.audio.main.outputCodec, 'aac');
      assert.equal(res.audio.compact, null);
      assert.equal(res.audio.compactSkippedReason, 'source_already_aac');

      const outFiles = await readdir(outputDir);
      assert.equal(outFiles.length, 1);
      assert.match(outFiles[0], /\.m4a$/);
      assert.equal(outFiles[0].includes('.320k.'), false);

      const outputHash = await getCompressedAudioStreamHash(res.audioFile);
      assert.equal(outputHash, sourceHash);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Opus source produces ALAC s16p .m4a and AAC 320k .320k.m4a with matching duration, identical tags, and cover artwork', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-opus-'));
    const workDir = path.join(tmpRoot, 'work');
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const rawOpus = await createOpusSource(path.join(tmpRoot, 'source.webm'));
      const coverFile = await createCoverFixture(path.join(tmpRoot, 'cover.jpg'));
      const validation = await validateMediaFile(rawOpus, { requireAudio: true, requireVideo: false });

      const res = await publishTrackOutputs({
        workDir,
        outputDir,
        metadata: { title: 'Opus Track', artist: 'Artist X', album: 'Album Y', releaseYear: 2023, trackNumber: 2, trackCount: 8, genre: 'Electronic' },
        coverFile,
        rawAudioFile: rawOpus,
        rawVideoFile: null,
        audioProbe: validation,
        sourceFormatId: '251',
        video: false,
        videoOnly: false,
      });

      assert.equal(res.status, 'succeeded');
      assert.ok(res.audioFile);
      assert.ok(res.compactAudioFile);
      assert.equal(res.audio.sourceCodec, 'opus');
      assert.equal(res.audio.sourceFormatId, '251');
      assert.equal(res.audio.main.strategy, 'encode');
      assert.equal(res.audio.main.outputCodec, 'alac');
      assert.equal(res.audio.compact.outputCodec, 'aac');
      assert.equal(res.audio.compact.bitrate, 320000);

      const mainBase = path.basename(res.audioFile, '.m4a');
      const compactBase = path.basename(res.compactAudioFile, '.320k.m4a');
      assert.equal(mainBase, compactBase);

      const mainProbe = await readFullProbe(res.audioFile);
      const compactProbe = await readFullProbe(res.compactAudioFile);
      const mainAudio = mainProbe.streams.find((s) => s.codec_type === 'audio');
      const compactAudio = compactProbe.streams.find((s) => s.codec_type === 'audio');
      const mainCover = mainProbe.streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1);
      const compactCover = compactProbe.streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1);

      assert.equal(mainAudio.codec_name, 'alac');
      assert.equal(mainAudio.sample_fmt, 's16p');
      assert.equal(compactAudio.codec_name, 'aac');
      assert.ok(mainCover);
      assert.ok(compactCover);

      const mainDur = Number.parseFloat(mainProbe.format.duration);
      const compactDur = Number.parseFloat(compactProbe.format.duration);
      assert.ok(Math.abs(mainDur - validation.durationSec) <= 0.1);
      assert.ok(Math.abs(compactDur - validation.durationSec) <= 0.1);

      for (const tagKey of ['title', 'artist', 'album_artist', 'album', 'date', 'track', 'genre']) {
        assert.equal(mainProbe.format.tags[tagKey], compactProbe.format.tags[tagKey]);
      }
      assert.equal(mainProbe.format.tags.title, 'Opus Track');
      assert.equal(mainProbe.format.tags.artist, 'Artist X');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--video mode with AAC track produces .mp4 + .m4a and no .320k.m4a via full pipeline', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-video-'));
    const cacheRoot = path.join(tmpRoot, 'cache');
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const mp4Fixture = await createMp4AacSource(path.join(tmpRoot, 'fixture.mp4'));
      const report = await runPipeline(
        {
          provider: 'youtube',
          resourceType: 'video',
          resourceId: 'dQw4w9WgXcQ',
          options: { outputDir, video: true, videoOnly: false, auto: true, overrides: { artist: 'Artist V', title: 'Video Track', album: '' } },
        },
        {
          cacheRoot,
          services: {
            itunesSvc: {
              async init() {},
              async searchForItem() {
                return [];
              },
              rankCandidates() {
                return [];
              },
              async downloadCoverFromUrl() {
                return null;
              },
            },
            spotifySvc: { hasCredentials: () => false },
            ytdlSvc: {
              normalizeVideoUrl: (id) => `https://www.youtube.com/watch?v=${id}`,
              async probeVideoMetadata(id) {
                return {
                  videoId: id,
                  url: `https://www.youtube.com/watch?v=${id}`,
                  oembed: { authorName: 'Artist V' },
                  ytDlp: { isArtTrack: true },
                  durationSec: 1.5,
                  durationMs: 1500,
                  merged: { artist: 'Artist V', title: 'Video Track', album: '', warnings: [] },
                };
              },
              async downloadVideoFromVideoId(_url, _artist, _title, { workDir }) {
                const dest = path.join(workDir, 'dl.mp4');
                await copyFile(mp4Fixture, dest);
                return { filePath: dest, ytDlpMetadata: { artist: 'Artist V', title: 'Video Track', album: '', isArtTrack: true }, sourceFormatId: '137+140' };
              },
            },
          },
        },
      );

      assert.equal(report.summary.succeeded.length, 1);
      const track = report.tracks[0];
      assert.equal(track.status, 'succeeded');
      assert.ok(track.producedFiles.audioFile);
      assert.equal(track.producedFiles.compactAudioFile, null);
      assert.ok(track.producedFiles.videoFile);
      assert.equal(track.audio.sourceCodec, 'aac');
      assert.equal(track.audio.main.strategy, 'remux');
      assert.equal(track.audio.compact, null);
      assert.equal(track.audio.compactSkippedReason, 'source_already_aac');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('validates against the audio stream duration when the .mp4 video track is longer', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-long-video-'));
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const mp4 = path.join(tmpRoot, 'source.mp4');
      await execCommand('ffmpeg', [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=64x64:r=24:d=3',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100:duration=1.5',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        mp4,
      ]);

      const res = await publishTrackOutputs({
        workDir: path.join(tmpRoot, 'work'),
        outputDir,
        metadata: { title: 'Long Video', artist: 'Artist' },
        coverFile: null,
        rawAudioFile: null,
        rawVideoFile: mp4,
        video: true,
        videoOnly: false,
      });

      assert.deepEqual(res.errors, []);
      assert.equal(res.status, 'succeeded');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('marks track partial and publishes only main when compact fails', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-compact-fail-'));
    const workDir = path.join(tmpRoot, 'work');
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const rawOpus = await createOpusSource(path.join(tmpRoot, 'source.webm'));
      const probe = await probeMediaFile(rawOpus);

      const res = await publishTrackOutputs({
        workDir,
        outputDir,
        metadata: { title: 'Partial Track', artist: 'Artist' },
        coverFile: null,
        rawAudioFile: rawOpus,
        rawVideoFile: null,
        audioProbe: probe,
        sourceFormatId: '251',
        video: false,
        videoOnly: false,
        deps: {
          async convertM4aFile(params) {
            if (path.basename(params.output).startsWith('compact')) {
              throw new Error('Simulated compact encoder failure');
            }
            return convertM4aFile(params);
          },
        },
      });

      assert.equal(res.status, 'partial');
      assert.equal(res.partial, true);
      assert.ok(res.audioFile);
      assert.equal(res.compactAudioFile, null);
      assert.equal(res.audio.main.file, res.audioFile);
      assert.equal(res.audio.compact.file, null);

      const outFiles = await readdir(outputDir);
      assert.equal(outFiles.length, 1);
      assert.match(outFiles[0], /\.m4a$/);
      assert.equal(outFiles[0].includes('.320k.'), false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('publishes neither .m4a nor .320k.m4a when main conversion fails (even if compact succeeds)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-int-main-fail-'));
    const workDir = path.join(tmpRoot, 'work');
    const outputDir = path.join(tmpRoot, 'out');
    try {
      const rawOpus = await createOpusSource(path.join(tmpRoot, 'source.webm'));
      const probe = await probeMediaFile(rawOpus);

      const res = await publishTrackOutputs({
        workDir,
        outputDir,
        metadata: { title: 'Failed Track', artist: 'Artist' },
        coverFile: null,
        rawAudioFile: rawOpus,
        rawVideoFile: null,
        audioProbe: probe,
        sourceFormatId: '251',
        video: false,
        videoOnly: false,
        deps: {
          async convertM4aFile(params) {
            if (path.basename(params.output).startsWith('main')) {
              throw new Error('Simulated main ALAC failure');
            }
            return convertM4aFile(params);
          },
        },
      });

      assert.equal(res.status, 'failed');
      assert.equal(res.audioFile, null);
      assert.equal(res.compactAudioFile, null);
      assert.equal(res.audio.main.file, null);
      assert.equal(res.audio.compact.file, null);

      const outFiles = await readdir(outputDir).catch(() => []);
      assert.equal(outFiles.length, 0);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
