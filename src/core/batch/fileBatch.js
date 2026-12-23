const { createTrackReport } = require('../../models/trackReport');
const { CANCELLED_REASON, buildSummary, expandRequest, resolveDeps, runTracks } = require('../pipeline');
const { parseInputLines } = require('./inputList');

/**
 * @typedef {import('../../models/types').TrackReport} TrackReport
 * @typedef {import('../../models/types').BatchReport} BatchReport
 * @typedef {import('../../models/types').ParsedInputLine} ParsedInputLine
 */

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
 * @param {{ file: string, lines: import('../../models/types').InputLine[], totalLines: number, options: import('../../models/types').RequestOptions }} batch
 * @param {import('../pipeline').PipelineDeps} [deps]
 * @returns {Promise<BatchReport>}
 */
const runFileBatch = async ({ file, lines, totalLines, options }, deps = {}) => {
  const { services, promptAdapter, cacheRoot } = resolveDeps(options, deps);
  const entries = parseInputLines(lines);
  const invalidLines = entries.filter((entry) => entry.status === 'invalid');
  const validCount = entries.filter((entry) => entry.status === 'valid').length;

  if (invalidLines.length > 0) {
    console.warn(`[WARN] ${invalidLines.length} invalid line(s):`);
    for (const { line, raw, reason, message } of invalidLines) {
      console.warn(`  line ${line}: ${reason} - ${raw} (${message})`);
    }
    if (!options.auto && validCount > 0 && !(await promptAdapter.confirmInvalidLines({ invalidLines, validCount }))) {
      throw new Error('Batch cancelled: fix the invalid lines and run it again.');
    }
  }

  /** @type {TrackReport[]} */
  const reports = [];
  /** First line that produced each track, keyed by `provider:id`. */
  const lineByTrack = new Map();
  const tracksPerLine = [];
  let cancelled = false;
  const add = (report) => reports.push({ ...report, index: reports.length + 1 });

  for (const entry of entries) {
    if (entry.status !== 'valid') {
      add(lineReport(file, entry, entry.status === 'duplicate' ? 'skipped' : 'failed', entry.reason));
      continue;
    }

    if (cancelled) {
      add(lineReport(file, entry, 'skipped', CANCELLED_REASON));
      continue;
    }

    const request = { ...entry.request, options };
    const isSingle = request.resourceType === 'track' || request.resourceType === 'video';
    console.log(`\n--- Line ${entry.line}: ${entry.raw}`);

    try {
      if (request.provider === 'spotify' && request.resourceType === 'album' && !services.spotifySvc.hasCredentials()) {
        throw new Error('spotify_credentials_missing: Spotify albums require clientId/clientSecret in src/services/spotify.secret.js');
      }
      const expansion = await expandRequest(request, services);
      const { reports: trackReports, cancelled: stopped } = await runTracks({
        request,
        expansion,
        promptAdapter,
        cacheRoot,
        services,
        duplicateOf: (sourceTrack) => {
          const ids = [isSingle ? request.resourceId : null, sourceTrack?.sourceId].filter(Boolean);
          const keys = ids.map((id) => `${request.provider}:${id}`);
          const seen = keys.find((key) => lineByTrack.has(key));
          if (seen) {
            return `duplicate_of_line_${lineByTrack.get(seen)}`;
          }
          for (const key of keys) {
            lineByTrack.set(key, entry.line);
          }
          return null;
        },
      });

      cancelled = stopped;
      if (trackReports.length === 0) {
        throw new Error(`No tracks found in this ${request.resourceType}.`);
      }
      for (const report of trackReports) {
        add({
          ...report,
          input: { ...lineInput(file, entry), ...(report.input.trackId ? { trackId: report.input.trackId } : {}), positionInResource: report.index },
        });
      }
      if (!isSingle) {
        tracksPerLine.push({ line: entry.line, tracks: trackReports.length, collectionName: expansion.collectionName });
      }
    } catch (err) {
      const reason = err?.message || String(err);
      console.warn(`[WARN] Line ${entry.line} failed: ${reason}`);
      add(lineReport(file, entry, 'failed', reason));
    }
  }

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
    cancelled,
    fileSummary: {
      linesRead: totalLines,
      ignored: totalLines - lines.length,
      invalid: invalidLines.length,
      duplicate: entries.filter((entry) => entry.status === 'duplicate').length,
      breakdown,
      tracksPerLine,
    },
  };
};

module.exports = { runFileBatch };
