const { HELP_TEXT, resolveCliRequest } = require('./cli/args');
const { createCliPromptAdapter } = require('./cli/prompts');
const { runPipeline } = require('./core/pipeline');
const { msToReadableString, secToReadableString } = require('./helpers/mediaHelper');

/**
 * Print a structured summary separating succeeded, partial, skipped, and failed tracks.
 * @param {import('./models/types').BatchReport} report
 */
const printBatchReport = (report) => {
  const { summary, total } = report;
  console.log(
    `\n=== Export complete (${total} item${total === 1 ? '' : 's'}): ${summary.succeeded.length} succeeded, ${summary.partial.length} partial, ${summary.skipped.length} skipped, ${summary.failed.length} failed ===`,
  );

  for (const track of report.tracks) {
    const label = track.selectedMetadata?.title ? `${track.selectedMetadata.artist || 'Unknown'} - ${track.selectedMetadata.title}` : track.input.trackId || track.input.resourceId;
    const itunesState = track.itunesMatched ? `iTunes#${track.selectedMetadata?.sourceId || 'matched'}` : 'no iTunes match';
    const videoState = track.selectedVideo ? `YT:${track.selectedVideo.id}` : 'no video';
    const durationDelta = track.durationCheck?.delta ? ` | ffprobe: ${secToReadableString(track.durationCheck.actualDurationSec)} (${track.durationCheck.delta.displayText})` : '';
    const refDur = track.durationCheck?.expectedDurationMs ? ` vs ${msToReadableString(track.durationCheck.expectedDurationMs)}` : '';
    const files = [track.producedFiles.audioFile, track.producedFiles.videoFile].filter(Boolean).join(' + ') || 'none';
    const reason = track.reason ? ` | Reason: ${track.reason}` : '';

    console.log(`  [${track.status.toUpperCase()}] #${track.index} ${label} | ${itunesState} | ${videoState}${refDur}${durationDelta} | Files: ${files}${reason}`);
    for (const warning of track.warnings) {
      console.warn(`    [WARN] ${warning}`);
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

  const promptAdapter = request.options.auto ? undefined : createCliPromptAdapter();
  const report = await runPipeline(request, { promptAdapter });

  printBatchReport(report);

  if (report.summary.failed.length > 0 && report.summary.succeeded.length === 0 && report.summary.partial.length === 0) {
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

module.exports = {
  main,
  printBatchReport,
};
