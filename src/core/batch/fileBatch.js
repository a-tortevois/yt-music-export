const { REASON_ALREADY_EXPORTED, REASON_CANCELLED } = require('../../config');
const { log, warn } = require('../../helpers/logger');
const { createTrackReport } = require('../../models/trackReport');
const { openExportHistory } = require('../exportHistory');
const { buildSummary, expandRequest, resolveDeps, runTracks } = require('../pipeline');
const { parseInputLines } = require('./inputList');

/**
 * @typedef {import('../../models/types').TrackReport} TrackReport
 * @typedef {import('../../models/types').BatchReport} BatchReport
 * @typedef {import('../../models/types').ParsedInputLine} ParsedInputLine
 */

const isSingle = ({ resourceType }) => resourceType === 'track' || resourceType === 'video';

/** IDs under which a track is known in this batch and in the export history. */
const toTrackIds = (request, trackId) => [isSingle(request) ? request.resourceId : null, trackId].filter(Boolean).map((id) => `${request.provider}:${id}`);

/**
 * The `input` block tying a report to its line.
 * @param {string} file
 * @param {ParsedInputLine} entry
 */
const lineInput = (file, { line, raw, request }) => ({
  mode: 'file',
  file,
  line,
  raw,
  ...(request ? { provider: request.provider, resourceType: request.resourceType, resourceId: request.resourceId } : {}),
  ...(request?.storefront ? { storefront: request.storefront } : {}),
});

/**
 * Report for a line that never reaches the track pipeline (invalid, duplicate or failed expansion).
 * @param {string} file
 * @param {ParsedInputLine} entry
 * @param {'failed' | 'skipped'} status
 * @param {string} reason
 * @returns {TrackReport} Its `index` is set when the report is added.
 */
const lineReport = (file, entry, status, reason) => createTrackReport({ input: lineInput(file, entry), status, reason });

/**
 * Run every line of a batch input list, in file order, through the standard pipeline.
 * A line that is invalid, duplicated or fails to expand never stops the batch.
 * Tracks exported by an earlier run to the same folder are skipped, unless `options.force` is set.
 * @param {{ file: string, lines: import('../../models/types').InputLine[], totalLines: number, options: import('../../models/types').RequestOptions }} batch
 * @param {import('../pipeline').PipelineDeps} [deps]
 * @returns {Promise<BatchReport>}
 */
