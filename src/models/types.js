/**
 * @typedef {'spotify' | 'apple' | 'youtube'} InputProvider
 * @typedef {'track' | 'album' | 'playlist' | 'video'} ResourceType
 * @typedef {'itunes' | 'spotify' | 'youtube' | 'manual'} MetadataSource
 * @typedef {'succeeded' | 'partial' | 'skipped' | 'failed'} TrackOutcomeStatus
 */

/**
 * @typedef {object} RequestOptions
 * @property {string} outputDir
 * @property {boolean} video
 * @property {boolean} videoOnly
 * @property {boolean} auto
 * @property {number} [jobs] Tracks downloaded and encoded at the same time
 * @property {boolean} [force] File batches: export again what the history lists as done
 * @property {{ artist: string, title: string, album: string }} overrides
 */

/**
 * @typedef {object} NormalizedRequest
 * @property {InputProvider} provider
 * @property {ResourceType} resourceType
 * @property {string} resourceId
 * @property {string} [storefront]
 * @property {string} [searchHint] Apple Music URL slug, for the text-search fallback
 * @property {RequestOptions} options
 */

/**
 * A `--file` batch before the file is read.
 * @typedef {object} FileRequest
 * @property {string} file Absolute path of the input list
 * @property {RequestOptions} options
 */

/**
 * @typedef {object} InputLine
 * @property {number} line 1-based line number
 * @property {string} raw Trimmed line content
 */

/**
 * @typedef {InputLine & {
 *   status: 'valid' | 'invalid' | 'duplicate',
 *   request?: { provider: InputProvider, resourceType: ResourceType, resourceId: string, storefront?: string, searchHint?: string },
 *   reason?: string,
 *   message?: string,
 * }} ParsedInputLine
 */

/**
 * @typedef {object} FileSummary
 * @property {number} linesRead
 * @property {number} ignored Blank and comment lines
 * @property {number} invalid
 * @property {number} duplicate Lines repeating an earlier resource
 * @property {number} alreadyExported Tracks skipped because an earlier run exported them
 * @property {Record<string, number>} breakdown Count of lines per "provider resourceType"
 * @property {Array<{ line: number, tracks: number, collectionName?: string }>} tracksPerLine Expanded album/playlist lines
 */

/**
 * Internal business metadata model representing a track regardless of provider.
 * @typedef {object} TrackMetadata
 * @property {string} title
 * @property {string} artist
 * @property {string} [albumArtist]
 * @property {string} [album]
 * @property {number} [releaseYear]
 * @property {number} [trackNumber]
 * @property {number} [trackCount]
 * @property {number} [discNumber]
 * @property {number} [discCount]
 * @property {number} [durationMs]
 * @property {string | null} [coverUrl]
 * @property {string} [genre]
 * @property {string} [isrc]
 * @property {string[]} [allArtists]
 * @property {MetadataSource} [source]
 * @property {string} [sourceId]
 * @property {string} [collectionId] iTunes album edition
 * @property {string} [storefront]
 */

/**
 * @typedef {object} DurationComparison
 * @property {number | null} deltaSec
 * @property {boolean} isMismatch
 * @property {string} label
 * @property {string} referenceLabel
 * @property {string} displayText
 */

/**
 * @typedef {object} AudioMainReport
 * @property {'remux' | 'encode'} strategy
 * @property {string} outputCodec
 * @property {string | null} file
 */

/**
 * @typedef {object} AudioCompactReport
 * @property {'aac'} outputCodec
 * @property {number} bitrate
 * @property {string | null} file
 */

/**
 * @typedef {object} AudioReport
 * @property {string | null} sourceCodec
 * @property {string | null} sourceFormatId
 * @property {number | null} sourceBitrate
 * @property {number | null} sourceSampleRate
 * @property {AudioMainReport | null} main
 * @property {AudioCompactReport | null} compact
 * @property {string} [compactSkippedReason]
 */

/**
 * @typedef {object} TrackReport
 * @property {number} index
 * @property {{ provider?: InputProvider, resourceType?: ResourceType, resourceId?: string, trackId?: string, storefront?: string, mode?: 'file', file?: string, line?: number, raw?: string, positionInResource?: number }} input
 *   The provider fields are absent only for an invalid line of a file batch.
 * @property {TrackOutcomeStatus} status
 * @property {boolean} itunesMatched
 * @property {number | null} matchScore Match estimate (0-100) of the selected iTunes / Spotify entry
 * @property {{ source?: MetadataSource, sourceId?: string, storefront?: string, title?: string, artist?: string, album?: string, durationMs?: number } | null} selectedMetadata
 * @property {{ id: string, url: string, title: string, channel: string, durationSec: number | null, isArtTrack?: boolean, preDownloadDelta?: DurationComparison } | null} selectedVideo
 * @property {{ expectedDurationMs: number | null, actualDurationSec: number | null, delta: DurationComparison | null }} durationCheck
 * @property {AudioReport | null} audio
 * @property {{ audioFile: string | null, compactAudioFile: string | null, videoFile: string | null }} producedFiles
 * @property {string[]} warnings
 * @property {string | null} reason
 */

/**
 * @typedef {object} BatchReport
 * @property {NormalizedRequest | FileRequest} request
 * @property {string} [collectionName]
 * @property {number} total
 * @property {TrackReport[]} tracks
 * @property {{ succeeded: TrackReport[], partial: TrackReport[], skipped: TrackReport[], failed: TrackReport[] }} summary
 * @property {boolean} cancelled The user left a prompt: the remaining tracks were skipped
 * @property {FileSummary} [fileSummary] File batches only
 */

module.exports = {};
