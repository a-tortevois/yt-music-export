const { CACHE_ROOT_DIR, REASON_ALREADY_EXPORTED } = require('./config');
const { HELP_TEXT, resolveCliRequest } = require('./cli/args');
const { readInputFile } = require('./cli/inputFile');
const { createCliPromptAdapter } = require('./cli/prompts');
const { runFileBatch } = require('./core/batch/fileBatch');
const { runPipeline } = require('./core/pipeline');
const { removeStaleWorkspaces } = require('./helpers/fsHelper');
const { formatMatchScore } = require('./helpers/matchHelper');
const { msToReadableString, secToReadableString } = require('./helpers/mediaHelper');
const { WARN_PREFIX } = require('./models/patterns');

/**
 * Print a structured summary separating succeeded, partial, skipped, and failed tracks,
 * including remux/encode strategy counts and AAC 320k companion totals.
 * File batches also get their line counts and the list of lines to fix or re-run.
 * @param {import('./models/types').BatchReport} report
 */
const printBatchReport = (report) => {
  const { summary, total } = report;
  let remuxCount = 0;
  let encodeCount = 0;
  let companionCount = 0;
  for (const track of report.tracks) {
    if (track.audio?.main?.strategy === 'remux') {
      remuxCount += 1;
    } else if (track.audio?.main?.strategy === 'encode') {
      encodeCount += 1;
    }
    // An AAC source has no companion: the same file is copied to 320k/.
    if (track.audio?.compact?.file) {
      companionCount += 1;
    }
  }

  console.log(
    `\n=== Export complete (${total} item${total === 1 ? '' : 's'}): ${summary.succeeded.length} succeeded, ${summary.partial.length} partial, ${summary.skipped.length} skipped, ${summary.failed.length} failed | Audio: ${remuxCount} remux, ${encodeCount} encode, ${companionCount} companion (320k/) ===`,
  );

  for (const track of report.tracks) {
    if (track.reason === REASON_ALREADY_EXPORTED) {
      continue;
    }
    const label = track.selectedMetadata?.title ? `${track.selectedMetadata.artist || 'Unknown'} - ${track.selectedMetadata.title}` : track.input.trackId || track.input.resourceId || track.input.raw;
    const lineRef = track.input.line ? ` (line ${track.input.line})` : '';
    const itunesState = track.itunesMatched ? `iTunes#${track.selectedMetadata?.sourceId || 'matched'} (match ${formatMatchScore(track.matchScore)})` : 'no iTunes match';
    const preDelta = track.selectedVideo?.preDownloadDelta;
    const videoState = track.selectedVideo ? `YT:${track.selectedVideo.id}${preDelta ? ` (${preDelta.displayText})` : ''}` : 'no video';
    const audioStrategy = track.audio?.main ? ` | Audio: ${track.audio.sourceCodec}->${track.audio.main.outputCodec} (${track.audio.main.strategy}${track.audio.compact?.file ? '+320k' : ''})` : '';
    const durationDelta = track.durationCheck?.delta ? ` | ffprobe: ${secToReadableString(track.durationCheck.actualDurationSec)} (${track.durationCheck.delta.displayText})` : '';
    const refDur = track.durationCheck?.expectedDurationMs ? ` vs ${msToReadableString(track.durationCheck.expectedDurationMs)}` : '';
    const files = [track.producedFiles.audioFile, track.producedFiles.compactAudioFile, track.producedFiles.videoFile].filter(Boolean).join(' + ') || 'none';
    const reason = track.reason ? ` | Reason: ${track.reason}` : '';

    console.log(`  [${track.status.toUpperCase()}] #${track.index}${lineRef} ${label} | ${itunesState} | ${videoState}${audioStrategy}${refDur}${durationDelta} | Files: ${files}${reason}`);
    for (const warning of track.warnings) {
      console.warn(`    [WARN] ${warning.replace(WARN_PREFIX, '')}`);
    }
  }

  if (report.fileSummary) {
    printFileSummary(report);
  }
};

/**
 * @param {import('./models/types').BatchReport} report
 */
const printFileSummary = ({ fileSummary, summary }) => {
  const { linesRead, ignored, invalid, duplicate, alreadyExported, breakdown, tracksPerLine } = fileSummary;
  console.log(`\nInput file: ${linesRead} lines read, ${ignored} ignored (blank/comments), ${invalid} invalid, ${duplicate} duplicate`);
  console.log(
    `  By provider and type: ${
      Object.entries(breakdown)
        .map(([key, count]) => `${key}: ${count}`)
        .join(', ') || 'none'
    }`,
  );
  for (const { line, tracks, collectionName } of tracksPerLine) {
    console.log(`  Line ${line}: ${tracks} track(s) from "${collectionName}"`);
  }

  if (alreadyExported > 0) {
    console.log(`  Already exported by an earlier run: ${alreadyExported} track(s) skipped (use --force to export them again)`);
  }

  const toFix = [...summary.failed, ...summary.skipped].filter(({ reason }) => reason !== REASON_ALREADY_EXPORTED).sort((a, b) => a.index - b.index);
  if (toFix.length > 0) {
    console.log('  Failed and skipped lines:');
    for (const { status, input, reason } of toFix) {
      const isExpanded = tracksPerLine.some((entry) => entry.line === input.line);
      const position = isExpanded && input.positionInResource ? `, track ${input.positionInResource}` : '';
      console.log(`    line ${input.line}${position} [${status.toUpperCase()}] ${reason} - ${input.raw}`);
    }
  }
};

const main = async () => {
  console.time('exec_time');

  const resolved = await resolveCliRequest();
  if (resolved.help) {
    console.log(HELP_TEXT);
    return;
  }

  const request = resolved.request;
  console.log('Normalized request:', JSON.stringify(request, null, 2));

  await removeStaleWorkspaces(CACHE_ROOT_DIR);

  const promptAdapter = request.options.auto ? undefined : createCliPromptAdapter();
  const report = request.file ? await runFileBatch({ ...request, ...(await readInputFile(request.file)) }, { promptAdapter }) : await runPipeline(request, { promptAdapter });

  printBatchReport(report);

  const nothingExported = report.summary.failed.length > 0 && report.summary.succeeded.length === 0 && report.summary.partial.length === 0;
  if (report.cancelled || nothingExported) {
    process.exitCode = 1;
  }

  console.timeEnd('exec_time');
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}