const runFileBatch = async ({ file, lines, totalLines, options }, deps = {}) => {
  const run = resolveDeps(options, deps);
  const { services, session, promptAdapter } = run;
  const entries = parseInputLines(lines);
  const invalidLines = entries.filter((entry) => entry.status === 'invalid');
  const validCount = entries.filter((entry) => entry.status === 'valid').length;

  if (invalidLines.length > 0) {
    warn(`[WARN] ${invalidLines.length} invalid line(s):`);
    for (const { line, raw, reason, message } of invalidLines) {
      warn(`  line ${line}: ${reason} - ${raw} (${message})`);
    }
    if (!options.auto && validCount > 0 && !(await promptAdapter.confirmInvalidLines({ invalidLines, validCount }))) {
      throw new Error('Batch cancelled: fix the invalid lines and run it again.');
    }
  }

  const history = await openExportHistory(options.outputDir, options);
  const findExported = async (ids) => (options.force ? null : history.find(ids));
  /** Exported entry of the lines naming a single track, checked first so that they cost no request. */
  const exportedByLine = new Map();
  for (const entry of entries) {
    if (entry.status === 'valid' && isSingle(entry.request)) {
      const exported = await findExported(toTrackIds(entry.request));
      if (exported) {
        exportedByLine.set(entry.line, exported);
      }
    }
  }
  if (exportedByLine.size > 0) {
    log(`-- ${exportedByLine.size} line(s) already exported to ${options.outputDir}: skipped (use --force to export them again).`);
  }

  /** @type {Array<Promise<TrackReport>>} */
  const pendingReports = [];
  /** First line that produced each track, keyed by `provider:id`. */
  const lineByTrack = new Map();
  const tracksPerLine = [];
  const add = (report) => pendingReports.push(Promise.resolve(report));

  /** Complete a track report with its line, and remember the exported track. */
  const finishReport = async (pendingReport, entry) => {
    const report = await pendingReport;
    const { trackId } = report.input;
    if (report.status === 'succeeded') {
      const { audioFile, compactAudioFile, videoFile } = report.producedFiles;
      await history.record(toTrackIds(entry.request, trackId), {
        files: [audioFile, compactAudioFile, videoFile].filter(Boolean),
        artist: report.selectedMetadata?.artist,
        title: report.selectedMetadata?.title,
      });
    }
    return { ...report, input: { ...lineInput(file, entry), ...(trackId ? { trackId } : {}), positionInResource: report.index } };
  };

  for (const [position, entry] of entries.entries()) {
    if (entry.status !== 'valid') {
      add(lineReport(file, entry, entry.status === 'duplicate' ? 'skipped' : 'failed', entry.reason));
      continue;
    }

    const exported = exportedByLine.get(entry.line);
    if (exported) {
      add({ ...lineReport(file, entry, 'skipped', REASON_ALREADY_EXPORTED), selectedMetadata: { artist: exported.artist, title: exported.title } });
      continue;
    }

    if (session.cancelled) {
      add(lineReport(file, entry, 'skipped', REASON_CANCELLED));
      continue;
    }

    const request = { ...entry.request, options };

    try {
      const expansion = await session.decide('', async () => {
        log(`\n--- Line ${entry.line}: ${entry.raw}`);
        if (request.provider === 'spotify' && request.resourceType === 'album' && !services.spotifySvc.hasCredentials()) {
          throw new Error('spotify_credentials_missing: Spotify albums require clientId/clientSecret in src/services/spotify.secret.js');
        }
        return expandRequest(request, services);
      });
      const trackReports = await runTracks({
        ...run,
        request,
        expansion,
        following: entries
          .slice(position + 1)
          .filter((next) => next.status === 'valid' && isSingle(next.request) && !exportedByLine.has(next.line))
          .map((next) => ({ request: { ...next.request, options } })),
        getSkipReason: async (sourceTrack) => {
          const ids = toTrackIds(request, sourceTrack?.sourceId);
          const seen = ids.find((id) => lineByTrack.has(id));
          if (seen) {
            return `duplicate_of_line_${lineByTrack.get(seen)}`;
          }
          for (const id of ids) {
            lineByTrack.set(id, entry.line);
          }
          return (await findExported(ids)) ? REASON_ALREADY_EXPORTED : null;
        },
      });

      if (trackReports.length === 0) {
        throw new Error(`No tracks found in this ${request.resourceType}.`);
      }
      for (const report of trackReports) {
        add(finishReport(report, entry));
      }
      if (!isSingle(request)) {
        tracksPerLine.push({ line: entry.line, tracks: trackReports.length, collectionName: expansion.collectionName });
      }
    } catch (err) {
      const reason = err?.message || String(err);
      warn(`[WARN] Line ${entry.line} failed: ${reason}`);
      add(lineReport(file, entry, 'failed', reason));
    }
  }

  session.announceWait();
  const reports = (await Promise.all(pendingReports)).map((report, i) => ({ ...report, index: i + 1 }));

  const breakdown = {};
  for (const { request } of entries) {
    if (request) {
      const key = `${request.provider} ${request.resourceType}`;
      breakdown[key] = (breakdown[key] || 0) + 1;
    }
  }

  return {
    request: { file, options },
    total: reports.length,
    tracks: reports,
    summary: buildSummary(reports),
    cancelled: session.cancelled,
    fileSummary: {
      linesRead: totalLines,
      ignored: totalLines - lines.length,
      invalid: invalidLines.length,
      duplicate: entries.filter((entry) => entry.status === 'duplicate').length,
      alreadyExported: reports.filter((report) => report.reason === REASON_ALREADY_EXPORTED).length,
      breakdown,
      tracksPerLine,
    },
  };
};

module.exports = { runFileBatch };
