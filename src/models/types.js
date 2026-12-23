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
 * @property {boolean} [isPlayable]
 * @property {string} [unavailableReason]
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
 * @property {{ provider: InputProvider, resourceType: ResourceType, resourceId: string, trackId?: string, storefront?: string }} input
 * @property {TrackOutcomeStatus} status
 * @property {boolean} itunesMatched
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
 * @property {NormalizedRequest} request
 * @property {string} [collectionName]
 * @property {number} total
 * @property {TrackReport[]} tracks
 * @property {{ succeeded: TrackReport[], partial: TrackReport[], skipped: TrackReport[], failed: TrackReport[] }} summary
 */

module.exports = {};
