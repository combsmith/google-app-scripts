/**
 * Main entry point for Google Drive AI Ingestion & Dual-Layer Auto-Tagging Engine.
 * PROD RUNTIME: Runs autonomously 24/7 in Google Apps Script via 15-minute Cloud Trigger.
 * Iterates page-by-page over Google Docs and text files the account OWNS, and
 * ingests only those filed under a canonical domain folder of the active domain
 * profile (see domain-profiles.gs). Tags go in the Drive description; bodies are
 * never edited.
 */

var DRIVE_AI_INGESTER_VERSION = 'v2.0.0-drive-continuous'

function deepFreezeGas_(obj) {
  if (obj === null || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (var key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      deepFreezeGas_(obj[key])
    }
  }
  return obj
}

var DRIVE_INGESTER_PENDING_KEY_ = 'DRIVE_INGESTER_PENDING_TAGGING'
var DRIVE_INGESTER_PENDING_GEN_KEY_ = 'DRIVE_INGESTER_PENDING_TAGGING_GEN'
var DRIVE_INGESTER_PENDING_CURSOR_KEY_ = 'DRIVE_INGESTER_PENDING_CURSOR'
var DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_ =
  'DRIVE_INGESTER_PENDING_PREVIEW_CURSOR'
// Tree-sweep position of a profile-switch dry run; never the live token.
var DRIVE_INGESTER_SWITCH_TREE_TOKEN_KEY_ = 'DRIVE_INGESTER_SWITCH_TREE_TOKEN'
// Root + target profile that the saved switch preview progress belongs to.
var DRIVE_INGESTER_SWITCH_TRANSITION_KEY_ = 'DRIVE_INGESTER_SWITCH_TRANSITION'
// Set when the last pending preview could not persist or finish its progress.
var pendingPreviewIncomplete_ = false
var DRIVE_INGESTER_LOOKUP_RESET_KEY_ = 'DRIVE_INGESTER_PENDING_LOOKUP_RESET'
/**
 * Per-shard and shard-count bounds for the double-buffered pending tagging
 * queue: 25 shards * 8,000 UTF-8 bytes = 200 KB max per generation (400 KB max
 * across generations A and B), staying strictly under Google Apps Script's
 * 500 KB ScriptProperties total quota. `writePendingTaggingMap_` fails closed
 * before filing so files stay safely in `00_Inbox` if capacity is reached.
 */
var DRIVE_INGESTER_PENDING_SHARD_LIMIT_BYTES_ = 8000
var DRIVE_INGESTER_MAX_PENDING_SHARDS_ = 25
var DRIVE_INGESTER_MAX_LOOKUP_FAILURES_ = 3

function normalizeOrganizationList_(org) {
  if (Array.isArray(org)) {
    return org.map((x) => String(x || '').trim()).filter((x) => x.length > 0)
  }
  if (typeof org === 'string' && org.trim().length > 0) {
    return [org.trim()]
  }
  return []
}

function resolveFrozenIngestionDocDate_(metadata, file, mimeType, services) {
  const explicitDate =
    metadata &&
    metadata.docDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(metadata.docDate).trim())
      ? String(metadata.docDate).trim()
      : ''
  if (explicitDate) return explicitDate

  const isNativeWorkspace = String(mimeType || '').startsWith(
    'application/vnd.google-apps.'
  )
  if (isNativeWorkspace || (metadata && metadata.docKind === 'evergreen')) {
    return ''
  }

  const lastUpdated =
    file && typeof file.getLastUpdated === 'function'
      ? file.getLastUpdated()
      : null
  const dt =
    lastUpdated instanceof Date && !Number.isNaN(lastUpdated.getTime())
      ? lastUpdated
      : new Date()
  const utils = services && services.Utilities
  return utils && typeof utils.formatDate === 'function'
    ? utils.formatDate(dt, 'America/Chicago', 'yyyy-MM-dd')
    : dt.toISOString().slice(0, 10)
}

function normalizeIngestionMetadata_(metadata, file, mimeType, services) {
  return Object.assign({}, metadata || {}, {
    organization: normalizeOrganizationList_(metadata && metadata.organization),
    docDate: resolveFrozenIngestionDocDate_(metadata, file, mimeType, services),
  })
}

function pendingShardKey_(idx, gen) {
  const prefix =
    gen === 'B'
      ? DRIVE_INGESTER_PENDING_KEY_ + '_B'
      : DRIVE_INGESTER_PENDING_KEY_
  return idx === 0 ? prefix : prefix + '_' + idx
}

function readActivePendingGen_(props) {
  if (!props || typeof props.getProperty !== 'function') return 'A'
  return props.getProperty(DRIVE_INGESTER_PENDING_GEN_KEY_) === 'B' ? 'B' : 'A'
}

function clearGenShards_(props, gen, startIdx) {
  if (!props || typeof props.deleteProperty !== 'function') return
  for (let t = startIdx; t < DRIVE_INGESTER_MAX_PENDING_SHARDS_; t++) {
    const staleKey = pendingShardKey_(t, gen)
    const existing =
      typeof props.getProperty === 'function'
        ? props.getProperty(staleKey)
        : null
    if (!existing) {
      if (t === 0 && startIdx === 0) props.deleteProperty(staleKey)
      break
    }
    props.deleteProperty(staleKey)
  }
}

function compactPendingEntry_(
  originalName,
  metadata,
  lookupFailures,
  quarantined
) {
  const src = metadata && typeof metadata === 'object' ? metadata : {}
  const entry = {
    originalName: String(originalName || ''),
    metadata: {
      canonicalDomain: src.canonicalDomain || '',
      subLabel: src.subLabel || '',
      title: src.title || '',
      docDate: src.docDate || '',
      docKind: src.docKind || '',
      organization: normalizeOrganizationList_(src.organization),
      people: Array.isArray(src.people) ? src.people : [],
      tags: Array.isArray(src.tags) ? src.tags : [],
    },
  }
  const failCount = Number(lookupFailures) || 0
  if (failCount > 0) {
    entry.lookupFailures = failCount
  }
  if (quarantined === true) {
    entry.quarantined = true
  }
  return entry
}

function parsePendingShardJson_(raw, shardKey) {
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch (parseErr) {
    throw new Error(
      'Malformed pending tagging shard "' +
        shardKey +
        '" — repair required: ' +
        parseErr.message
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'Malformed pending tagging shard "' +
        shardKey +
        '" — repair required: expected object'
    )
  }
  return parsed
}

function readPendingTaggingMap_(props) {
  if (!props || typeof props.getProperty !== 'function') return {}
  const activeGen = readActivePendingGen_(props)
  const combined = {}
  for (let idx = 0; idx < DRIVE_INGESTER_MAX_PENDING_SHARDS_; idx++) {
    const shardKey = pendingShardKey_(idx, activeGen)
    const raw = props.getProperty(shardKey)
    if (!raw) break
    const parsed = parsePendingShardJson_(raw, shardKey)
    Object.assign(combined, parsed)
  }
  return combined
}

function appendEntryToShards_(shards, current, id, entry) {
  const testBatch = Object.assign({}, current)
  testBatch[id] = entry
  if (
    utf8ByteLength(JSON.stringify(testBatch)) <=
    DRIVE_INGESTER_PENDING_SHARD_LIMIT_BYTES_
  ) {
    return testBatch
  }
  if (Object.keys(current).length > 0) {
    shards.push(current)
  }
  const singleShard = {}
  singleShard[id] = entry
  if (
    utf8ByteLength(JSON.stringify(singleShard)) >
    DRIVE_INGESTER_PENDING_SHARD_LIMIT_BYTES_
  ) {
    return null
  }
  return singleShard
}

function buildPendingShards_(map) {
  const keys = Object.keys(map || {})
  if (keys.length === 0) return []
  const shards = []
  let current = {}
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i]
    const nextCurrent = appendEntryToShards_(shards, current, id, map[id])
    if (!nextCurrent) return null
    current = nextCurrent
  }
  if (Object.keys(current).length > 0) {
    shards.push(current)
  }
  return shards.length <= DRIVE_INGESTER_MAX_PENDING_SHARDS_ ? shards : null
}

function readLookupResetMarkers_(props) {
  if (!props || typeof props.getProperty !== 'function') return {}
  try {
    const raw = props.getProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null
  } catch {
    return null
  }
}

function markUncommittedLookupReset_(props, fileId, entry) {
  if (entry && typeof entry === 'object') {
    entry.lookupResetPending = true
  }
  if (!props || typeof props.setProperty !== 'function' || !fileId) return
  try {
    const markers = readLookupResetMarkers_(props) || {}
    markers[fileId] = true
    props.setProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_, JSON.stringify(markers))
  } catch {
    // Non-blocking fallback flag already set on entry
  }
}

function clearUncommittedLookupReset_(props, fileId, entry) {
  if (entry && typeof entry === 'object') {
    delete entry.lookupResetPending
  }
  if (!props || !fileId) return
  try {
    const markers = readLookupResetMarkers_(props)
    if (!markers || !markers[fileId]) return
    delete markers[fileId]
    if (Object.keys(markers).length > 0) {
      if (typeof props.setProperty === 'function') {
        props.setProperty(
          DRIVE_INGESTER_LOOKUP_RESET_KEY_,
          JSON.stringify(markers)
        )
      }
      return
    }
    if (typeof props.deleteProperty === 'function') {
      props.deleteProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_)
    } else if (typeof props.setProperty === 'function') {
      props.setProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_, '{}')
    }
  } catch {
    // Best-effort cleanup
  }
}

function clearEmptyPendingQueue_(props, curGen) {
  const altGen = curGen === 'B' ? 'A' : 'B'
  clearGenShards_(props, curGen, 0)
  clearGenShards_(props, altGen, 0)
  if (typeof props.deleteProperty === 'function') {
    props.deleteProperty(DRIVE_INGESTER_PENDING_GEN_KEY_)
    props.deleteProperty(DRIVE_INGESTER_PENDING_CURSOR_KEY_)
    props.deleteProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_)
    return true
  }
  if (typeof props.setProperty === 'function') {
    props.setProperty(pendingShardKey_(0, curGen), '{}')
    props.setProperty(DRIVE_INGESTER_LOOKUP_RESET_KEY_, '{}')
  }
  return true
}

function commitPendingGeneration_(props, shards, curGen, targetGen) {
  for (let s = 0; s < shards.length; s++) {
    props.setProperty(pendingShardKey_(s, targetGen), JSON.stringify(shards[s]))
  }
  clearGenShards_(props, targetGen, shards.length)
  if (targetGen === 'B') {
    props.setProperty(DRIVE_INGESTER_PENDING_GEN_KEY_, 'B')
    return
  }
  if (curGen === 'B') {
    if (typeof props.deleteProperty === 'function') {
      props.deleteProperty(DRIVE_INGESTER_PENDING_GEN_KEY_)
    } else {
      props.setProperty(DRIVE_INGESTER_PENDING_GEN_KEY_, 'A')
    }
  }
}

function writePendingTaggingMap_(props, map) {
  if (!props || typeof props.setProperty !== 'function') return false
  const shards = buildPendingShards_(map)
  if (!shards) {
    console.warn(
      '[processDriveFilesWithAiIngester] Pending tagging queue exceeds bounded ScriptProperties capacity.'
    )
    return false
  }
  let curGen = 'A'
  let hasExistingQueue = false
  let targetGen = 'A'
  try {
    curGen = readActivePendingGen_(props)
    hasExistingQueue = Boolean(
      typeof props.getProperty === 'function' &&
      props.getProperty(pendingShardKey_(0, curGen))
    )
    targetGen = hasExistingQueue ? (curGen === 'B' ? 'A' : 'B') : 'A'
    if (shards.length === 0) {
      return clearEmptyPendingQueue_(props, curGen)
    }
    commitPendingGeneration_(props, shards, curGen, targetGen)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not persist pending tagging state: ' +
        e.message
    )
    return false
  }
  if (hasExistingQueue && targetGen !== curGen) {
    try {
      clearGenShards_(props, curGen, 0)
    } catch (cleanupErr) {
      console.warn(
        '[processDriveFilesWithAiIngester] Could not clear retired pending generation "' +
          curGen +
          '": ' +
          cleanupErr.message
      )
    }
  }
  return true
}

function recordPendingTagging_(props, fileId, originalName, metadata) {
  if (!props || !fileId || typeof props.setProperty !== 'function') {
    return false
  }
  try {
    const map = readPendingTaggingMap_(props)
    const existingOrig = map[fileId] && map[fileId].originalName
    map[fileId] = compactPendingEntry_(existingOrig || originalName, metadata)
    return writePendingTaggingMap_(props, map)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state before record: ' +
        e.message
    )
    return false
  }
}

function clearPendingTagging_(props, fileId) {
  if (!props || !fileId) return false
  try {
    const map = readPendingTaggingMap_(props)
    if (!Object.prototype.hasOwnProperty.call(map, fileId)) return true
    delete map[fileId]
    const saved = writePendingTaggingMap_(props, map)
    if (saved) {
      clearUncommittedLookupReset_(props, fileId, null)
    }
    return saved
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state before clear: ' +
        e.message
    )
    return false
  }
}

function shouldCarryOriginalName_(file, filingResult, savedOriginalName) {
  if (!savedOriginalName) return false
  const currentName = typeof file.getName === 'function' ? file.getName() : ''
  if (currentName && currentName !== savedOriginalName) return true
  return Boolean(
    filingResult &&
    (filingResult.moved || filingResult.renamed) &&
    filingResult.fileName !== savedOriginalName
  )
}

function reconcilePendingMetadataBeforeMove_(file, metadata, config, services) {
  const driveApp = services?.DriveApp
  if (!file || !driveApp || isExcludedDriveFile(file, config)) {
    return metadata
  }
  if (
    isFileDirectlyInConfiguredInbox_(file, config, driveApp) ||
    isFileDirectlyInConfiguredRoot_(file, config, driveApp, { rethrow: true })
  ) {
    return metadata
  }
  const directDomainParent = getDirectCanonicalDomainParent_(
    file,
    config,
    driveApp,
    { rethrow: true }
  )
  return reconcileMetadataWithDirectDomain_(
    metadata,
    directDomainParent,
    config
  )
}

function persistReconciledPendingIfChanged_(
  props,
  fileId,
  savedOriginalName,
  normalizedMeta,
  effectiveMeta
) {
  const changed =
    effectiveMeta &&
    (effectiveMeta.canonicalDomain !== normalizedMeta?.canonicalDomain ||
      effectiveMeta.subLabel !== normalizedMeta?.subLabel)
  if (!changed) return true
  const saved = recordPendingTagging_(
    props,
    fileId,
    savedOriginalName,
    effectiveMeta
  )
  if (!saved) {
    console.warn(
      '[processDriveFilesWithAiIngester] Skipping filing because reconciled pending state could not be persisted: ' +
        savedOriginalName
    )
  }
  return saved
}

function executeDriveFilingOrInPlaceRename_(
  file,
  filingMeta,
  config,
  services
) {
  if (isExcludedDriveFile(file, config)) {
    return {
      moved: false,
      renamed: false,
      reason: 'ineligible-for-in-place-rename',
    }
  }
  const result = autoFileInboxItem(file, filingMeta, config, services)
  if (result && result.reason === 'not-in-inbox') {
    if (
      !isInCanonicalFolderTree_(
        file,
        config?.canonicalDomains,
        null,
        config,
        services?.DriveApp,
        { rethrow: true }
      )
    ) {
      return {
        moved: false,
        renamed: false,
        reason: 'ineligible-for-in-place-rename',
      }
    }
    // Fail closed on an off-list domain, same as the inbox path.
    if (
      !resolveTargetDomainForFiling_(
        filingMeta,
        config,
        '',
        filingMeta?.originalName ||
          (typeof file.getName === 'function' ? file.getName() : '')
      )
    ) {
      return { moved: false, renamed: false, reason: 'invalid-domain' }
    }
    return normalizeManualCanonicalFileInPlace_(file, filingMeta, services, {
      dryRun: Boolean(config?.cleanupDryRun),
    })
  }
  return result
}

function resolveFileLabelForLog_(file, fallbackName) {
  return (typeof file.getName === 'function' && file.getName()) || fallbackName
}

function runDryRunFilingPreview_(
  file,
  metadata,
  originalNameBeforeMove,
  config,
  services
) {
  const mime = typeof file.getMimeType === 'function' ? file.getMimeType() : ''
  const normalizedMeta = normalizeIngestionMetadata_(
    metadata,
    file,
    mime,
    services
  )
  const savedOriginal =
    originalNameBeforeMove ||
    (typeof file.getName === 'function' ? file.getName() : '')
  const filingMeta = savedOriginal
    ? Object.assign({}, normalizedMeta, { originalName: savedOriginal })
    : normalizedMeta
  const preview = executeDriveFilingOrInPlaceRename_(
    file,
    filingMeta,
    config,
    services
  )
  return Boolean(preview?.dryRun)
}

function completeFileFilingAndTagging_(
  file,
  metadata,
  originalNameBeforeMove,
  config,
  services,
  props
) {
  if (config?.cleanupDryRun) {
    runDryRunFilingPreview_(
      file,
      metadata,
      originalNameBeforeMove,
      config,
      services
    )
    return false
  }
  const fileId = typeof file.getId === 'function' ? file.getId() : ''
  let pendingMap = {}
  try {
    pendingMap = readPendingTaggingMap_(props)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state: ' +
        e.message
    )
    return false
  }
  const alreadyPending = Boolean(
    fileId && Object.prototype.hasOwnProperty.call(pendingMap, fileId)
  )
  const mime = typeof file.getMimeType === 'function' ? file.getMimeType() : ''
  const normalizedMeta = alreadyPending
    ? metadata
    : normalizeIngestionMetadata_(metadata, file, mime, services)
  const savedOriginalName =
    (alreadyPending && pendingMap[fileId].originalName) ||
    originalNameBeforeMove ||
    file.getName()

  if (
    !alreadyPending &&
    !recordPendingTagging_(props, fileId, savedOriginalName, normalizedMeta)
  ) {
    console.warn(
      '[processDriveFilesWithAiIngester] Skipping filing because pending retry state could not be persisted: ' +
        savedOriginalName
    )
    return false
  }

  let effectiveMeta = normalizedMeta
  let filingResult = null
  try {
    effectiveMeta = reconcilePendingMetadataBeforeMove_(
      file,
      normalizedMeta,
      config,
      services
    )
    if (
      !persistReconciledPendingIfChanged_(
        props,
        fileId,
        savedOriginalName,
        normalizedMeta,
        effectiveMeta
      )
    ) {
      return false
    }
    const filingMeta = savedOriginalName
      ? Object.assign({}, effectiveMeta, { originalName: savedOriginalName })
      : effectiveMeta
    filingResult = executeDriveFilingOrInPlaceRename_(
      file,
      filingMeta,
      config,
      services
    )
  } catch (filingErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Filing lookup failed; keeping pending retry entry for: ' +
        savedOriginalName +
        ': ' +
        filingErr.message
    )
    return false
  }
  if (filingResult && filingResult.reason === 'invalid-domain') {
    // Fail closed: never tag an unfiled file as indexed. Clearing the pending
    // entry lets the next run re-classify it from 00_Inbox.
    clearPendingTagging_(props, fileId)
    return false
  }
  if (filingResult && filingResult.reason === 'collision-cap-exhausted') {
    console.warn(
      '[processDriveFilesWithAiIngester] Collision cap exhausted during filing; skipping tagging for retry: ' +
        savedOriginalName
    )
    clearPendingTagging_(props, fileId)
    return false
  }

  const tagBase = filingResult?.metadata || effectiveMeta
  const metadataForTag = shouldCarryOriginalName_(
    file,
    filingResult,
    savedOriginalName
  )
    ? Object.assign({}, tagBase, { originalName: savedOriginalName })
    : tagBase

  const tagged = applyDualLayerTagsToDriveFile(file, metadataForTag, services)
  if (!tagged) {
    const labelName = resolveFileLabelForLog_(file, savedOriginalName)
    console.warn(
      '[processDriveFilesWithAiIngester] Tagging failed; keeping pending retry entry for: ' +
        labelName
    )
    return false
  }

  clearPendingTagging_(props, fileId)
  return true
}

function updatePendingEntryState_(
  props,
  fileId,
  entry,
  failureCount,
  quarantined
) {
  try {
    const latestMap = readPendingTaggingMap_(props)
    if (!Object.prototype.hasOwnProperty.call(latestMap, fileId)) {
      clearUncommittedLookupReset_(props, fileId, entry)
      return true
    }
    const cur = latestMap[fileId] || entry
    latestMap[fileId] = compactPendingEntry_(
      cur.originalName || entry.originalName,
      cur.metadata || entry.metadata,
      failureCount,
      quarantined
    )
    const saved = writePendingTaggingMap_(props, latestMap)
    if (!saved) {
      console.warn(
        '[processDriveFilesWithAiIngester] Could not persist pending state update for "' +
          fileId +
          '".'
      )
      if (failureCount === 0 && !quarantined) {
        markUncommittedLookupReset_(props, fileId, entry)
      }
      return false
    }
    clearUncommittedLookupReset_(props, fileId, entry)
    return true
  } catch (updateErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not update lookup failure count for "' +
        fileId +
        '": ' +
        updateErr.message
    )
    if (failureCount === 0 && !quarantined) {
      markUncommittedLookupReset_(props, fileId, entry)
    }
    return false
  }
}

function handlePendingLookupFailure_(props, fileId, entry, lookupErr) {
  const markers = readLookupResetMarkers_(props)
  const hasPendingReset = Boolean(
    (entry && entry.lookupResetPending) ||
    markers === null ||
    (markers && markers[fileId])
  )
  const priorFailures = hasPendingReset ? 0 : Number(entry.lookupFailures) || 0
  const nextFailures = priorFailures + 1
  if (nextFailures >= DRIVE_INGESTER_MAX_LOOKUP_FAILURES_) {
    updatePendingEntryState_(props, fileId, entry, nextFailures, true)
    console.error(
      '[processDriveFilesWithAiIngester] Quarantining pending tagging entry "' +
        fileId +
        '" after ' +
        nextFailures +
        ' failed getFileById lookups: ' +
        lookupErr.message
    )
    return
  }
  updatePendingEntryState_(props, fileId, entry, nextFailures, false)
  console.warn(
    '[processDriveFilesWithAiIngester] Pending getFileById lookup failed (' +
      nextFailures +
      '/' +
      DRIVE_INGESTER_MAX_LOOKUP_FAILURES_ +
      ') for "' +
      fileId +
      '": ' +
      lookupErr.message
  )
}

function isPendingFileMissingOrTrashed_(props, fileId, file) {
  if (!file) {
    clearPendingTagging_(props, fileId)
    return true
  }
  let trashed = false
  try {
    trashed = typeof file.isTrashed === 'function' && file.isTrashed()
  } catch (trashErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Trash check failed for "' +
        fileId +
        '": ' +
        trashErr.message
    )
    return true
  }
  if (trashed) {
    clearPendingTagging_(props, fileId)
    return true
  }
  return false
}

function retrySinglePendingEntry_(props, fileId, entry, config, services) {
  if (!entry || !entry.metadata) {
    clearPendingTagging_(props, fileId)
    return false
  }
  let file = null
  try {
    file = services.DriveApp.getFileById(fileId)
  } catch (lookupErr) {
    handlePendingLookupFailure_(props, fileId, entry, lookupErr)
    return false
  }
  if (isPendingFileMissingOrTrashed_(props, fileId, file)) {
    return false
  }
  let completed = false
  try {
    completed = completeFileFilingAndTagging_(
      file,
      entry.metadata,
      entry.originalName,
      config,
      services,
      props
    )
  } catch (pendingErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Pending tagging retry failed for "' +
        fileId +
        '": ' +
        pendingErr.message
    )
  }
  if (!completed && (Number(entry.lookupFailures) > 0 || entry.quarantined)) {
    updatePendingEntryState_(props, fileId, entry, 0, false)
  }
  return completed
}

function resolvePendingStartIndex_(props, pendingIds) {
  if (!props || typeof props.getProperty !== 'function') return 0
  try {
    const savedCursor = props.getProperty(DRIVE_INGESTER_PENDING_CURSOR_KEY_)
    const foundIdx = savedCursor ? pendingIds.indexOf(savedCursor) : -1
    return foundIdx > 0 ? foundIdx : 0
  } catch {
    return 0
  }
}

function updatePendingCursor_(props, pendingIds, startIdx, attempts) {
  if (!props || typeof props.setProperty !== 'function') return
  try {
    const nextIdx = (startIdx + attempts) % pendingIds.length
    if (nextIdx === 0 || attempts >= pendingIds.length) {
      if (typeof props.deleteProperty === 'function') {
        props.deleteProperty(DRIVE_INGESTER_PENDING_CURSOR_KEY_)
      }
      return
    }
    props.setProperty(DRIVE_INGESTER_PENDING_CURSOR_KEY_, pendingIds[nextIdx])
  } catch {
    // Non-blocking cursor persistence
  }
}

/**
 * Dry-run preview of the pending-tagging queue: logs each intended filing or
 * in-place rename without applying it. Read-only: pending entries, retry
 * counters, quarantine state and the cursor are left untouched so the next
 * live run retries them.
 */
function previewPendingTagging_(props, config, services, maxFiles) {
  // Incomplete until proven otherwise, so a failed queue read cannot read as
  // a fully previewed queue.
  pendingPreviewIncomplete_ = true
  let pendingMap = {}
  try {
    pendingMap = readPendingTaggingMap_(props)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state for dry-run preview: ' +
        e.message
    )
    return 0
  }
  const pendingIds = Object.keys(pendingMap).filter(
    (id) => !pendingMap[id] || !pendingMap[id].quarantined
  )
  const driveApp = services && services.DriveApp
  pendingPreviewIncomplete_ = false
  if (pendingIds.length === 0) {
    // An empty queue is fully previewed: drop any stale preview cursor.
    try {
      props.deleteProperty(DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_)
    } catch {
      // Non-blocking preview cursor cleanup
    }
    return 0
  }
  if (!driveApp || typeof driveApp.getFileById !== 'function') {
    pendingPreviewIncomplete_ = true
    return 0
  }
  const rawLimit = Number(maxFiles)
  const budget = rawLimit > 0 ? Math.floor(rawLimit) : pendingIds.length
  // Dedicated preview cursor (never the live retry cursor) so budget-limited
  // dry runs rotate through the whole queue instead of re-previewing the head.
  let startIdx = 0
  let saved = ''
  try {
    saved = props.getProperty(DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_)
    const idx = saved ? pendingIds.indexOf(saved) : -1
    startIdx = idx > 0 ? idx : 0
  } catch {
    startIdx = 0
  }
  const attempts = Math.min(budget, pendingIds.length)
  let failedId = ''
  for (let i = 0; i < attempts; i++) {
    const fileId = pendingIds[(startIdx + i) % pendingIds.length]
    const entry = pendingMap[fileId]
    if (!entry || !entry.metadata) continue
    let lookedUp = false
    try {
      const file = driveApp.getFileById(fileId)
      if (!file || (typeof file.isTrashed === 'function' && file.isTrashed())) {
        continue
      }
      lookedUp = true
      runDryRunFilingPreview_(
        file,
        entry.metadata,
        entry.originalName,
        config,
        services
      )
    } catch (previewErr) {
      console.warn(
        '[processDriveFilesWithAiIngester] Dry-run preview of pending entry "' +
          fileId +
          '" failed: ' +
          previewErr.message
      )
      // A failed preview of a reachable file holds the cursor at that entry so
      // it is previewed again. Unreachable (deleted) files are skipped, as the
      // live retry cannot file them either, but a lookup error still keeps the
      // switch incomplete so a transient failure is never filed unpreviewed.
      if (lookedUp && !failedId) failedId = fileId
      else if (!lookedUp) pendingPreviewIncomplete_ = true
    }
  }
  // Progress is committed only after the batch ran, so an interrupted or
  // failed batch is repeated instead of being skipped.
  try {
    const nextIdx = (startIdx + attempts) % pendingIds.length
    if (failedId) {
      props.setProperty(DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_, failedId)
    } else if (nextIdx === 0 || attempts >= pendingIds.length) {
      if (saved)
        props.deleteProperty(DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_)
    } else {
      props.setProperty(
        DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_,
        pendingIds[nextIdx]
      )
    }
  } catch {
    // Persistence failed: a missing cursor must not read as a finished queue.
    pendingPreviewIncomplete_ = true
  }
  if (failedId) pendingPreviewIncomplete_ = true
  return 0
}

function processPendingTagging_(props, config, services, maxFiles) {
  if (config?.cleanupDryRun) {
    return previewPendingTagging_(props, config, services, maxFiles)
  }
  let pendingMap = {}
  try {
    pendingMap = readPendingTaggingMap_(props)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state for retries: ' +
        e.message
    )
    return 0
  }
  const pendingIds = Object.keys(pendingMap).filter(
    (id) => !pendingMap[id] || !pendingMap[id].quarantined
  )
  if (pendingIds.length === 0) return 0
  const driveApp = services && services.DriveApp
  if (!driveApp || typeof driveApp.getFileById !== 'function') return 0

  const rawLimit = Number(maxFiles)
  const maxAttempts = rawLimit > 0 ? Math.floor(rawLimit) : pendingIds.length
  const attemptBudget = Math.min(pendingIds.length, maxAttempts)
  const startIdx = resolvePendingStartIndex_(props, pendingIds)

  let completed = 0
  let attempts = 0
  for (; attempts < attemptBudget; attempts++) {
    const fileId = pendingIds[(startIdx + attempts) % pendingIds.length]
    if (
      retrySinglePendingEntry_(
        props,
        fileId,
        pendingMap[fileId],
        config,
        services
      )
    ) {
      completed++
    }
  }
  updatePendingCursor_(props, pendingIds, startIdx, attempts)
  return completed
}

function resumeQuarantinedPendingTagging(props, config, services, options) {
  let pendingMap = {}
  try {
    pendingMap = readPendingTaggingMap_(props)
  } catch (e) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not read pending tagging state for quarantine resume: ' +
        e.message
    )
    return 0
  }
  const driveApp = services && services.DriveApp
  if (!driveApp || typeof driveApp.getFileById !== 'function') return 0

  const targetFileId =
    typeof options === 'string' ? options : (options && options.fileId) || ''
  const rawLimit =
    options && typeof options === 'object' ? Number(options.maxFiles) : 0
  const maxLimit = rawLimit > 0 ? Math.floor(rawLimit) : 0

  const quarantinedIds = Object.keys(pendingMap).filter(
    (id) =>
      pendingMap[id] &&
      pendingMap[id].quarantined === true &&
      (!targetFileId || id === targetFileId)
  )
  const limit =
    maxLimit > 0
      ? Math.min(quarantinedIds.length, maxLimit)
      : quarantinedIds.length
  let completed = 0
  for (let i = 0; i < limit; i++) {
    const fileId = quarantinedIds[i]
    if (
      retrySinglePendingEntry_(
        props,
        fileId,
        pendingMap[fileId],
        config,
        services
      )
    ) {
      completed++
    }
  }
  return completed
}

function resumeQuarantinedDriveTagging(fileId) {
  var config = getDriveIngesterConfig()
  if (rejectInvalidDomainProfile_(config, 'resumeQuarantinedDriveTagging')) {
    return 0
  }
  var lock = LockService.getScriptLock()
  if (!lock.tryLock(5000)) {
    console.log(
      '[resumeQuarantinedDriveTagging] Another ingestion run is in progress; skipping.'
    )
    return 0
  }
  var services = {
    DocumentApp: typeof DocumentApp !== 'undefined' ? DocumentApp : null,
    MimeType: typeof MimeType !== 'undefined' ? MimeType : null,
    UrlFetchApp: typeof UrlFetchApp !== 'undefined' ? UrlFetchApp : null,
    Utilities: typeof Utilities !== 'undefined' ? Utilities : null,
    DriveApp: typeof DriveApp !== 'undefined' ? DriveApp : null,
    Drive: typeof Drive !== 'undefined' ? Drive : null,
    ScriptApp: typeof ScriptApp !== 'undefined' ? ScriptApp : null,
  }
  try {
    var props = PropertiesService.getScriptProperties()
    return resumeQuarantinedPendingTagging(
      props,
      config,
      services,
      fileId ? { fileId: String(fileId) } : {}
    )
  } finally {
    lock.releaseLock()
  }
}

/**
 * Per-root marker of the last domain profile applied (#734). One short Script
 * Property per root: `DRIVE_INGESTER_PROFILE:<rootId|rootName|MY_DRIVE>`. A
 * missing marker means the registry default (`household`), so existing
 * household installs never write one.
 */
const DRIVE_INGESTER_PROFILE_KEY_PREFIX_ = 'DRIVE_INGESTER_PROFILE:'

function profileMarkerKey_(config) {
  const root =
    String(config?.driveRootFolderId || '').trim() ||
    String(config?.driveRootFolderName || '').trim()
  return DRIVE_INGESTER_PROFILE_KEY_PREFIX_ + (root || 'MY_DRIVE')
}

/**
 * Compares the resolved profile with the one last applied to this root. An
 * unreadable marker fails safe: it counts as a switch.
 * @returns {{key: string, previousProfile: string, currentProfile: string, switched: boolean}}
 */
function detectProfileSwitch_(props, config) {
  const defaultProfile = getDomainProfileRegistry_().DEFAULT_DOMAIN_PROFILE
  const currentProfile =
    String(config?.domainProfile || '').trim() || defaultProfile
  const key = profileMarkerKey_(config)
  let previousProfile
  let rootChanged = false
  try {
    const rawMarker = String(props.getProperty(key) || '').trim()
    previousProfile = rawMarker || defaultProfile
    // Only a root with no marker of its own can be a root change. A recorded
    // marker (even the default one) means the transition already completed.
    if (!rawMarker) {
      try {
        const allProps = props.getProperties ? props.getProperties() : {}
        for (const propKey in allProps) {
          if (
            propKey.startsWith(DRIVE_INGESTER_PROFILE_KEY_PREFIX_) &&
            propKey !== key
          ) {
            const otherProfile = String(allProps[propKey] || '').trim()
            if (otherProfile && otherProfile !== defaultProfile) {
              rootChanged = true
              previousProfile = otherProfile
              break
            }
          }
        }
      } catch (e) {
        console.warn(
          '[profile-switch] Could not check for root change; unreadable: ' +
            e.message
        )
        // Unreadable root-change state fails closed: treat as a switch.
        rootChanged = true
      }
    }
  } catch (e) {
    console.warn(
      '[profile-switch] Could not read last-applied profile "' +
        key +
        '"; treating this run as a profile switch: ' +
        e.message
    )
    previousProfile = '[unreadable]'
  }
  return {
    key: key,
    previousProfile: previousProfile,
    currentProfile: currentProfile,
    switched: previousProfile !== currentProfile || rootChanged,
  }
}

/**
 * On a profile switch, returns a copy of `config` with `cleanupDryRun` forced
 * on, so this run logs intended renames and moves and performs none.
 * @returns {{config: object, profileSwitch: object}}
 */
function applyProfileSwitchDryRun_(props, config) {
  const profileSwitch = detectProfileSwitch_(props, config)
  if (!profileSwitch.switched) {
    return { config: config, profileSwitch: profileSwitch }
  }
  // Preview progress belongs to one root + target transition; a different one
  // restarts both the tree sweep and the pending preview from the start.
  try {
    const transitionId = profileSwitch.key + '>' + profileSwitch.currentProfile
    if (
      props.getProperty(DRIVE_INGESTER_SWITCH_TRANSITION_KEY_) !== transitionId
    ) {
      props.deleteProperty(DRIVE_INGESTER_SWITCH_TREE_TOKEN_KEY_)
      props.deleteProperty(DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_)
      props.setProperty(DRIVE_INGESTER_SWITCH_TRANSITION_KEY_, transitionId)
    }
  } catch (transitionErr) {
    console.warn(
      '[profile-switch] Could not bind preview progress to the transition: ' +
        transitionErr.message
    )
  }
  console.log(
    '[profile-switch] Profile switch detected for ' +
      profileSwitch.key +
      ': "' +
      profileSwitch.previousProfile +
      '" -> "' +
      profileSwitch.currentProfile +
      '". This run is dry-run-only: intended renames and moves are logged, none are performed.'
  )
  return {
    config: Object.assign({}, config, { cleanupDryRun: true }),
    profileSwitch: profileSwitch,
  }
}

/**
 * True when another root holds a non-default profile marker. Unreadable state
 * counts as true: writing an explicit marker is always safe.
 */
function hasOtherRootNonDefaultMarker_(props, key) {
  try {
    const defaultProfile = getDomainProfileRegistry_().DEFAULT_DOMAIN_PROFILE
    const allProps = props.getProperties ? props.getProperties() : {}
    for (const propKey in allProps) {
      if (
        propKey.startsWith(DRIVE_INGESTER_PROFILE_KEY_PREFIX_) &&
        propKey !== key
      ) {
        const other = String(allProps[propKey] || '').trim()
        if (other && other !== defaultProfile) return true
      }
    }
    return false
  } catch {
    return true
  }
}

/**
 * Records the profile applied by a completed switch run, so only the first
 * run after a switch is dry-run-only. The default profile clears the marker.
 * To prevent live processing of never-previewed pending files after a
 * budget-limited dry-run, only record if there are no pending files left (#734).
 */
function recordAppliedProfile_(props, profileSwitch, pendingFileCount) {
  if (!profileSwitch?.switched) return
  const hasPendingFiles = pendingFileCount && pendingFileCount > 0
  if (hasPendingFiles) {
    console.warn(
      '[profile-switch] Profile switch run is complete, but ' +
        pendingFileCount +
        ' pending files remain unpreviewed in dry-run mode. The next run will stay dry-run-only to preview the rest of the pending queue.'
    )
    return
  }
  try {
    props.deleteProperty(DRIVE_INGESTER_SWITCH_TRANSITION_KEY_)
  } catch {
    // Non-blocking: a stale id only restarts the next switch's preview.
  }
  try {
    const defaultProfile = getDomainProfileRegistry_().DEFAULT_DOMAIN_PROFILE
    if (profileSwitch.currentProfile === defaultProfile) {
      if (hasOtherRootNonDefaultMarker_(props, profileSwitch.key)) {
        // Keep an explicit marker so another root's history is not re-read
        // as a fresh switch on every run.
        props.setProperty(profileSwitch.key, defaultProfile)
      } else {
        props.deleteProperty(profileSwitch.key)
      }
    } else {
      props.setProperty(profileSwitch.key, profileSwitch.currentProfile)
    }
  } catch (e) {
    console.warn(
      '[profile-switch] Could not record applied profile "' +
        profileSwitch.currentProfile +
        '"; the next run stays dry-run-only: ' +
        e.message
    )
  }
}

function processSingleDriveCandidate_(file, ctx) {
  const {
    config,
    services,
    props,
    runPendingMap,
    seenFileIds,
    maxFilesPerRun,
  } = ctx
  if (!file || ctx.processedCount >= maxFilesPerRun) {
    return 'skipped'
  }
  // A throwing getId must not escape the per-file boundary and stall the sweep.
  var currentFileId = ''
  try {
    currentFileId = typeof file.getId === 'function' ? file.getId() : ''
  } catch (idErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Failed to retrieve file id: ' +
        idErr.message
    )
    return 'skipped'
  }
  if (
    currentFileId &&
    seenFileIds &&
    Object.prototype.hasOwnProperty.call(seenFileIds, currentFileId)
  ) {
    return 'duplicate'
  }
  if (currentFileId && seenFileIds) {
    seenFileIds[currentFileId] = true
  }

  // Cache the name once. If it cannot be read, skip the candidate: a placeholder
  // name would be persisted as the original filename and drop the extension.
  var fileName
  try {
    fileName = file.getName()
  } catch (nameErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Failed to retrieve file name: ' +
        nameErr.message
    )
    return 'skipped'
  }

  try {
    var description = ''
    try {
      description = file.getDescription() || ''
    } catch (descErr) {
      console.warn(
        '[processDriveFilesWithAiIngester] Failed reading description for "' +
          fileName +
          '"; skipping: ' +
          descErr.message
      )
      return 'skipped'
    }

    var isIndexed = description.indexOf('[AI_INDEXED]') !== -1
    var mime = file.getMimeType()

    // 1. Skip if already tagged & indexed or queued in pending retry state
    if (isIndexed) {
      return 'skipped'
    }
    if (
      currentFileId &&
      Object.prototype.hasOwnProperty.call(runPendingMap, currentFileId)
    ) {
      return 'skipped'
    }

    // 2. Skip files residing in excluded backup/archive/system folders
    if (isExcludedDriveFile(file, config)) {
      return 'skipped'
    }

    // 3. Handle broken shortcuts & filter to eligible document/image MIME types
    var isInboxFile = isFileDirectlyInConfiguredInbox_(
      file,
      config,
      services.DriveApp
    )
    var isRootFile =
      !isInboxFile &&
      isFileDirectlyInConfiguredRoot_(file, config, services.DriveApp)
    var directDomainParent =
      !isInboxFile && !isRootFile
        ? getDirectCanonicalDomainParent_(file, config, services.DriveApp)
        : ''
    if (
      !isInboxFile &&
      !isRootFile &&
      !isInCanonicalFolderTree_(
        file,
        config.canonicalDomains,
        {},
        config,
        services.DriveApp
      )
    ) {
      return 'skipped'
    }

    var oldEnoughForCleanup = isFileOldEnoughForCleanup_(
      file,
      config.cleanupMinAgeMinutes
    )
    var dryRunCleanup = Boolean(config.cleanupDryRun)
    var maxTrash =
      Number(config.maxCleanupTrashPerRun) > 0
        ? config.maxCleanupTrashPerRun
        : 10
    var canTrashMore = (ctx.trashedCount || 0) < maxTrash

    if (mime === SHORTCUT_MIME_) {
      if (!oldEnoughForCleanup || !canTrashMore) {
        return 'skipped'
      }
      var shortcutOutcome = trashIfBrokenShortcut_(file, services, {
        dryRun: dryRunCleanup,
      })
      if (shortcutOutcome === 'trashed') {
        ctx.trashedCount = (ctx.trashedCount || 0) + 1
      }
      return shortcutOutcome
    }

    if (!isEligibleDocumentMime_(mime, services.MimeType)) {
      return 'skipped'
    }

    if (isKnownZeroByteBinary_(file, mime)) {
      if (
        oldEnoughForCleanup &&
        canTrashMore &&
        trashZeroByteCorruptBinary_(file, mime, { dryRun: dryRunCleanup })
      ) {
        ctx.trashedCount = (ctx.trashedCount || 0) + 1
        return 'trashed'
      }
      return 'skipped'
    }

    var needsAutoFile = isInboxFile || isRootFile || Boolean(directDomainParent)
    if ((isRootFile || Boolean(directDomainParent)) && !oldEnoughForCleanup) {
      return 'skipped'
    }
    var immediateParent = getImmediateParentFolder_(file)
    var immediateParentId =
      immediateParent && typeof immediateParent.getId === 'function'
        ? immediateParent.getId()
        : ''
    if (oldEnoughForCleanup && canTrashMore && immediateParentId) {
      var sameFolderDupOpts = {
        dryRun: dryRunCleanup,
        expectedParentId: immediateParentId,
        config: config,
      }
      if (
        trashIfExactMd5DuplicateInFolder_(
          file,
          immediateParentId,
          services,
          sameFolderDupOpts
        )
      ) {
        ctx.trashedCount = (ctx.trashedCount || 0) + 1
        return 'trashed'
      }
      if (sameFolderDupOpts.wouldTrash) {
        return 'skipped'
      }
    }

    if (
      !needsAutoFile &&
      !isAlreadyCanonicalDriveFilename_(fileName, mime) &&
      !oldEnoughForCleanup
    ) {
      return 'skipped'
    }

    var folderPathParts = getFolderPathForFile(file)
    var folderPath = folderPathParts.join('/')

    console.log(
      '[processDriveFilesWithAiIngester] Tagging document (' +
        (ctx.processedCount + 1) +
        '/' +
        maxFilesPerRun +
        '): "' +
        fileName +
        '" (' +
        mime +
        ') [' +
        (folderPath || 'root') +
        ']'
    )

    var extractedContent = extractFileContentText(file, services, {
      withStatus: true,
      ingestTabularContent: Boolean(config.ingestTabularContent),
    })
    if (extractedContent && extractedContent.extractionFailed) {
      console.warn(
        '[processDriveFilesWithAiIngester] Skipping file due to unreadable text content (retaining for retry): ' +
          fileName
      )
      // A transient extraction failure was not previewed: keep a switch open.
      ctx.previewFileFailed = true
      return 'skipped'
    }
    var fileText =
      extractedContent && typeof extractedContent.text === 'string'
        ? extractedContent.text
        : ''
    var aiServices = Object.assign({}, services, {
      file: file,
      folderPath: folderPath,
    })
    var metadata = analyzeDocumentWithAi(fileName, fileText, config, aiServices)

    if (!metadata) {
      return 'skipped'
    }
    metadata = normalizeIngestionMetadata_(metadata, file, mime, services)
    metadata = reconcileMetadataWithDirectDomain_(
      metadata,
      directDomainParent,
      config
    )
    var originalNameBeforeMove = fileName
    var targetDomain = resolveTargetDomainForFiling_(
      metadata,
      config,
      directDomainParent,
      originalNameBeforeMove
    )
    if (!targetDomain) {
      // Fail closed: an off-list domain is never moved, renamed, tagged or
      // logged to GitHub; the file stays in 00_Inbox for a later re-classify.
      return 'skipped'
    }

    var refreshedCanTrashMore = (ctx.trashedCount || 0) < maxTrash
    if (needsAutoFile && oldEnoughForCleanup && refreshedCanTrashMore) {
      var destFolderId = findAutoFileDestinationId_(
        metadata,
        directDomainParent,
        config,
        services.DriveApp
      )
      var destDupOpts = {
        dryRun: dryRunCleanup,
        expectedParentId: immediateParentId,
        config: config,
      }
      if (
        destFolderId &&
        destFolderId !== immediateParentId &&
        trashIfExactMd5DuplicateInFolder_(
          file,
          destFolderId,
          services,
          destDupOpts
        )
      ) {
        ctx.trashedCount = (ctx.trashedCount || 0) + 1
        return 'trashed'
      }
      if (destDupOpts.wouldTrash) {
        return 'skipped'
      }
    }

    if (dryRunCleanup) {
      if (
        needsAutoFile ||
        !isAlreadyCanonicalDriveFilename_(originalNameBeforeMove, mime)
      ) {
        runDryRunFilingPreview_(
          file,
          metadata,
          originalNameBeforeMove,
          config,
          services
        )
      } else {
        console.log(
          '[DRY_RUN] [processDriveFilesWithAiIngester] Would tag "' +
            originalNameBeforeMove +
            '" in place'
        )
      }
      return 'skipped'
    }

    var predictedSubfolder = needsAutoFile
      ? resolveIngesterSubfolderName(targetDomain, metadata.subLabel, config)
      : ''
    var willRenameInPlace =
      !dryRunCleanup &&
      !needsAutoFile &&
      !isAlreadyCanonicalDriveFilename_(originalNameBeforeMove, mime) &&
      typeof file.setName === 'function'
    var predictedTitle =
      needsAutoFile || willRenameInPlace
        ? computeTargetDriveFilename_(
            file,
            originalNameBeforeMove,
            metadata,
            services
          )
        : metadata.title || originalNameBeforeMove

    // 5. Sync Executive Summary & Drive Link to GitHub self-private FIRST.
    // If GitHub sync fails, leave file untouched in 00_Inbox for subsequent retries.
    var githubSuccess = true
    if (config.githubToken) {
      var docDateStr =
        metadata.docDate &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(metadata.docDate).trim())
          ? String(metadata.docDate).trim()
          : Utilities.formatDate(
              file.getLastUpdated(),
              'America/Chicago',
              'yyyy-MM-dd'
            )
      var notePath = getNotePathForDomain(
        targetDomain,
        predictedSubfolder || metadata.subLabel,
        docDateStr,
        config.noteLogSharding || 'quarterly',
        config.domainProfile
      )
      if (notePath) {
        var entryMd = formatDriveIngestionEntry(
          docDateStr,
          predictedTitle,
          file.getUrl(),
          metadata.summary,
          metadata.tags,
          metadata.people,
          config.userAccountEmail,
          currentFileId ||
            (typeof file.getId === 'function' ? file.getId() : '')
        )
        githubSuccess = appendMarkdownEntryToGitHubRepo(
          notePath,
          entryMd,
          'feat(drive-ingest): ' + originalNameBeforeMove
        )
      } else {
        console.warn(
          '[processDriveFilesWithAiIngester] No GitHub note path for canonicalDomain "' +
            targetDomain +
            '" (file: ' +
            originalNameBeforeMove +
            '); skipping indexing so it can be retried.'
        )
        githubSuccess = false
      }
    }

    if (!githubSuccess) {
      console.warn(
        '[processDriveFilesWithAiIngester] GitHub sync failed; skipping auto-filing and tagging for retry: ' +
          originalNameBeforeMove
      )
      Utilities.sleep(2000)
      return 'retry'
    }

    // 6. Auto-file if inside 00_Inbox & apply AI_INDEXED:v2 metadata tags (retry-safe)
    var completed = completeFileFilingAndTagging_(
      file,
      metadata,
      originalNameBeforeMove,
      config,
      services,
      props
    )
    if (!completed) {
      if (currentFileId) {
        runPendingMap[currentFileId] = true
      }
      Utilities.sleep(2000)
      return 'retry'
    }
    if (currentFileId) {
      delete runPendingMap[currentFileId]
    }

    console.log(
      '[processDriveFilesWithAiIngester] Successfully tagged & indexed file: ' +
        fileName
    )
    ctx.processedCount++
  } catch (fileErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Failed processing file "' +
        fileName +
        '": ' +
        fileErr.message
    )
  }

  Utilities.sleep(2000)
  return 'processed'
}

function runInboxBatch_(inboxFiles, ctx, maxProcessed, maxInspected, state) {
  while (
    inboxFiles &&
    inboxFiles.hasNext() &&
    ctx.processedCount < maxProcessed &&
    state.inspected < maxInspected
  ) {
    state.inspected++
    processSingleDriveCandidate_(inboxFiles.next(), ctx)
  }
}

function scanLooseRootAndDomainRootUploads_(
  query,
  config,
  services,
  ctx,
  maxInspected
) {
  const driveApp = services && services.DriveApp
  if (
    !driveApp ||
    typeof driveApp.getRootFolder !== 'function' ||
    typeof driveApp.searchFiles !== 'function'
  ) {
    return 0
  }
  let inspected = 0
  try {
    const root = resolveConfiguredRootFolder_(config, driveApp, {
      rethrow: true,
    })
    if (!root) return 0
    const parentIds = []
    if (typeof root.getId === 'function') {
      const rootId = root.getId()
      if (rootId) parentIds.push(rootId)
    }
    const domains = Array.isArray(config?.canonicalDomains)
      ? config.canonicalDomains
      : []
    for (const d of domains) {
      const domainDir = findChildFolder_(root, d)
      if (domainDir && typeof domainDir.getId === 'function') {
        const did = domainDir.getId()
        if (did) parentIds.push(did)
      }
    }
    if (parentIds.length === 0) return 0
    const parentFilter = parentIds
      .map((id) => "'" + id + "' in parents")
      .join(' or ')
    const looseIter = driveApp.searchFiles(
      query + ' and (' + parentFilter + ')'
    )
    while (
      looseIter &&
      looseIter.hasNext() &&
      ctx.processedCount < ctx.maxFilesPerRun &&
      inspected < maxInspected
    ) {
      inspected++
      processSingleDriveCandidate_(looseIter.next(), ctx)
    }
  } catch (looseErr) {
    console.warn(
      '[processDriveFilesWithAiIngester] Could not search loose root/domain uploads: ' +
        looseErr.message
    )
  }
  return inspected
}

function processDriveFilesWithAiIngester() {
  console.log(
    '[processDriveFilesWithAiIngester] Engine Version: ' +
      DRIVE_AI_INGESTER_VERSION
  )
  console.log(
    '[processDriveFilesWithAiIngester] Starting AI tagging & 00_Inbox auto-filing for owned documents in canonical tree...'
  )
  var config = getDriveIngesterConfig()
  if (rejectInvalidDomainProfile_(config, 'processDriveFilesWithAiIngester')) {
    return
  }

  if (!config.geminiApiKey) {
    console.error(
      '[processDriveFilesWithAiIngester] GEMINI_API_KEY ScriptProperty is missing.'
    )
    return
  }

  // Concurrency guard: serialize runs across triggers
  var lock = LockService.getScriptLock()
  if (!lock.tryLock(1000)) {
    console.log(
      '[processDriveFilesWithAiIngester] Another ingestion run is in progress; skipping this trigger.'
    )
    return
  }

  var processedCount = 0
  var inspectedCount = 0
  var MAX_FILES_PER_RUN = 10
  var MAX_INSPECTED_PER_RUN = 50
  var MAX_INBOX_PRIORITY_INSPECTED = 35

  // Injected services for extracted functions
  var services = {
    DocumentApp: typeof DocumentApp !== 'undefined' ? DocumentApp : null,
    MimeType: MimeType,
    UrlFetchApp: UrlFetchApp,
    Utilities: Utilities,
    DriveApp: typeof DriveApp !== 'undefined' ? DriveApp : null,
    Drive: typeof Drive !== 'undefined' ? Drive : null,
    ScriptApp: typeof ScriptApp !== 'undefined' ? ScriptApp : null,
  }

  try {
    var props = PropertiesService.getScriptProperties()
    // First run after a profile switch is dry-run-only (#734).
    var switchGuard = applyProfileSwitchDryRun_(props, config)
    config = switchGuard.config
    processedCount += processPendingTagging_(
      props,
      config,
      services,
      MAX_FILES_PER_RUN
    )
    var runPendingMap = {}
    try {
      runPendingMap = readPendingTaggingMap_(props)
    } catch (pendingLoadErr) {
      console.warn(
        '[processDriveFilesWithAiIngester] Could not read pending tagging state before scan: ' +
          pendingLoadErr.message
      )
    }
    console.log(
      '[processDriveFilesWithAiIngester] Searching non-trashed document files across Drive...'
    )
    var query = buildEligibleMimeQuery_()
    var seenFileIds = {}
    var ctx = {
      config: config,
      services: services,
      props: props,
      runPendingMap: runPendingMap,
      seenFileIds: seenFileIds,
      maxFilesPerRun: MAX_FILES_PER_RUN,
      processedCount: processedCount,
      trashedCount: 0,
    }
    var inboxInspectedCount = 0
    var looseInspectedCount = 0
    var treeInspectedCount = 0

    // Pass 1: Priority drain of configured inbox (00_Inbox), Drive root, and domain roots
    // so new manual uploads are never starved behind DRIVE_INGESTER_CONTINUATION_TOKEN,
    // reserving processing capacity for loose uploads ahead of tail inbox drainage.
    var MAX_INBOX_FIRST_PASS_PROCESSED = 8
    var inboxFiles = null
    var inboxState = { inspected: 0 }
    if (ctx.processedCount < MAX_INBOX_FIRST_PASS_PROCESSED) {
      try {
        var inboxFolder = resolveConfiguredInboxFolder_(
          config,
          services.DriveApp
        )
        if (inboxFolder && typeof inboxFolder.searchFiles === 'function') {
          inboxFiles = inboxFolder.searchFiles(query)
          runInboxBatch_(
            inboxFiles,
            ctx,
            MAX_INBOX_FIRST_PASS_PROCESSED,
            MAX_INBOX_PRIORITY_INSPECTED,
            inboxState
          )
        }
      } catch (inboxErr) {
        console.warn(
          '[processDriveFilesWithAiIngester] Could not search configured inbox folder: ' +
            inboxErr.message
        )
      }
    }
    inboxInspectedCount = inboxState.inspected
    if (
      ctx.processedCount < MAX_FILES_PER_RUN &&
      inboxInspectedCount < MAX_INSPECTED_PER_RUN
    ) {
      looseInspectedCount = scanLooseRootAndDomainRootUploads_(
        query,
        config,
        services,
        ctx,
        MAX_INSPECTED_PER_RUN - inboxInspectedCount
      )
    }
    var priorityInspectedCount = inboxInspectedCount + looseInspectedCount
    var maxInboxWithPriorityBudget = Math.min(
      MAX_INBOX_PRIORITY_INSPECTED,
      inboxState.inspected +
        Math.max(0, MAX_INSPECTED_PER_RUN - priorityInspectedCount)
    )
    if (
      inboxFiles &&
      ctx.processedCount < MAX_FILES_PER_RUN &&
      priorityInspectedCount < MAX_INSPECTED_PER_RUN &&
      inboxState.inspected < maxInboxWithPriorityBudget
    ) {
      try {
        runInboxBatch_(
          inboxFiles,
          ctx,
          MAX_FILES_PER_RUN,
          maxInboxWithPriorityBudget,
          inboxState
        )
      } catch (inboxTailErr) {
        console.warn(
          '[processDriveFilesWithAiIngester] Could not drain remaining inbox batch: ' +
            inboxTailErr.message
        )
      }
      inboxInspectedCount = inboxState.inspected
    }

    // Pass 2: Background sweep across canonical tree using continuation cursor.
    var didOpenTreeIterator = false
    var files = null
    if (ctx.processedCount < MAX_FILES_PER_RUN) {
      didOpenTreeIterator = true
      // A switch preview sweeps from the start with its own token, never the
      // live one, so a pre-switch live token cannot hide a prefix of files.
      var continuationToken = props.getProperty(
        switchGuard.profileSwitch.switched
          ? DRIVE_INGESTER_SWITCH_TREE_TOKEN_KEY_
          : 'DRIVE_INGESTER_CONTINUATION_TOKEN'
      )
      if (continuationToken) {
        try {
          files = DriveApp.continueFileIterator(continuationToken)
        } catch (tokenErr) {
          console.warn(
            '[processDriveFilesWithAiIngester] Could not resume file iteration with token, restarting search: ' +
              tokenErr.message
          )
          files = DriveApp.searchFiles(query)
        }
      } else {
        files = DriveApp.searchFiles(query)
      }

      while (
        files &&
        files.hasNext() &&
        ctx.processedCount < MAX_FILES_PER_RUN &&
        treeInspectedCount < MAX_INSPECTED_PER_RUN
      ) {
        treeInspectedCount++
        processSingleDriveCandidate_(files.next(), ctx)
      }
    }

    processedCount = ctx.processedCount
    inspectedCount =
      inboxInspectedCount + looseInspectedCount + treeInspectedCount

    var switchTreeIncomplete = false
    if (switchGuard.profileSwitch.switched) {
      // Persist the switch sweep position in its own key; the profile is
      // recorded only once a full pass from the start has finished.
      if (!didOpenTreeIterator) {
        switchTreeIncomplete = true
      } else if (files && files.hasNext()) {
        switchTreeIncomplete = true
        try {
          props.setProperty(
            DRIVE_INGESTER_SWITCH_TREE_TOKEN_KEY_,
            files.getContinuationToken()
          )
        } catch (switchTokenErr) {
          console.warn(
            '[processDriveFilesWithAiIngester] Failed to save switch sweep token: ' +
              switchTokenErr.message
          )
        }
      } else {
        try {
          props.deleteProperty(DRIVE_INGESTER_SWITCH_TREE_TOKEN_KEY_)
        } catch (e) {
          switchTreeIncomplete = true
        }
      }
    } else if (didOpenTreeIterator && !config.cleanupDryRun) {
      if (files && files.hasNext()) {
        try {
          props.setProperty(
            'DRIVE_INGESTER_CONTINUATION_TOKEN',
            files.getContinuationToken()
          )
        } catch (tokenSaveErr) {
          console.warn(
            '[processDriveFilesWithAiIngester] Failed to save continuation token: ' +
              tokenSaveErr.message
          )
        }
      } else {
        try {
          props.deleteProperty('DRIVE_INGESTER_CONTINUATION_TOKEN')
        } catch (e) {}
      }
    }
    // Recorded only once the run completes, so an aborted switch run leaves
    // the next run dry-run-only too. Only record if no pending files remain
    // unreviewed after a budget-limited dry-run (#734).
    var remainingPendingCount = 0
    if (switchGuard.profileSwitch.switched) {
      try {
        // A surviving preview cursor means the budget-limited preview has not
        // yet covered the whole pending queue. Entries already previewed stay
        // pending (read-only preview), so counting them would deadlock (#734).
        remainingPendingCount = props.getProperty(
          DRIVE_INGESTER_PENDING_PREVIEW_CURSOR_KEY_
        )
          ? 1
          : 0
        if (
          pendingPreviewIncomplete_ ||
          switchTreeIncomplete ||
          ctx.previewFileFailed
        ) {
          remainingPendingCount = 1
        }
      } catch (e) {
        console.warn(
          '[processDriveFilesWithAiIngester] Could not read pending preview cursor for profile recording: ' +
            e.message
        )
        remainingPendingCount = 1
      }
    }
    recordAppliedProfile_(
      props,
      switchGuard.profileSwitch,
      remainingPendingCount
    )
  } catch (err) {
    console.error(
      '[processDriveFilesWithAiIngester] Exception during Drive file iteration: ' +
        err.message
    )
  } finally {
    lock.releaseLock()
  }

  console.log(
    '[processDriveFilesWithAiIngester] Execution run complete. Inspected ' +
      inspectedCount +
      ' file(s), Tagged ' +
      processedCount +
      ' document(s).'
  )
}

/**
 * Creates an automatic Cloud Trigger that runs Drive Ingestion every 15 minutes.
 */
function setupFifteenMinuteDriveTrigger() {
  stopAllDriveTriggers()
  ScriptApp.newTrigger('processDriveFilesWithAiIngester')
    .timeBased()
    .everyMinutes(15)
    .create()
  console.log(
    '[setupFifteenMinuteDriveTrigger] Established 15-minute recurring cloud trigger for Drive Ingester.'
  )
}

/**
 * Clears only this ingester's own time-driven triggers, leaving unrelated
 * project automation intact.
 */
function stopAllDriveTriggers() {
  var triggers = ScriptApp.getProjectTriggers()
  var removed = 0
  for (var i = 0; i < triggers.length; i++) {
    if (
      triggers[i].getHandlerFunction() === 'processDriveFilesWithAiIngester'
    ) {
      ScriptApp.deleteTrigger(triggers[i])
      removed++
    }
  }
  console.log(
    '[stopAllDriveTriggers] Removed ' +
      removed +
      ' processDriveFilesWithAiIngester trigger(s).'
  )
}

function trimEdgePunctuation(str) {
  const s = String(str)
  let start = 0
  let end = s.length
  const isEdge = (ch) =>
    ch === ' ' ||
    ch === '.' ||
    ch === '-' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r'
  while (start < end && isEdge(s[start])) start++
  while (end > start && isEdge(s[end - 1])) end--
  return s.slice(start, end)
}

function stripLoneSurrogates(str) {
  const s = String(str)
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1]
        i++
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += s[i]
    }
  }
  return out
}

function utf8ByteLength(str) {
  const clean = stripLoneSurrogates(str)
  let bytes = 0
  for (const ch of clean) {
    const cp = ch.codePointAt(0)
    if (cp <= 0x7f) bytes += 1
    else if (cp <= 0x7ff) bytes += 2
    else if (cp <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}

/**
 * Strips OneDrive/Windows/HBS3-reserved characters and collapses whitespace into
 * clean, portable filename segments.
 *
 * @param {*} rawText - Unsanitized filename stem or segment
 * @param {number} [maxLen=90] - Max character length (<= 0 disables truncation)
 * @returns {string} Sanitized OneDrive-safe segment
 */
function sanitizeDriveSegment(rawText, maxLen) {
  if (!rawText && rawText !== 0) return ''
  const noCtrl = stripLoneSurrogates(rawText)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|$…]/g, ' ')
    .replace(/\s+/g, ' ')
  let cleaned = trimEdgePunctuation(noCtrl)
  const limit = maxLen === undefined ? 90 : maxLen
  const cps = Array.from(cleaned)
  if (limit > 0 && cps.length > limit) {
    const sliced = cps.slice(0, limit).join('').trim()
    const lastSpace = sliced.lastIndexOf(' ')
    const prefixCodePoints =
      lastSpace > 0 ? Array.from(sliced.slice(0, lastSpace)).length : 0
    cleaned = trimEdgePunctuation(
      prefixCodePoints > limit * 0.5 ? sliced.slice(0, lastSpace) : sliced
    )
  }
  return cleaned
}

function truncateUtf8ByBytes(str, maxBytes) {
  const clean = stripLoneSurrogates(str)
  let out = ''
  let total = 0
  for (const ch of clean) {
    const cp = ch.codePointAt(0)
    const chBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (total + chBytes > maxBytes) break
    out += ch
    total += chBytes
  }
  return out
}

/**
 * Persists custom key/value properties via Drive API v3 (`Drive.Files.update`),
 * enforcing Drive's 120-byte UTF-8 per-pair limit and swallowing errors safely.
 *
 * @param {string} fileId - Drive file ID
 * @param {Object} props - Key/value map
 * @param {Object} [services] - Optional `{ Drive }` service injection
 * @returns {boolean} True when `Drive.Files.update` succeeded
 */
function setDriveApiPropertiesSafe(fileId, props, services) {
  const driveApi =
    (services && services.Drive) ||
    (typeof Drive !== 'undefined' ? Drive : null)
  if (
    !fileId ||
    !props ||
    !driveApi ||
    !driveApi.Files ||
    typeof driveApi.Files.update !== 'function'
  ) {
    return false
  }
  try {
    const cleanProps = {}
    const keys = Object.keys(props).slice(0, 30)
    for (let i = 0; i < keys.length; i++) {
      const k = truncateUtf8ByBytes(String(keys[i]).trim(), 40)
      if (!k) continue
      if (props[keys[i]] === null) {
        cleanProps[k] = null
        continue
      }
      const kBytes = utf8ByteLength(k)
      const maxValBytes = Math.max(0, 120 - kBytes)
      const v = truncateUtf8ByBytes(
        String(props[keys[i]] || '').trim(),
        maxValBytes
      )
      if (v) cleanProps[k] = v
    }
    if (Object.keys(cleanProps).length === 0) return false
    driveApi.Files.update({ properties: cleanProps }, fileId, null, {
      supportsAllDrives: true,
    })
    return true
  } catch (err) {
    console.warn(
      '[setDriveApiPropertiesSafe] Could not set Drive properties on ' +
        fileId +
        ': ' +
        err.message
    )
    return false
  }
}

/**
 * Resolves exact or `prefix/*` matches in a user-provided custom sub-label map.
 *
 * @param {Object|null} customMap - Map from sub-label / pattern to subfolder
 * @param {string} normalizedSubLabel - Lowercased, trimmed sub-label
 * @returns {string|null} Matched subfolder name or null
 */
function matchCustomSublabelFolderMap(customMap, normalizedSubLabel) {
  if (!customMap || typeof customMap !== 'object') return null
  const keys = Object.keys(customMap)
  const exactKey = keys.find(
    (k) => String(k).trim().toLowerCase() === normalizedSubLabel
  )
  if (exactKey && customMap[exactKey]) {
    return String(customMap[exactKey]).trim()
  }
  const prefixKey = keys.find((k) => {
    const lk = String(k).trim().toLowerCase()
    return lk.endsWith('/*') && normalizedSubLabel.startsWith(lk.slice(0, -1))
  })
  if (prefixKey && customMap[prefixKey]) {
    return String(customMap[prefixKey]).trim()
  }
  return null
}

/**
 * Picks an unused `(v2)` .. `(vN)` collision filename inside `folder`.
 *
 * @param {Object} folder - Target Drive folder
 * @param {string} desiredName - Proposed filename
 * @param {number} [maxVersions=999] - Max collision version to probe
 * @returns {string|null} Non-colliding filename, or null when exhausted
 */
function nextVersionedDriveFilename(folder, desiredName, maxVersions) {
  if (!folder || typeof folder.getFilesByName !== 'function') {
    return desiredName
  }
  const existing = folder.getFilesByName(desiredName)
  if (
    !existing ||
    typeof existing.hasNext !== 'function' ||
    !existing.hasNext()
  ) {
    return desiredName
  }
  const dotIdx = desiredName.lastIndexOf('.')
  const stem = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName
  const ext = dotIdx > 0 ? desiredName.slice(dotIdx) : ''
  const limit = maxVersions > 1 ? maxVersions : 999
  for (let version = 2; version <= limit; version++) {
    const candidate = stem + ' (v' + version + ')' + ext
    const iter = folder.getFilesByName(candidate)
    if (!iter || typeof iter.hasNext !== 'function' || !iter.hasNext()) {
      return candidate
    }
  }
  return null
}

// Apps Script evaluates every .gs file in one shared global scope, so the
// domain-profile registry (domain-profiles.gs) is read from there lazily (GAS
// does not guarantee .gs evaluation order). Node/Jest has no shared scope, so
// load it explicitly.
var DOMAIN_PROFILE_REGISTRY_NODE_ =
  typeof module !== 'undefined' && typeof require === 'function'
    ? require('./domain-profiles.gs')
    : null

function getDomainProfileRegistry_() {
  return DOMAIN_PROFILE_REGISTRY_NODE_ || DomainProfileRegistry
}

/**
 * Fail-closed guard for entry points: an unknown `DOMAIN_PROFILE` (resolved in
 * config.gs) must file nothing (epic #727).
 * @param {object} config - Ingester config from getDriveIngesterConfig()
 * @param {string} caller - Entry-point name for the log line
 * @returns {boolean} True when the run must stop
 */
function rejectInvalidDomainProfile_(config, caller) {
  if (!config || config.domainProfileInvalid) {
    const profileName = (config && config.domainProfile) || '[unknown]'
    console.error(
      '[invalid-profile] [' +
        caller +
        '] Unknown DOMAIN_PROFILE "' +
        profileName +
        '"; filing nothing.'
    )
    return true
  }
  return false
}

/** Profile for `config.domainProfile`, else the registry default. */
function resolveConfigDomainProfile_(config) {
  return (
    (config &&
      getDomainProfileRegistry_().getDomainProfile(config.domainProfile)) ||
    getActiveDomainProfile_()
  )
}

/**
 * The registry default taxonomy profile (`household`). Callers that hold a
 * config pass its resolved `domainProfile` explicitly where supported (e.g.
 * `getNotePathForDomain`).
 * @returns {object} Frozen domain profile from domain-profiles.gs
 */
function getActiveDomainProfile_() {
  const registry = getDomainProfileRegistry_()
  return registry.getDomainProfile(registry.DEFAULT_DOMAIN_PROFILE)
}

const DEFAULT_EXCLUDED_FOLDERS = [
  'Device_Backups',
  'Device-Backups',
  'System_Archives',
  'Hardware_Licenses',
  'Historical_Archives',
]

const OOXML_DOCX_MIME_ =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const OOXML_XLSX_MIME_ =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const OOXML_PPTX_MIME_ =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const SHORTCUT_MIME_ = 'application/vnd.google-apps.shortcut'

function isOoxmlMime_(mime) {
  return (
    mime === OOXML_DOCX_MIME_ ||
    mime === OOXML_XLSX_MIME_ ||
    mime === OOXML_PPTX_MIME_
  )
}

function isEligibleDocumentMime_(mime, mimeTypeEnum) {
  const m = String(mime || '')
  const gdoc =
    (mimeTypeEnum && mimeTypeEnum.GOOGLE_DOCS) ||
    'application/vnd.google-apps.document'
  const plain = (mimeTypeEnum && mimeTypeEnum.PLAIN_TEXT) || 'text/plain'
  return (
    m === gdoc ||
    m === plain ||
    m === 'text/markdown' ||
    m === 'text/csv' ||
    m === 'application/pdf' ||
    m === 'image/jpeg' ||
    m === 'image/png' ||
    isOoxmlMime_(m)
  )
}

function isBinaryCorruptCheckMime_(mime) {
  const m = String(mime || '').toLowerCase()
  return m === 'application/pdf' || m.startsWith('image/') || isOoxmlMime_(m)
}

function buildEligibleMimeQuery_() {
  return (
    "trashed = false and 'me' in owners and (" +
    "mimeType = 'application/vnd.google-apps.document' or " +
    "mimeType = 'application/pdf' or " +
    "mimeType = 'text/plain' or " +
    "mimeType = 'text/markdown' or " +
    "mimeType = 'text/csv' or " +
    "mimeType = 'image/jpeg' or " +
    "mimeType = 'image/png' or " +
    "mimeType = '" +
    OOXML_DOCX_MIME_ +
    "' or " +
    "mimeType = '" +
    OOXML_XLSX_MIME_ +
    "' or " +
    "mimeType = '" +
    OOXML_PPTX_MIME_ +
    "' or " +
    "mimeType = '" +
    SHORTCUT_MIME_ +
    "')"
  )
}

function stripXmlTagsRaw_(xmlText, tagSep) {
  const s = String(xmlText || '')
  let out = ''
  let inTag = false
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i)
    if (ch === '<') {
      inTag = true
      out += tagSep
    } else if (ch === '>') {
      inTag = false
    } else if (!inTag) {
      out += ch
    }
  }
  return out
}

function stripXmlTagsLinear_(xmlText) {
  return stripXmlTagsRaw_(xmlText, ' ').replace(/\s+/g, ' ').trim()
}

function decodeXmlCharacterReferences_(text) {
  const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
  return String(text || '').replace(
    /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g,
    (match, ref) => {
      if (ref.charAt(0) !== '#') return named[ref]
      const isHex = ref.charAt(1).toLowerCase() === 'x'
      const code = Number.parseInt(ref.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
  )
}

function isXmlQNameMatch_(qName, tagName) {
  if (qName === tagName) return true
  const colonIdx = qName.indexOf(':')
  return (
    colonIdx > 0 &&
    qName.slice(colonIdx + 1) === tagName &&
    qName.indexOf(':', colonIdx + 1) === -1
  )
}

function matchOpenXmlTagAt_(xml, ltIdx, tagName) {
  const firstCh = xml.charAt(ltIdx + 1)
  if (!firstCh || firstCh === '/' || firstCh === '?' || firstCh === '!') {
    return null
  }
  let end = ltIdx + 1
  while (end < xml.length) {
    const ch = xml.charAt(end)
    if (
      ch === '>' ||
      ch === ' ' ||
      ch === '/' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r'
    ) {
      break
    }
    if (ch === '<') return null
    end++
  }
  const qName = xml.slice(ltIdx + 1, end)
  return isXmlQNameMatch_(qName, tagName) ? { qName: qName, end: end } : null
}

function findXmlClosingTag_(xml, qName, fromPos) {
  const closePrefix = '</' + qName
  let searchPos = fromPos
  while (searchPos < xml.length) {
    const idx = xml.indexOf(closePrefix, searchPos)
    if (idx === -1) return null
    let p = idx + closePrefix.length
    while (p < xml.length && ' \t\r\n'.includes(xml.charAt(p))) {
      p++
    }
    if (p < xml.length && xml.charAt(p) === '>') {
      return { start: idx, nextPos: p + 1 }
    }
    searchPos = idx + closePrefix.length
  }
  return null
}

function findXmlTagBlock_(xml, tagName, startPos) {
  let pos = startPos
  while (pos < xml.length) {
    const start = xml.indexOf('<', pos)
    if (start === -1) return null
    const matched = matchOpenXmlTagAt_(xml, start, tagName)
    if (!matched) {
      pos = start + 1
      continue
    }
    const openEnd = xml.indexOf('>', matched.end)
    if (openEnd === -1) return null
    if (xml.charAt(openEnd - 1) === '/') {
      return {
        start: start,
        attrs: xml.slice(start, openEnd + 1),
        inner: '',
        nextPos: openEnd + 1,
      }
    }
    const closeMatch = findXmlClosingTag_(xml, matched.qName, openEnd + 1)
    if (!closeMatch) return null
    return {
      start: start,
      attrs: xml.slice(start, openEnd + 1),
      inner: xml.slice(openEnd + 1, closeMatch.start),
      nextPos: closeMatch.nextPos,
    }
  }
  return null
}

function stripXmlElementLinear_(xmlText, tagName) {
  const s = String(xmlText || '')
  let out = ''
  let pos = 0
  while (pos < s.length) {
    const blk = findXmlTagBlock_(s, tagName, pos)
    if (!blk) {
      out += s.slice(pos)
      break
    }
    out += s.slice(pos, blk.start)
    pos = blk.nextPos
  }
  return out
}

function extractXmlRunTextLinear_(xmlText) {
  const withoutPhonetic = stripXmlElementLinear_(String(xmlText || ''), 'rPh')
  const runParts = []
  let pos = 0
  while (pos < withoutPhonetic.length) {
    const tBlk = findXmlTagBlock_(withoutPhonetic, 't', pos)
    if (!tBlk) break
    runParts.push(stripXmlTagsRaw_(tBlk.inner, ''))
    pos = tBlk.nextPos
  }
  if (runParts.length > 0) {
    return runParts.join('').replace(/\s+/g, ' ').trim()
  }
  return stripXmlTagsLinear_(withoutPhonetic)
}

function parseXlsxSharedStrings_(xmlText) {
  const s = String(xmlText || '')
  const shared = []
  let pos = 0
  while (pos < s.length) {
    const blk = findXmlTagBlock_(s, 'si', pos)
    if (!blk) break
    shared.push(extractXmlRunTextLinear_(blk.inner))
    pos = blk.nextPos
  }
  return shared
}

function resolveSingleXlsxCellText_(cellBlock, sharedStrings) {
  const noFormula = stripXmlElementLinear_(cellBlock.inner, 'f')
  const hasSharedRef = /\bt\s*=\s*(?:"s"|'s')/.test(cellBlock.attrs)
  if (hasSharedRef) {
    const vBlock = findXmlTagBlock_(noFormula, 'v', 0)
    const rawIdx = vBlock ? stripXmlTagsLinear_(vBlock.inner) : ''
    const idx = Number.parseInt(rawIdx, 10)
    return !Number.isNaN(idx) && idx >= 0 && idx < sharedStrings.length
      ? sharedStrings[idx]
      : ''
  }
  return extractXmlRunTextLinear_(noFormula)
}

function extractXlsxCellValues_(sheetXml, sharedStrings) {
  const s = String(sheetXml || '')
  const values = []
  let pos = 0
  while (pos < s.length) {
    const blk = findXmlTagBlock_(s, 'c', pos)
    if (!blk) break
    const text = resolveSingleXlsxCellText_(blk, sharedStrings)
    if (text) values.push(text)
    pos = blk.nextPos
  }
  return values.join(' ').trim()
}

function isRelevantOoxmlEntry_(entryName) {
  const lower = String(entryName || '').toLowerCase()
  return (
    lower === 'word/document.xml' ||
    lower === 'xl/sharedstrings.xml' ||
    (lower.startsWith('xl/worksheets/sheet') && lower.endsWith('.xml')) ||
    (lower.startsWith('ppt/slides/slide') && lower.endsWith('.xml'))
  )
}

function extractOoxmlEntryOrQueueSheet_(entry, docParts, sheetXmls) {
  const name =
    entry && typeof entry.getName === 'function' ? entry.getName() : ''
  if (
    !isRelevantOoxmlEntry_(name) ||
    typeof entry.getDataAsString !== 'function'
  ) {
    return null
  }
  const lower = String(name).toLowerCase()
  const rawXml = entry.getDataAsString()
  if (lower === 'xl/sharedstrings.xml') {
    return parseXlsxSharedStrings_(rawXml)
  }
  if (lower.startsWith('xl/worksheets/sheet')) {
    sheetXmls.push(rawXml)
  } else {
    const stripped = stripXmlTagsLinear_(rawXml)
    if (stripped) docParts.push(stripped)
  }
  return null
}

function collectOoxmlEntryTexts_(blobs) {
  const docParts = []
  let sharedStrings = []
  const sheetXmls = []
  for (const entry of blobs) {
    const maybeShared = extractOoxmlEntryOrQueueSheet_(
      entry,
      docParts,
      sheetXmls
    )
    if (maybeShared) sharedStrings = maybeShared
  }
  for (const sheetXml of sheetXmls) {
    const cellsText = extractXlsxCellValues_(sheetXml, sharedStrings)
    if (cellsText) docParts.push(cellsText)
  }
  if (sheetXmls.length === 0 && sharedStrings.length > 0) {
    docParts.push(sharedStrings.filter(Boolean).join(' '))
  }
  return docParts.join(' ').trim()
}

function extractOoxmlText_(file, services, fallbackName) {
  const utils = services && services.Utilities
  if (
    !utils ||
    typeof utils.unzip !== 'function' ||
    typeof file.getBlob !== 'function'
  ) {
    return fallbackName
  }
  const blobs = utils.unzip(file.getBlob())
  if (!Array.isArray(blobs)) return fallbackName
  const joined = collectOoxmlEntryTexts_(blobs)
  return joined ? joined.substring(0, 3000) : fallbackName
}

function setDriveApiPropertiesSafe_(fileId, props, services) {
  return setDriveApiPropertiesSafe(fileId, props, services)
}

/**
 * Resolves up to 16 ancestor folder names from root down to the immediate parent.
 *
 * @param {object} file - Drive file object
 * @returns {string[]} Folder path segments from root to immediate parent
 */
function getFolderPathForFile(file) {
  const parts = []
  let cursor = file
  for (let depth = 0; depth < 16; depth++) {
    if (!cursor || typeof cursor.getParents !== 'function') break
    const parents = cursor.getParents()
    if (!parents || !parents.hasNext || !parents.hasNext()) break
    const parent = parents.next()
    const name =
      parent && typeof parent.getName === 'function' ? parent.getName() : ''
    if (!name || name === 'My Drive') break
    parts.unshift(name)
    cursor = parent
  }
  return parts
}

function toNormalizedFolderSet_(items) {
  const out = new Set()
  if (!Array.isArray(items)) return out
  for (const item of items) {
    const norm = String(item || '')
      .trim()
      .toLowerCase()
    if (norm) out.add(norm)
  }
  return out
}

function isExcludedFolderNode_(folder, excludedSet, rootId, protectedSet) {
  const folderId =
    typeof folder.getId === 'function' ? String(folder.getId() || '') : ''
  const name = typeof folder.getName === 'function' ? folder.getName() : ''
  const normalizedName = String(name || '')
    .trim()
    .toLowerCase()
  if (!normalizedName || !excludedSet.has(normalizedName)) return false
  return !rootId || folderId !== rootId || protectedSet.has(normalizedName)
}

function hasExcludedAncestor_(file, excludedSet, rootId, protectedSet) {
  if (!file || typeof file.getParents !== 'function') return false
  const queue = []
  const visitedIds = new Set()
  const visitedObjs = new Set()

  const enqueueParents = (node) => {
    if (!node || typeof node.getParents !== 'function') return
    const parents = node.getParents()
    if (!parents || typeof parents.hasNext !== 'function') return
    while (parents.hasNext()) {
      const parent = parents.next()
      if (!parent) continue
      const pid =
        typeof parent.getId === 'function' ? String(parent.getId() || '') : ''
      if (pid) {
        if (visitedIds.has(pid)) continue
        visitedIds.add(pid)
      } else {
        if (visitedObjs.has(parent)) continue
        visitedObjs.add(parent)
      }
      queue.push(parent)
    }
  }

  enqueueParents(file)
  while (queue.length > 0) {
    const folder = queue.shift()
    if (isExcludedFolderNode_(folder, excludedSet, rootId, protectedSet)) {
      return true
    }
    enqueueParents(folder)
  }
  return false
}

/**
 * Returns true if the file resides inside an excluded technical/backup/archive folder.
 *
 * @param {object} file - Drive file object
 * @param {object} [config] - Ingester configuration with excludedFolders
 * @returns {boolean} True when file should be skipped
 */
function isExcludedDriveFile(file, config) {
  const excludedList =
    Array.isArray(config?.excludedFolders) && config.excludedFolders.length > 0
      ? config.excludedFolders
      : DEFAULT_EXCLUDED_FOLDERS
  const excludedSet = toNormalizedFolderSet_(excludedList)
  const protectedSet = toNormalizedFolderSet_(config?.protectedExcludedFolders)
  for (const p of protectedSet) {
    excludedSet.add(p)
  }
  return hasExcludedAncestor_(
    file,
    excludedSet,
    config?.driveRootFolderId || '',
    protectedSet
  )
}

var TABULAR_REDACTION_RULES_ = [
  {
    pattern:
      /\b(?:AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|gho_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|sk-[0-9A-Za-z_-]{20,})\b/g,
    replacement: '[REDACTED_SECRET]',
  },
  {
    pattern:
      /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
  {
    pattern: /\b\d{3}[ -]\d{2}[ -]\d{4}\b/g,
    replacement: '[REDACTED_SSN]',
  },
  {
    pattern: /\b\d{2}-\d{7}\b/g,
    replacement: '[REDACTED_EIN]',
  },
  {
    pattern: /\b\d{3}[ -]\d{3}[ -]\d{4}\b/g,
    replacement: '[REDACTED_PHONE]',
  },
  {
    pattern: /\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,7}\b/g,
    replacement: '[REDACTED_CARD]',
  },
  {
    pattern: /\b\d{4}[ -]\d{6}[ -]\d{5}\b/g,
    replacement: '[REDACTED_CARD]',
  },
  {
    pattern: /\b\d{9,19}\b/g,
    replacement: '[REDACTED_NUMBER]',
  },
]

function redactSensitiveTabularText_(text) {
  let sanitized = String(text || '')
  if (!sanitized) return ''
  for (const rule of TABULAR_REDACTION_RULES_) {
    sanitized = sanitized.replace(rule.pattern, rule.replacement)
  }
  return sanitized
}

function isFileOldEnoughForCleanup_(file, minAgeMinutes, nowMs) {
  const rawMinutes =
    minAgeMinutes === undefined || minAgeMinutes === null
      ? 2
      : Number(minAgeMinutes)
  const effectiveMinutes = Number.isNaN(rawMinutes) ? 2 : rawMinutes
  if (!file || typeof file.getLastUpdated !== 'function') return false
  let updated = null
  try {
    updated = file.getLastUpdated()
  } catch (e) {
    console.warn(
      '[isFileOldEnoughForCleanup_] Could not read lastUpdated timestamp: ' +
        e.message
    )
    return false
  }
  if (!(updated instanceof Date) || Number.isNaN(updated.getTime())) {
    return false
  }
  if (effectiveMinutes <= 0) return true
  const refNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
  return refNowMs - updated.getTime() >= effectiveMinutes * 60000
}

function extractTabularContentText_(
  file,
  mime,
  services,
  fallbackName,
  ingestTabular
) {
  if (!ingestTabular) return fallbackName
  const raw =
    mime === OOXML_XLSX_MIME_
      ? decodeXmlCharacterReferences_(
          extractOoxmlText_(file, services, fallbackName)
        )
      : file.getBlob().getDataAsString()
  return redactSensitiveTabularText_(raw).substring(0, 1500)
}

/**
 * Extracts plain text content from a Drive file up to 3000 characters.
 * @param {object} file - Drive file object (injected, can be mocked in tests)
 * @param {object} services - Object with DocumentApp and MimeType references
 * @param {object} [options] - Optional `{ withStatus: true, ingestTabularContent: boolean }`
 * @returns {string|{text: string, extractionFailed: boolean}} Extracted text or status object
 */
function extractFileContentText(file, services, options) {
  const { DocumentApp, MimeType } = services || {}
  const withStatus = Boolean(options && options.withStatus)
  const ingestTabular = Boolean(options?.ingestTabularContent)
  const fallbackName =
    file && typeof file.getName === 'function' ? file.getName() : ''
  let text = fallbackName
  let extractionFailed = false
  try {
    const mime = file.getMimeType()
    if (mime === MimeType?.GOOGLE_DOCS) {
      text = DocumentApp.openById(file.getId())
        .getBody()
        .getText()
        .substring(0, 3000)
    } else if (mime === MimeType?.PLAIN_TEXT || mime === 'text/markdown') {
      text = file.getBlob().getDataAsString().substring(0, 3000)
    } else if (mime === 'text/csv' || mime === OOXML_XLSX_MIME_) {
      text = extractTabularContentText_(
        file,
        mime,
        services,
        fallbackName,
        ingestTabular
      )
    } else if (isOoxmlMime_(mime)) {
      text = extractOoxmlText_(file, services, fallbackName)
    }
  } catch (e) {
    extractionFailed = true
    console.warn(
      '[extractFileContentText] Could not extract text from file ' +
        fallbackName +
        ': ' +
        e.message
    )
  }
  return withStatus ? { text: text, extractionFailed: extractionFailed } : text
}

function isKnownZeroByteBinary_(file, mime) {
  if (!file || !isBinaryCorruptCheckMime_(mime)) return false
  if (typeof file.getSize !== 'function') return false
  const rawSize = file.getSize()
  if (rawSize === null || rawSize === undefined || rawSize === '') {
    return false
  }
  return Number(rawSize) === 0
}

function trashZeroByteCorruptBinary_(file, mime, options) {
  if (
    !isKnownZeroByteBinary_(file, mime) ||
    typeof file.setTrashed !== 'function'
  ) {
    return false
  }
  const label = typeof file.getName === 'function' ? file.getName() : ''
  if (options?.dryRun) {
    console.log(
      '[DRY_RUN] [processDriveFilesWithAiIngester] Would trash 0-byte corrupt binary upload: ' +
        label
    )
    return false
  }
  file.setTrashed(true)
  console.log(
    '[processDriveFilesWithAiIngester] Trashed 0-byte corrupt binary upload: ' +
      label
  )
  return true
}

function fetchShortcutTargetWithResourceKey_(
  targetId,
  targetResourceKey,
  services
) {
  const fetchFn = services?.UrlFetchApp?.fetch
  const getToken = services?.ScriptApp?.getOAuthToken
  if (
    !targetId ||
    !targetResourceKey ||
    typeof fetchFn !== 'function' ||
    typeof getToken !== 'function'
  ) {
    return null
  }
  try {
    const resp = fetchFn(
      'https://www.googleapis.com/drive/v3/files/' +
        encodeURIComponent(targetId) +
        '?fields=id,trashed&supportsAllDrives=true',
      {
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + getToken(),
          'X-Goog-Drive-Resource-Keys': targetId + '/' + targetResourceKey,
        },
        muteHttpExceptions: true,
      }
    )
    if (
      resp &&
      typeof resp.getResponseCode === 'function' &&
      resp.getResponseCode() === 200
    ) {
      return JSON.parse(resp.getContentText() || '{}')
    }
  } catch {
    // Non-fatal: preserve shortcut when resource-key lookup fails
  }
  return null
}

function isShortcutTargetTrashed_(
  driveFiles,
  targetId,
  targetResourceKey,
  services
) {
  try {
    const target = driveFiles.get(targetId, {
      fields: 'id,trashed',
      supportsAllDrives: true,
    })
    return Boolean(target && target.trashed === true)
  } catch {
    if (!targetResourceKey) return false
    const fetched = fetchShortcutTargetWithResourceKey_(
      targetId,
      targetResourceKey,
      services
    )
    return Boolean(fetched && fetched.trashed === true)
  }
}

function trashIfBrokenShortcut_(file, services, options) {
  const mime =
    file && typeof file.getMimeType === 'function' ? file.getMimeType() : ''
  if (mime !== SHORTCUT_MIME_) return 'not-shortcut'
  const fileId = file && typeof file.getId === 'function' ? file.getId() : ''
  const driveFiles = services?.Drive?.Files
  if (
    !fileId ||
    typeof file.setTrashed !== 'function' ||
    typeof driveFiles?.get !== 'function'
  ) {
    return 'skipped'
  }
  try {
    const sc = driveFiles.get(fileId, {
      fields: 'id,shortcutDetails(targetId,targetResourceKey)',
      supportsAllDrives: true,
    })
    const targetId = sc?.shortcutDetails?.targetId
    const targetResourceKey = sc?.shortcutDetails?.targetResourceKey || ''
    if (
      !targetId ||
      !isShortcutTargetTrashed_(
        driveFiles,
        targetId,
        targetResourceKey,
        services
      )
    ) {
      return 'skipped'
    }
    if (options?.dryRun) {
      console.log(
        '[DRY_RUN] [trashIfBrokenShortcut_] Would trash broken shortcut: ' +
          fileId
      )
      return 'skipped'
    }
    file.setTrashed(true)
    return 'trashed'
  } catch (scErr) {
    console.warn(
      '[trashIfBrokenShortcut_] Shortcut inspection failed for ' +
        fileId +
        ': ' +
        scErr.message
    )
    return 'skipped'
  }
}

function verifyFileChecksumUnchanged_(driveFiles, fileId, md5, size, options) {
  const latestMeta = driveFiles.get(fileId, {
    fields: 'id,md5Checksum,size,parents,trashed',
    supportsAllDrives: true,
  })
  if (
    !latestMeta ||
    latestMeta.trashed === true ||
    latestMeta.md5Checksum !== md5 ||
    String(latestMeta.size) !== String(size)
  ) {
    return false
  }
  if (
    options?.expectedParentId &&
    Array.isArray(latestMeta.parents) &&
    !latestMeta.parents.includes(options.expectedParentId)
  ) {
    return false
  }
  return true
}

function isCandidateEligibleAtTrashBoundary_(
  file,
  driveFiles,
  fileId,
  md5,
  size,
  options
) {
  if (!verifyFileChecksumUnchanged_(driveFiles, fileId, md5, size, options)) {
    return false
  }
  if (options?.expectedParentId) {
    const liveParent = getImmediateParentFolder_(file)
    const liveParentId =
      liveParent && typeof liveParent.getId === 'function'
        ? liveParent.getId()
        : ''
    if (!liveParentId || liveParentId !== options.expectedParentId) {
      return false
    }
  }
  return !(options?.config && isExcludedDriveFile(file, options.config))
}

function hasMatchingMd5Twin_(files, fileId, md5, size) {
  if (!Array.isArray(files)) return false
  const expectedSize = String(size)
  return files.some(
    (twin) =>
      twin &&
      twin.id &&
      twin.id !== fileId &&
      twin.md5Checksum === md5 &&
      String(twin.size) === expectedSize
  )
}

function findExactMd5TwinInFolder_(driveFiles, folderId, fileId, md5, size) {
  let pageToken = ''
  for (let page = 0; page < 20; page++) {
    const req = {
      q: "'" + folderId + "' in parents and trashed = false",
      fields: 'nextPageToken,files(id,name,md5Checksum,size)',
      pageSize: 100,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    }
    if (pageToken) {
      req.pageToken = pageToken
    }
    const res = driveFiles.list(req)
    if (hasMatchingMd5Twin_(res && res.files, fileId, md5, size)) {
      return true
    }
    pageToken = String((res && res.nextPageToken) || '')
    if (!pageToken) break
  }
  return false
}

function trashIfExactMd5DuplicateInFolder_(file, folderId, services, options) {
  const fileId = file && typeof file.getId === 'function' ? file.getId() : ''
  const driveFiles = services?.Drive?.Files
  if (
    !fileId ||
    !folderId ||
    typeof file.setTrashed !== 'function' ||
    typeof driveFiles?.get !== 'function' ||
    typeof driveFiles?.list !== 'function'
  ) {
    return false
  }
  try {
    const meta = driveFiles.get(fileId, {
      fields: 'id,md5Checksum,size',
      supportsAllDrives: true,
    })
    const md5 = String(meta?.md5Checksum || '')
    if (!/^[0-9a-f]{32}$/i.test(md5) || !(Number(meta?.size) > 0)) {
      return false
    }
    if (
      !findExactMd5TwinInFolder_(
        driveFiles,
        folderId,
        fileId,
        md5,
        meta.size
      ) ||
      !verifyFileChecksumUnchanged_(
        driveFiles,
        fileId,
        md5,
        meta.size,
        options
      ) ||
      !findExactMd5TwinInFolder_(
        driveFiles,
        folderId,
        fileId,
        md5,
        meta.size
      ) ||
      !isCandidateEligibleAtTrashBoundary_(
        file,
        driveFiles,
        fileId,
        md5,
        meta.size,
        options
      )
    ) {
      return false
    }
    const label = typeof file.getName === 'function' ? file.getName() : fileId
    if (options?.dryRun) {
      options.wouldTrash = true
      console.log(
        '[DRY_RUN] [processDriveFilesWithAiIngester] Would trash exact MD5 duplicate upload: ' +
          label
      )
      return false
    }
    file.setTrashed(true)
    console.log(
      '[processDriveFilesWithAiIngester] Trashed exact MD5 duplicate upload: ' +
        label
    )
    return true
  } catch (e) {
    console.warn(
      '[trashIfExactMd5DuplicateInFolder_] Duplicate check failed for ' +
        fileId +
        ': ' +
        e.message
    )
    return false
  }
}

function isBinaryAiMime_(mimeType) {
  const mime = String(mimeType || '').toLowerCase()
  return mime === 'application/pdf' || mime.startsWith('image/')
}

/**
 * Builds a Gemini `inlineData` content part for PDFs and images <= 15 MB.
 *
 * @param {object} file - Drive file object
 * @param {object} services - `{ MimeType, Utilities }`
 * @returns {object|null} `{ inlineData: { mimeType, data } }` or null
 */
function buildGeminiInlinePart_(file, services) {
  if (!file || typeof file.getMimeType !== 'function') return null
  const utils = services?.Utilities
  if (!utils || typeof utils.base64Encode !== 'function') return null
  const mime = String(file.getMimeType() || '').toLowerCase()
  if (!isBinaryAiMime_(mime)) return null
  const maxBytes = 15 * 1024 * 1024
  try {
    const size = typeof file.getSize === 'function' ? Number(file.getSize()) : 0
    if (size > maxBytes) return null
    const blob = typeof file.getBlob === 'function' ? file.getBlob() : null
    const bytes =
      blob && typeof blob.getBytes === 'function' ? blob.getBytes() : null
    if (!bytes || bytes.length === 0 || bytes.length > maxBytes) return null
    return {
      inlineData: {
        mimeType: mime,
        data: utils.base64Encode(bytes),
      },
    }
  } catch (e) {
    console.warn(
      '[buildGeminiInlinePart_] Could not inline binary content for ' +
        file.getName() +
        ': ' +
        e.message
    )
    return null
  }
}

/**
 * Gemini `responseSchema` for the classification JSON (#736). The
 * `canonicalDomain` enum is the active domain profile's folder list, so a
 * schema-honoring model cannot return an off-list domain. Post-hoc
 * validation still applies to every response.
 * @param {object} [profile] - Domain profile; defaults to the household profile
 * @returns {object} Fresh OpenAPI-subset schema object
 */
function buildGeminiResponseSchema_(profile) {
  const stringList = () => ({ type: 'ARRAY', items: { type: 'STRING' } })
  return {
    type: 'OBJECT',
    properties: {
      canonicalDomain: {
        type: 'STRING',
        enum: getDomainProfileRegistry_().getDomainProfileDomainEnum(
          profile || getActiveDomainProfile_()
        ),
      },
      subLabel: { type: 'STRING' },
      title: { type: 'STRING' },
      docDate: { type: 'STRING' },
      docKind: { type: 'STRING' },
      people: stringList(),
      organization: stringList(),
      tags: stringList(),
      summary: { type: 'STRING' },
    },
    required: ['canonicalDomain', 'people', 'tags', 'summary'],
  }
}

/**
 * True only when `modelName` is listed verbatim in `config.schemaEnforcedModels`
 * (Script Property `SCHEMA_ENFORCED_MODELS`). Never inferred from the name.
 * @param {string} modelName - Exact Gemini model ID
 * @param {object} config - Ingester config
 * @returns {boolean}
 */
function isSchemaEnforcedModel_(modelName, config) {
  const allowlist = config && config.schemaEnforcedModels
  return Array.isArray(allowlist) && allowlist.indexOf(modelName) !== -1
}

/**
 * Analyzes document text (and optional PDF/image binary via inlineData) with Gemini API.
 * @param {string} fileName - Document file name
 * @param {string} fileText - Extracted document text
 * @param {object} config - Configuration object with canonicalDomains, geminiModels, and geminiApiKey
 * @param {object} services - Object with UrlFetchApp, Utilities, and optional file/folderPath
 * @returns {object|null} Classification metadata or null on failure
 */
function analyzeDocumentWithAi(fileName, fileText, config, services) {
  const { UrlFetchApp, Utilities } = services
  const folderPath = services?.folderPath || ''
  if (!config || config.domainProfileInvalid) {
    console.error(
      '[analyzeDocumentWithAi] Invalid domain profile; cannot determine prompt guidance'
    )
    return null
  }
  const registry = getDomainProfileRegistry_()
  const activeProfile = registry.getDomainProfile(
    config.domainProfile ?? registry.DEFAULT_DOMAIN_PROFILE
  )
  if (!activeProfile) {
    console.error(
      '[analyzeDocumentWithAi] No valid profile found; cannot determine prompt guidance'
    )
    return null
  }
  const promptGuidance = activeProfile.promptGuidance
  const prompt =
    'Analyze this document and determine its canonical domain out of: ' +
    JSON.stringify(config.canonicalDomains) +
    '.\n\n' +
    'MANDATORY HYBRID TAG DECOMPOSITION RULE:\n' +
    "For every compound/hyphenated tag (e.g. 'smart-home', 'service-receipt', 'credit-card', 'cloud-server'), you MUST also include each individual word component ('smart', 'home', 'service', 'receipt', 'credit', 'card', 'cloud', 'server') in the tags array.\n\n" +
    promptGuidance.rules
      .map(
        (rule) =>
          'RULE ' + rule.id + ' - ' + rule.title + ':\n' + rule.text + '\n\n'
      )
      .join('') +
    (folderPath ? 'FOLDER PATH: ' + folderPath + '\n' : '') +
    'DOCUMENT FILE NAME: ' +
    fileName +
    '\n' +
    'DOCUMENT TEXT SNIPPET: ' +
    fileText +
    '\n\n' +
    'Return JSON ONLY:\n' +
    '{\n' +
    '  "canonicalDomain": ' +
    JSON.stringify(promptGuidance.example.canonicalDomain) +
    ',\n' +
    '  "subLabel": ' +
    JSON.stringify(promptGuidance.example.subLabel) +
    ',\n' +
    '  "title": "Short Concise Subject Title",\n' +
    '  "docDate": "YYYY-MM-DD or empty string if undated evergreen",\n' +
    '  "docKind": "record or evergreen",\n' +
    '  "people": ["Full Name 1", "Full Name 2"],\n' +
    '  "organization": ["Org / Institution Name"],\n' +
    '  "tags": ["compound-tag", "compound", "tag", "person-name", "person", "name"],\n' +
    '  "summary": "2 sentence executive summary of document contents."\n' +
    '}'

  const parts = [{ text: prompt }]
  const targetFile = services?.file || null
  const inlinePart = targetFile
    ? buildGeminiInlinePart_(targetFile, services)
    : null
  if (
    targetFile &&
    typeof targetFile.getMimeType === 'function' &&
    isBinaryAiMime_(targetFile.getMimeType()) &&
    !inlinePart
  ) {
    console.warn(
      '[analyzeDocumentWithAi] Skipping binary file without readable content: ' +
        fileName
    )
    return null
  }
  if (inlinePart) {
    parts.push(inlinePart)
  }

  const payload = {
    contents: [{ parts: parts }],
  }
  // Non-allowlisted models get exactly this body (byte-identical to pre-#736).
  const plainPayloadJson = JSON.stringify(payload)
  let schemaPayloadJson = null

  const models =
    Array.isArray(config.geminiModels) && config.geminiModels.length > 0
      ? config.geminiModels
      : ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemma-4-31b-it']

  for (const modelName of models) {
    const endpoint =
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      modelName +
      ':generateContent'
    const url = endpoint + '?key=' + config.geminiApiKey
    const options = {
      method: 'post',
      contentType: 'application/json',
      payload: plainPayloadJson,
      muteHttpExceptions: true,
    }
    if (isSchemaEnforcedModel_(modelName, config)) {
      if (schemaPayloadJson === null) {
        schemaPayloadJson = JSON.stringify({
          contents: payload.contents,
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: buildGeminiResponseSchema_(activeProfile),
          },
        })
      }
      options.payload = schemaPayloadJson
    }

    try {
      const response = UrlFetchApp.fetch(url, options)
      const statusCode = response.getResponseCode()
      const jsonText = response.getContentText()

      if (statusCode === 200) {
        const resData = JSON.parse(jsonText)
        const textOutput = resData.candidates?.[0]?.content?.parts?.[0]?.text
        if (textOutput) {
          const parsedObj = extractJsonSubstring(textOutput)
          if (parsedObj) {
            console.log(
              '[analyzeDocumentWithAi] Success using endpoint: ' + endpoint
            )
            return parsedObj
          }
        }
      } else if (statusCode === 429) {
        const delayMs = parseRetryDelayMs(response)
        console.warn(
          '[analyzeDocumentWithAi] Endpoint ' +
            endpoint +
            ' HTTP 429 Rate Limit: sleeping ' +
            delayMs / 1000 +
            's...'
        )
        Utilities.sleep(delayMs)
      }
    } catch (err) {
      console.warn(
        '[analyzeDocumentWithAi] Exception on endpoint ' +
          endpoint +
          ': ' +
          err.message
      )
    }
  }

  return null
}

/**
 * Applies native Drive `AI_INDEXED:v2` metadata without modifying document contents:
 * Layer 1: Native Drive File Description (`[AI_INDEXED] [AI_INDEXED:v2] ...`)
 * Layer 2: Structured Drive API v3 `properties` via `Drive.Files.update`
 *
 * @param {object} file - Drive file object
 * @param {object} metadata - Classification metadata from AI analysis
 * @param {object} services - Object with Utilities and optional Drive service
 * @returns {boolean} True if description tag persisted or already present, false on write error
 */
const MAX_ORIG_NAME_SHARDS_ = 19

function canStoreFullOriginalName_(name) {
  return utf8ByteLength(String(name || '')) <= 108 + MAX_ORIG_NAME_SHARDS_ * 106
}

function assignOriginalNameProperties_(apiProps, originalName) {
  const full = String(originalName || '').trim()
  if (!full) return true
  if (utf8ByteLength(full) <= 108) {
    apiProps.ai_orig_name = full
    return true
  }
  if (!canStoreFullOriginalName_(full)) {
    return false
  }
  const first = truncateUtf8ByBytes(full, 108)
  apiProps.ai_orig_name = first
  let rest = full.slice(first.length)
  for (let idx = 1; idx <= MAX_ORIG_NAME_SHARDS_ && rest.length > 0; idx++) {
    const chunk = truncateUtf8ByBytes(rest, 106)
    apiProps['ai_orig_name_' + idx] = chunk
    rest = rest.slice(chunk.length)
  }
  return rest.length === 0
}

function applyDualLayerTagsToDriveFile(file, metadata, services) {
  const utils = services?.Utilities
  const tagsList = Array.isArray(metadata?.tags) ? metadata.tags : []
  const peopleList = Array.isArray(metadata?.people) ? metadata.people : []
  const orgList = normalizeOrganizationList_(metadata?.organization)
  const tagsStr = tagsList.join(', ')
  const peopleStr = peopleList.join(', ')
  const orgStr = orgList.join(', ')
  const domainStr = metadata?.canonicalDomain || ''
  const sublabelStr = metadata?.subLabel || ''
  const docDateStr = metadata?.docDate || ''
  const indexedAt =
    utils && typeof utils.formatDate === 'function'
      ? utils.formatDate(new Date(), 'GMT', "yyyy-MM-dd'T'HH:mm:ss'Z'")
      : new Date().toISOString()

  try {
    const currDesc = file.getDescription() || ''
    if (!currDesc.includes('[AI_INDEXED]')) {
      const tagBlock =
        '[AI_INDEXED] [AI_INDEXED:v2] ' +
        indexedAt +
        '\nDomain: ' +
        domainStr +
        '\nSub-label: ' +
        sublabelStr +
        (orgStr ? '\nOrg: ' + orgStr : '') +
        (docDateStr ? '\nDoc-Date: ' + docDateStr : '') +
        (peopleStr ? '\nPeople: ' + peopleStr : '') +
        (tagsStr ? '\nTags: ' + tagsStr : '')
      const newDesc = currDesc ? currDesc + '\n\n' + tagBlock : tagBlock
      file.setDescription(newDesc)
      console.log(
        '[applyDualLayerTagsToDriveFile] Set File Description AI_INDEXED:v2 tags on: ' +
          file.getName()
      )
    }
  } catch (e) {
    console.error(
      '[applyDualLayerTagsToDriveFile] [AI_INDEXED] NOT persisted for ' +
        file.getName() +
        ': ' +
        e.message
    )
    return false
  }

  const fileId = typeof file.getId === 'function' ? file.getId() : ''
  const apiProps = {
    ai_indexed: 'v2',
    ai_domain: domainStr,
    ai_sublabel: sublabelStr,
    ai_org: orgStr,
    ai_doc_date: docDateStr,
  }
  const hasOrigName = Boolean(metadata?.originalName)
  const origStored =
    !hasOrigName ||
    assignOriginalNameProperties_(apiProps, metadata.originalName)
  const propsSaved = origStored
    ? setDriveApiPropertiesSafe_(fileId, apiProps, services)
    : false
  if (hasOrigName && !propsSaved) {
    console.warn(
      '[applyDualLayerTagsToDriveFile] Layer 2 Drive API properties (ai_orig_name) NOT persisted for renamed file: ' +
        (typeof file.getName === 'function' ? file.getName() : fileId)
    )
    return false
  }

  return true
}

/**
 * Resolves the canonical subfolder inside a domain using `customSublabelFolderMap`,
 * the active domain profile's built-in sub-label folder map and its domain
 * defaults from domain-profiles.gs (never dynamically creating arbitrary
 * folders).
 *
 * @param {string} canonicalDomain - e.g. '02_Finance_Legal'
 * @param {string} [subLabel] - e.g. 'Finance/Taxes'
 * @param {object} [config] - Optional config with `customSublabelFolderMap`
 * @returns {string} Canonical subfolder name
 */
function resolveIngesterSubfolderName(canonicalDomain, subLabel, config) {
  const registry = getDomainProfileRegistry_()
  const profile =
    (config && registry.getDomainProfile(config.domainProfile)) ||
    registry.getDomainProfile(registry.DEFAULT_DOMAIN_PROFILE)
  if (!profile) {
    console.error(
      '[resolveIngesterSubfolderName] No valid profile found; cannot resolve subfolder'
    )
    return ''
  }
  if (subLabel && typeof subLabel === 'string') {
    const normalized = subLabel.trim().toLowerCase()
    const customMatch = matchCustomSublabelFolderMap(
      config?.customSublabelFolderMap,
      normalized
    )
    if (customMatch) {
      return customMatch
    }
    const builtInMatch =
      registry.getDomainProfileSubLabelFolderMap(profile)[normalized]
    if (builtInMatch) {
      return builtInMatch
    }
  }

  const defaults = registry.getDomainProfileDefaultSubfolders(profile)
  return (
    defaults[canonicalDomain] ||
    registry.getDomainProfileFallbackSubfolder(profile)
  )
}

/**
 * Formats a canonical filename for an ingested file in `00_Inbox`:
 * - Point-in-time records: `YYYY-MM-DD - <Org> - <Title>.<ext>`
 * - Evergreen Google Workspace docs without `docDate`: `<Org> — <Title>` (or `<Title>`)
 *
 * @param {string} originalName - Original file name
 * @param {string} mimeType - Drive MIME type
 * @param {object} metadata - AI classification metadata
 * @param {Date} fallbackDate - File updated/created date fallback
 * @param {object} [services] - `{ Utilities }`
 * @returns {string} OneDrive-safe canonical filename
 */
function stripSyncConflictSuffix_(stem) {
  let out = String(stem || '')
  const markers = ['(case conflict', '(conflicted copy']
  for (const marker of markers) {
    let lower = out.toLowerCase()
    let idx = lower.indexOf(marker)
    while (idx !== -1) {
      const closeIdx = out.indexOf(')', idx)
      if (closeIdx === -1) break
      out = (out.slice(0, idx) + out.slice(closeIdx + 1))
        .replace(/\s+/g, ' ')
        .trim()
      lower = out.toLowerCase()
      idx = lower.indexOf(marker)
    }
  }
  return out
}

function hasReservedOrConflictName_(name) {
  const s = String(name || '')
  if (/[/\\:*?"<>|$…]/.test(s)) return true
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  const lower = s.toLowerCase()
  return (
    lower.indexOf('(case conflict') !== -1 ||
    lower.indexOf('(conflicted copy') !== -1
  )
}

const OPAQUE_STEM_PREFIXES_ = [
  'untitled document',
  'untitled spreadsheet',
  'untitled presentation',
  'copy of untitled',
  'untitled',
  'scan',
  'scanned',
  'img',
  'image',
  'doc',
  'document',
  'file',
  'attachment',
  'copy of',
]
const OPAQUE_PREFIX_SEPARATORS_ = new Set([' ', '_', '-', '('])
const HEX_OR_NUM_CHARS_ = new Set('0123456789abcdef_- .'.split(''))
const OPAQUE_REMAINDER_CHARS_ = new Set('0123456789abcdef_- .()'.split(''))

function isOpaquePrefixDelimiter_(ch) {
  return OPAQUE_PREFIX_SEPARATORS_.has(ch) || (ch >= '0' && ch <= '9')
}

function isOpaqueRemainderToken_(remainder) {
  for (let i = 0; i < remainder.length; i++) {
    if (!OPAQUE_REMAINDER_CHARS_.has(remainder.charAt(i))) return false
  }
  return true
}

function matchesOpaquePrefix_(trimmed) {
  return OPAQUE_STEM_PREFIXES_.some(
    (p) =>
      trimmed === p ||
      (trimmed.startsWith(p) &&
        isOpaquePrefixDelimiter_(trimmed.charAt(p.length)) &&
        isOpaqueRemainderToken_(trimmed.slice(p.length)))
  )
}

function isHexOrNumericToken_(trimmed) {
  for (let i = 0; i < trimmed.length; i++) {
    if (!HEX_OR_NUM_CHARS_.has(trimmed.charAt(i))) return false
  }
  return true
}

function isOpaqueStem_(stem) {
  const trimmed = String(stem || '')
    .trim()
    .toLowerCase()
  if (!trimmed) return true
  return matchesOpaquePrefix_(trimmed) || isHexOrNumericToken_(trimmed)
}

function isIsoCanonicalBinaryName_(name) {
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === name.length - 1) return false
  const ext = name.slice(dotIdx + 1)
  if (!/^[a-z0-9_-]{1,10}$/i.test(ext)) return false
  const stem = name.slice(0, dotIdx)
  const sep1 = stem.indexOf(' - ')
  if (sep1 !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(stem.slice(0, 10))) {
    return false
  }
  const sep2 = stem.indexOf(' - ', sep1 + 3)
  if (sep2 <= sep1 + 3) return false
  const org = stem.slice(sep1 + 3, sep2).trim()
  const subject = stem.slice(sep2 + 3).trim()
  return org.length > 0 && subject.length > 0
}

function isAlreadyCanonicalDriveFilename_(fileName, mimeType) {
  const name = String(fileName || '').trim()
  if (!name || hasReservedOrConflictName_(name)) return false
  if (/^Report_[A-Za-z0-9_-]{1,80}(?: \(v\d{1,4}\))?\.pdf$/.test(name)) {
    return true
  }
  if (String(mimeType || '').startsWith('application/vnd.google-apps.')) {
    return !isOpaqueStem_(name)
  }
  return isIsoCanonicalBinaryName_(name)
}

function splitFilenameStemAndExt_(raw, isNativeWorkspace) {
  const cleaned = stripSyncConflictSuffix_(raw) || String(raw || '').trim()
  const dotIdx = !isNativeWorkspace ? cleaned.lastIndexOf('.') : -1
  const rawStem = dotIdx > 0 ? cleaned.slice(0, dotIdx).trim() : cleaned
  const cleanExt =
    dotIdx > 0
      ? cleaned
          .slice(dotIdx)
          .toLowerCase()
          .replace(/[^.a-z0-9_-]/gi, '')
      : ''
  return { rawStem: rawStem, cleanExt: cleanExt }
}

function resolveFallbackIsoDate_(docDate, fallbackDate, services) {
  if (docDate) return docDate
  const dt =
    fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
      ? fallbackDate
      : new Date()
  const utils = services?.Utilities
  return utils && typeof utils.formatDate === 'function'
    ? utils.formatDate(dt, 'America/Chicago', 'yyyy-MM-dd')
    : dt.toISOString().slice(0, 10)
}

function formatInboxCanonicalFilename(
  originalName,
  mimeType,
  metadata,
  fallbackDate,
  services
) {
  const raw = String(originalName || 'Document').trim()
  const isNativeWorkspace = String(mimeType || '').startsWith(
    'application/vnd.google-apps.'
  )
  const { rawStem, cleanExt } = splitFilenameStemAndExt_(raw, isNativeWorkspace)

  const orgRaw = Array.isArray(metadata?.organization)
    ? metadata.organization[0]
    : metadata?.organization
  const org = sanitizeDriveSegment(orgRaw || '', 36)
  const title =
    sanitizeDriveSegment(metadata?.title || rawStem, 75) ||
    sanitizeDriveSegment(rawStem, 75) ||
    'Document'

  const docDate =
    metadata?.docDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(metadata.docDate).trim())
      ? String(metadata.docDate).trim()
      : ''

  if ((isNativeWorkspace && !docDate) || metadata?.docKind === 'evergreen') {
    const evergreen =
      org && !title.toLowerCase().startsWith(org.toLowerCase())
        ? org + ' \u2014 ' + title
        : title
    return evergreen + cleanExt
  }

  const finalDate = resolveFallbackIsoDate_(docDate, fallbackDate, services)
  return finalDate + ' - ' + (org || 'Household') + ' - ' + title + cleanExt
}

function findChildFolder_(parent, name) {
  if (!parent || typeof parent.getFoldersByName !== 'function') return null
  const iter = parent.getFoldersByName(name)
  if (iter && typeof iter.hasNext === 'function' && iter.hasNext()) {
    return iter.next()
  }
  return null
}

function getImmediateParentFolder_(file) {
  if (!file || typeof file.getParents !== 'function') return null
  const parents = file.getParents()
  return parents && typeof parents.hasNext === 'function' && parents.hasNext()
    ? parents.next()
    : null
}

function resolveConfiguredRootFolder_(config, driveApp, options) {
  if (!driveApp) return null
  try {
    let root = null
    if (config?.driveRootFolderId) {
      root =
        typeof driveApp.getFolderById === 'function'
          ? driveApp.getFolderById(config.driveRootFolderId)
          : null
    } else if (typeof driveApp.getRootFolder === 'function') {
      root = driveApp.getRootFolder()
    }
    if (!config?.driveRootFolderId && config?.driveRootFolderName && root) {
      root = findChildFolder_(root, config.driveRootFolderName)
    }
    return root
  } catch (e) {
    if (options && options.rethrow) throw e
    console.warn(
      '[resolveConfiguredRootFolder_] Failed resolving Drive root folder: ' +
        e.message
    )
    return null
  }
}

function resolveConfiguredInboxFolder_(config, driveApp, options) {
  if (!driveApp) return null
  const inboxName = config?.inboxFolderName || '00_Inbox'
  try {
    const root = resolveConfiguredRootFolder_(config, driveApp, {
      rethrow: true,
    })
    return findChildFolder_(root, inboxName)
  } catch (e) {
    if (options && options.rethrow) throw e
    console.warn(
      '[resolveConfiguredInboxFolder_] Failed resolving inbox folder "' +
        inboxName +
        '": ' +
        e.message
    )
    return null
  }
}

function isFileDirectlyInConfiguredRoot_(file, config, driveApp, options) {
  const mime =
    typeof file?.getMimeType === 'function'
      ? String(file.getMimeType() || '')
      : ''
  if (
    mime !== SHORTCUT_MIME_ &&
    mime.startsWith('application/vnd.google-apps.')
  ) {
    return false
  }
  const immediateParent = getImmediateParentFolder_(file)
  if (!immediateParent || !driveApp) return false
  const rootFolder = resolveConfiguredRootFolder_(config, driveApp, options)
  if (!rootFolder) return false
  if (
    typeof immediateParent.getId === 'function' &&
    typeof rootFolder.getId === 'function'
  ) {
    return immediateParent.getId() === rootFolder.getId()
  }
  return immediateParent === rootFolder
}

function getDirectCanonicalDomainParent_(file, config, driveApp, options) {
  const immediateParent = getImmediateParentFolder_(file)
  const parentName =
    immediateParent && typeof immediateParent.getName === 'function'
      ? immediateParent.getName()
      : ''
  const allowedDomains = Array.isArray(config?.canonicalDomains)
    ? config.canonicalDomains
    : []
  if (!parentName || allowedDomains.indexOf(parentName) === -1) {
    return ''
  }
  const gp = getImmediateParentFolder_(immediateParent)
  if (!gp) return parentName
  const rootFolder = resolveConfiguredRootFolder_(config, driveApp, options)
  if (
    rootFolder &&
    typeof gp.getId === 'function' &&
    typeof rootFolder.getId === 'function'
  ) {
    return gp.getId() === rootFolder.getId() ? parentName : ''
  }
  const gpName = typeof gp.getName === 'function' ? gp.getName() : ''
  const expectedRoot = config?.driveRootFolderName || 'My Drive'
  return gpName === expectedRoot || gpName === 'My Drive' ? parentName : ''
}

function isFileDirectlyInConfiguredInbox_(file, config, driveApp) {
  const immediateParent = getImmediateParentFolder_(file)
  if (!immediateParent) return false
  const inboxName = config?.inboxFolderName || '00_Inbox'
  const parentName =
    typeof immediateParent.getName === 'function'
      ? immediateParent.getName()
      : ''
  if (parentName !== inboxName) return false

  if (typeof immediateParent.getId !== 'function') {
    return true
  }
  const parentId = immediateParent.getId()
  if (!parentId || !driveApp) return false

  // Propagate lookup failures so a transient error is never mistaken for
  // "not in inbox" (which would let tagging complete without filing).
  const rootInbox = resolveConfiguredInboxFolder_(config, driveApp, {
    rethrow: true,
  })
  return Boolean(
    rootInbox &&
    typeof rootInbox.getId === 'function' &&
    rootInbox.getId() === parentId
  )
}

function getOrCreateFolder_(parent, name) {
  const existing = findChildFolder_(parent, name)
  if (existing) return existing
  return parent.createFolder(name)
}

function resolveCollisionName_(destFolder, desiredName) {
  return nextVersionedDriveFilename(destFolder, desiredName)
}

function isSubLabelCompatibleWithDomain_(domain, subLabel, config) {
  const norm = String(subLabel || '')
    .trim()
    .toLowerCase()
  if (!norm) return false
  if (matchCustomSublabelFolderMap(config?.customSublabelFolderMap, norm)) {
    return true
  }
  if (config?.domainProfileInvalid) return false
  const prefixes =
    getDomainProfileRegistry_().getDomainProfileCompatiblePrefixes(
      resolveConfigDomainProfile_(config)
    )[domain] || []
  return prefixes.some((p) => norm.startsWith(p))
}

// Stable, greppable prefix for invalid-domain warnings; count it in execution
// logs to measure the invalid-classification rate.
const INVALID_DOMAIN_LOG_PREFIX_ = '[invalid-domain]'

function reconcileMetadataWithDirectDomain_(
  metadata,
  directDomainParent,
  config
) {
  if (!directDomainParent || config?.domainProfileInvalid) return metadata
  const targetDomain = resolveTargetDomainForFiling_(
    metadata,
    config,
    directDomainParent
  )
  if (!targetDomain) return metadata
  const subLabel = metadata?.subLabel || ''
  const nextSubLabel = isSubLabelCompatibleWithDomain_(
    targetDomain,
    subLabel,
    config
  )
    ? subLabel
    : getDomainProfileRegistry_().getDomainProfileDefaultSubLabels(
        resolveConfigDomainProfile_(config)
      )[targetDomain] || subLabel
  if (metadata?.canonicalDomain === targetDomain && nextSubLabel === subLabel) {
    return metadata
  }
  return Object.assign({}, metadata || {}, {
    canonicalDomain: targetDomain,
    subLabel: nextSubLabel,
  })
}

/**
 * Resolves the canonical domain folder a file should be filed into.
 * A valid `directDomainParent` wins; otherwise the model's `canonicalDomain` is
 * used only when it is in the active `canonicalDomains` list. An off-list domain
 * fails closed: it returns `''` (do-not-file) and logs an `[invalid-domain]`
 * warning so the file stays safely in `00_Inbox` instead of being misfiled.
 *
 * @param {object} metadata - AI classification metadata
 * @param {object} config - Ingester config (`canonicalDomains`)
 * @param {string} [directDomainParent] - Canonical domain the file already sits in
 * @param {string} [fileLabel] - File name used in the warning
 * @returns {string} Canonical domain, or `''` when no valid domain resolves
 */
function resolveTargetDomainForFiling_(
  metadata,
  config,
  directDomainParent,
  fileLabel
) {
  const allowedDomains = Array.isArray(config?.canonicalDomains)
    ? config.canonicalDomains
    : []
  if (directDomainParent && allowedDomains.indexOf(directDomainParent) !== -1) {
    return directDomainParent
  }
  const rawDomain = metadata?.canonicalDomain || ''
  if (allowedDomains.indexOf(rawDomain) !== -1) {
    return rawDomain
  }
  console.warn(
    INVALID_DOMAIN_LOG_PREFIX_ +
      ' Off-list canonicalDomain "' +
      rawDomain +
      '" (file: ' +
      (fileLabel ||
        metadata?.originalName ||
        metadata?.title ||
        '(unknown file)') +
      '); leaving file in 00_Inbox unfiled.'
  )
  return ''
}

function findAutoFileDestinationId_(
  metadata,
  directDomainParent,
  config,
  driveApp
) {
  const effectiveMeta = reconcileMetadataWithDirectDomain_(
    metadata,
    directDomainParent,
    config
  )
  const targetDomain = resolveTargetDomainForFiling_(
    effectiveMeta,
    config,
    directDomainParent
  )
  if (!targetDomain) return ''
  const targetSubfolder = resolveIngesterSubfolderName(
    targetDomain,
    effectiveMeta?.subLabel || '',
    config
  )
  const root = resolveConfiguredRootFolder_(config, driveApp)
  const domainDir = findChildFolder_(root, targetDomain)
  const destDir = findChildFolder_(domainDir, targetSubfolder)
  return destDir && typeof destDir.getId === 'function' ? destDir.getId() : ''
}

function computeTargetDriveFilename_(file, baseInputName, metadata, services) {
  const mime = typeof file.getMimeType === 'function' ? file.getMimeType() : ''
  if (isAlreadyCanonicalDriveFilename_(baseInputName, mime)) {
    return baseInputName
  }
  return formatInboxCanonicalFilename(
    baseInputName,
    mime,
    metadata,
    typeof file.getLastUpdated === 'function' ? file.getLastUpdated() : null,
    services
  )
}

function normalizeManualCanonicalFileInPlace_(
  file,
  metadata,
  services,
  options
) {
  if (!file || typeof file.setName !== 'function') {
    return { moved: false, renamed: false }
  }
  const currentName = typeof file.getName === 'function' ? file.getName() : ''
  const mime = typeof file.getMimeType === 'function' ? file.getMimeType() : ''
  if (isAlreadyCanonicalDriveFilename_(currentName, mime)) {
    return { moved: false, renamed: false }
  }
  const baseInputName = metadata?.originalName || currentName
  if (!canStoreFullOriginalName_(baseInputName)) {
    return { moved: false, renamed: false }
  }
  const isNativeWorkspace = String(mime || '').startsWith(
    'application/vnd.google-apps.'
  )
  const effectiveMeta = isNativeWorkspace
    ? metadata
    : Object.assign({}, metadata || {}, { docKind: 'dated' })
  const desiredName = formatInboxCanonicalFilename(
    baseInputName,
    mime,
    effectiveMeta,
    typeof file.getLastUpdated === 'function' ? file.getLastUpdated() : null,
    services
  )
  const immediateParent = getImmediateParentFolder_(file)
  const finalName = resolveCollisionName_(immediateParent, desiredName)
  if (!finalName) {
    return { moved: false, reason: 'collision-cap-exhausted' }
  }
  if (finalName === currentName) {
    return { moved: false, renamed: false }
  }
  if (options?.dryRun) {
    console.log(
      '[DRY_RUN] [normalizeManualCanonicalFileInPlace_] Would rename "' +
        currentName +
        '" -> "' +
        finalName +
        '"'
    )
    return {
      moved: false,
      renamed: false,
      dryRun: true,
      wouldRenameTo: finalName,
    }
  }
  file.setName(finalName)
  return { moved: false, renamed: true, fileName: finalName }
}

function resolveAutoFileDestFolder_(
  driveApp,
  config,
  targetDomain,
  targetSubfolder,
  dryRun
) {
  if (dryRun) {
    const root = resolveConfiguredRootFolder_(config, driveApp)
    const domainFolder = findChildFolder_(root, targetDomain)
    return findChildFolder_(domainFolder, targetSubfolder)
  }
  let root = config?.driveRootFolderId
    ? driveApp.getFolderById(config.driveRootFolderId)
    : driveApp.getRootFolder()
  if (!config?.driveRootFolderId && config?.driveRootFolderName) {
    root = getOrCreateFolder_(root, config.driveRootFolderName)
  }
  const domainFolder = getOrCreateFolder_(root, targetDomain)
  return getOrCreateFolder_(domainFolder, targetSubfolder)
}

function applyOrPreviewAutoFileMove_(
  file,
  destFolder,
  targetDomain,
  targetSubfolder,
  finalName,
  dryRun
) {
  const currentName = typeof file.getName === 'function' ? file.getName() : ''
  if (dryRun) {
    console.log(
      '[DRY_RUN] [autoFileInboxItem] Would move "' +
        currentName +
        '" -> ' +
        targetDomain +
        '/' +
        targetSubfolder +
        '/' +
        finalName
    )
    return {
      moved: false,
      dryRun: true,
      domain: targetDomain,
      subfolder: targetSubfolder,
      wouldMoveTo: finalName,
    }
  }
  if (finalName !== currentName && typeof file.setName === 'function') {
    file.setName(finalName)
  }
  if (typeof file.moveTo === 'function') {
    file.moveTo(destFolder)
  }
  return {
    moved: true,
    domain: targetDomain,
    subfolder: targetSubfolder,
    fileName: finalName,
  }
}

/**
 * If a file sits directly inside `config.inboxFolderName` (`00_Inbox`), Drive root, or a
 * canonical domain root (`01`–`07`), renames it to the canonical format (with `(v2)`
 * collision safety while preserving already-canonical names) and moves it to
 * `<canonicalDomain>/<subfolder>`. Files already inside `<domain>/<subfolder>` remain in place.
 *
 * @param {object} file - Drive file object
 * @param {object} metadata - AI classification metadata
 * @param {object} config - Ingester config
 * @param {object} services - `{ DriveApp, Utilities }`
 * @returns {object} `{ moved: boolean, reason?: string, domain?: string, subfolder?: string, fileName?: string }`
 */
function autoFileInboxItem(file, metadata, config, services) {
  const driveApp = services?.DriveApp
  if (!file || !driveApp) {
    return { moved: false, reason: 'missing-drive-or-file' }
  }
  if (isExcludedDriveFile(file, config)) {
    return { moved: false, reason: 'excluded-folder' }
  }
  const isInbox = isFileDirectlyInConfiguredInbox_(file, config, driveApp)
  const isRoot =
    !isInbox &&
    isFileDirectlyInConfiguredRoot_(file, config, driveApp, { rethrow: true })
  const directDomainParent =
    !isInbox && !isRoot
      ? getDirectCanonicalDomainParent_(file, config, driveApp, {
          rethrow: true,
        })
      : ''
  if (!isInbox && !isRoot && !directDomainParent) {
    return { moved: false, reason: 'not-in-inbox' }
  }

  const effectiveMeta = reconcileMetadataWithDirectDomain_(
    metadata,
    directDomainParent,
    config
  )
  const targetDomain = resolveTargetDomainForFiling_(
    effectiveMeta,
    config,
    directDomainParent,
    metadata?.originalName ||
      (typeof file.getName === 'function' ? file.getName() : '')
  )
  if (!targetDomain) {
    return { moved: false, reason: 'invalid-domain' }
  }
  const targetSubfolder = resolveIngesterSubfolderName(
    targetDomain,
    effectiveMeta?.subLabel || '',
    config
  )

  const dryRun = Boolean(config?.cleanupDryRun)
  const destFolder = resolveAutoFileDestFolder_(
    driveApp,
    config,
    targetDomain,
    targetSubfolder,
    dryRun
  )

  const baseInputName = metadata?.originalName || file.getName()
  const desiredName = computeTargetDriveFilename_(
    file,
    baseInputName,
    metadata,
    services
  )
  const finalName = destFolder
    ? resolveCollisionName_(destFolder, desiredName)
    : desiredName
  if (!finalName) {
    return { moved: false, reason: 'collision-cap-exhausted' }
  }
  const moveResult = applyOrPreviewAutoFileMove_(
    file,
    destFolder,
    targetDomain,
    targetSubfolder,
    finalName,
    dryRun
  )
  Object.defineProperty(moveResult, 'metadata', {
    value: effectiveMeta,
    enumerable: false,
    configurable: true,
  })
  return moveResult
}

/**
 * Extracts JSON object from text that may contain markdown code fences.
 * @param {string} text - Text containing JSON
 * @returns {object|null} Parsed JSON object or null
 */
function extractJsonSubstring(text) {
  if (!text) return null
  text = text
    .replace(/```json/gi, '')
    .replace(/```/gi, '')
    .trim()

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start !== -1 && end !== -1 && end > start) {
    const rawJson = text.substring(start, end + 1)
    try {
      return JSON.parse(rawJson)
    } catch (e) {
      console.warn('[extractJsonSubstring] JSON parse error:', e.message)
    }
  }
  return null
}

/**
 * Parses Retry-After header from HTTP response to determine backoff delay.
 * @param {object} response - HTTP response object with headers
 * @returns {number} Delay in milliseconds, capped at 30 seconds
 */
function parseRetryDelayMs(response) {
  const headers = response?.getHeaders?.() || {}
  const retryHeader = headers['Retry-After'] || headers['retry-after']
  if (retryHeader) {
    const seconds = Number.parseInt(retryHeader, 10)
    if (!Number.isNaN(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 30000)
    }
  }
  return 5000
}

/**
 * Returns the log-shard suffix ("2026-Q4" or "2026-11") for an entry date, or ''.
 *
 * @param {string|Date} entryDate - "yyyy-MM-dd" string or Date
 * @param {string} mode - "quarterly" or "monthly"
 * @returns {string}
 */
function noteLogShardSuffix_(entryDate, mode) {
  let year = 0
  let month = 0
  if (entryDate instanceof Date && !Number.isNaN(entryDate.getTime())) {
    year = entryDate.getUTCFullYear()
    month = entryDate.getUTCMonth() + 1
  } else {
    const m = /^(\d{4})-(\d{2})/.exec(String(entryDate || '').trim())
    if (m) {
      year = Number(m[1])
      month = Number(m[2])
    }
  }
  if (!year || month < 1 || month > 12) return ''
  if (mode === 'monthly') return year + '-' + String(month).padStart(2, '0')
  return year + '-Q' + Math.ceil(month / 3)
}

/**
 * Strips HTML comment delimiter sequences iteratively using literal string
 * replacement (no regular expressions).
 *
 * @param {*} value - Raw comment payload
 * @returns {string} Sanitized payload
 */
function sanitizeHtmlCommentPayload(value) {
  let out = String(value || '')
  let prev
  do {
    prev = out
    out = out
      .split('<!--')
      .join('')
      .split('--!>')
      .join('')
      .split('-->')
      .join('')
  } while (out !== prev)
  return out
}

/**
 * Maps canonical domain to the GitHub note that receives its log entries; the
 * base path comes from the active domain profile (domain-profiles.gs).
 * Supports explicit `shardingMode` ('quarterly'/'monthly') or the `NOTE_LOG_SHARDING`
 * Script Property so entries route to `<domain>/activity/<shard>.md`.
 * Paths carry the profile's `notePathPrefix`: `''` for `household` (bare
 * `<domain>/...`), `'<profile>/'` for any other profile (ADR 0001 decision 4).
 *
 * @param {string} domain - Canonical domain identifier (e.g., '01_Household')
 * @param {string} [_subLabel] - Sub-label for additional context (unused)
 * @param {string|Date} [dateStr] - YYYY-MM-DD date string or Date for sharding
 * @param {string} [shardingMode] - Explicit 'quarterly', 'monthly', or 'index'
 * @param {string|object} [profile] - Active profile name or object (config
 *   `domainProfile`); defaults to the registry default (`household`)
 * @returns {string|null} Path to markdown file, or null (with a warning) if the
 *   domain is not in the profile or the profile name is unknown
 */
function getNotePathForDomain(
  domain,
  _subLabel,
  dateStr,
  shardingMode,
  profile
) {
  const registry = getDomainProfileRegistry_()
  const activeProfile =
    profile === undefined || profile === null
      ? getActiveDomainProfile_()
      : typeof profile === 'string'
        ? registry.getDomainProfile(profile)
        : profile
  if (!activeProfile) {
    const profileDesc =
      typeof profile === 'object'
        ? profile.name || '[invalid profile object]'
        : String(profile)
    console.warn(
      '[invalid-profile] [getNotePathForDomain] Unknown domain profile "' +
        profileDesc +
        '"; skipping note append.'
    )
    return null
  }
  const base = registry.getDomainProfileNotePathBase(activeProfile, domain)
  if (!base) {
    console.warn(
      '[getNotePathForDomain]' +
        ' No GitHub note path for domain "' +
        domain +
        '"; skipping note append.'
    )
    return null
  }
  let mode = shardingMode ? String(shardingMode).trim().toLowerCase() : ''
  if (!mode) {
    try {
      if (typeof PropertiesService !== 'undefined') {
        mode = String(
          PropertiesService.getScriptProperties().getProperty(
            'NOTE_LOG_SHARDING'
          ) || ''
        )
          .trim()
          .toLowerCase()
      }
    } catch {
      mode = ''
    }
  }
  if (mode === 'quarterly' || mode === 'monthly') {
    const suffix = noteLogShardSuffix_(dateStr, mode)
    if (suffix) {
      return (
        (activeProfile?.notePathPrefix || '') +
        domain +
        '/activity/' +
        suffix +
        '.md'
      )
    }
  }
  return base
}

function escapeDetailsTag_(text) {
  return String(text || '').replace(
    /<\/details[\t\n\f\r ]*>/gi,
    '&lt;/details&gt;'
  )
}

function formatInlineCodeSpan_(raw) {
  const safe = escapeDetailsTag_(raw).replace(/\r?\n/g, ' ')
  let fence = '`'
  while (safe.indexOf(fence) !== -1) {
    fence += '`'
  }
  const pad = safe.startsWith('`') || safe.endsWith('`') ? ' ' : ''
  return fence + pad + safe + pad + fence
}

function isDomainFolderUnderConfiguredRoot_(folder, config, driveApp, options) {
  if (!config?.driveRootFolderId && !config?.driveRootFolderName) {
    return true
  }
  const gp = getImmediateParentFolder_(folder)
  if (!gp) return false
  if (driveApp) {
    const rootFolder = resolveConfiguredRootFolder_(config, driveApp, options)
    if (
      rootFolder &&
      typeof gp.getId === 'function' &&
      typeof rootFolder.getId === 'function'
    ) {
      return gp.getId() === rootFolder.getId()
    }
  }
  if (config?.driveRootFolderName && typeof gp.getName === 'function') {
    return gp.getName() === config.driveRootFolderName
  }
  return false
}

function checkParentChainForCanonical_(
  parents,
  depth,
  names,
  memo,
  config,
  driveApp,
  options
) {
  while (parents && parents.hasNext()) {
    if (
      isCanonicalDomainOrAncestor_(
        parents.next(),
        depth,
        names,
        memo,
        config,
        driveApp,
        options
      )
    ) {
      return true
    }
  }
  return false
}

function isCanonicalDomainOrAncestor_(
  folder,
  depth,
  names,
  memo,
  config,
  driveApp,
  options
) {
  if (!folder || depth > 10) return false
  const id = typeof folder.getId === 'function' ? folder.getId() : ''
  if (id && Object.prototype.hasOwnProperty.call(memo, id)) return memo[id]
  const folderName =
    typeof folder.getName === 'function' ? folder.getName() : ''
  const direct =
    Boolean(folderName) &&
    names.indexOf(folderName) !== -1 &&
    isDomainFolderUnderConfiguredRoot_(folder, config, driveApp, options)
  const nextParents =
    typeof folder.getParents === 'function' ? folder.getParents() : null
  const result =
    direct ||
    checkParentChainForCanonical_(
      nextParents,
      depth + 1,
      names,
      memo,
      config,
      driveApp,
      options
    )
  if (id) memo[id] = result
  return result
}

/**
 * True when the file sits (at any depth) under a folder named after a
 * canonical domain of the active domain profile (domain-profiles.gs) beneath
 * any configured root, so only that profile's filing tree is ingested.
 * @param {object} file - Drive file
 * @param {string[]} canonicalNames - Canonical domain folder names
 * @param {object} [cache] - Per-run map of folderId -> boolean
 * @param {object} [config] - Optional config with driveRootFolderId / driveRootFolderName
 * @param {object} [driveApp] - Optional DriveApp reference
 * @param {object} [options] - Optional `{ rethrow: boolean }`
 * @returns {boolean}
 */
function isInCanonicalFolderTree_(
  file,
  canonicalNames,
  cache,
  config,
  driveApp,
  options
) {
  if (!file || typeof file.getParents !== 'function') return false
  const memo = cache || {}
  const names = canonicalNames || []
  try {
    return checkParentChainForCanonical_(
      file.getParents(),
      0,
      names,
      memo,
      config,
      driveApp,
      options
    )
  } catch (e) {
    if (options?.rethrow) throw e
    console.warn(
      '[isInCanonicalFolderTree_] Could not read parents: ' + e.message
    )
  }
  return false
}

/**
 * Formats a Drive ingestion entry as Markdown with document metadata and summary.
 * @param {string} dateStr - ISO date string
 * @param {string} title - Document title
 * @param {string} driveUrl - Drive file URL
 * @param {string} summaryText - AI-generated summary
 * @param {string[]} tagsList - Array of classification tags
 * @param {string[]} peopleList - Array of people mentioned in document
 * @param {string|null} accountEmail - Email account that processed the file
 * @param {string} [fileId] - Drive file ID; adds an idempotency marker
 * @returns {string} Formatted markdown entry
 */
function formatDriveIngestionEntry(
  dateStr,
  title,
  driveUrl,
  summaryText,
  tagsList,
  peopleList,
  accountEmail,
  fileId
) {
  const escapedTitle = escapeDetailsTag_(title || '')
    .replaceAll('\\', '\\\\')
    .replaceAll('[', String.raw`\[`)
    .replaceAll(']', String.raw`\]`)
  let entry =
    '\n### ' + dateStr + ' — [' + escapedTitle + '](' + driveUrl + ')\n'
  if (accountEmail) {
    entry += '- **Account**: ' + accountEmail + '\n'
  }
  const people = Array.isArray(peopleList) ? peopleList : []
  if (people.length > 0) {
    entry +=
      '- **People**: ' +
      people.map((p) => escapeDetailsTag_(p)).join(', ') +
      '\n'
  }
  const tags = Array.isArray(tagsList) ? tagsList : []
  if (tags.length > 0) {
    entry +=
      '- **Tags**: ' +
      tags.map((t) => formatInlineCodeSpan_(t)).join(', ') +
      '\n'
  }
  if (summaryText) {
    entry +=
      '- **Summary**:\n' +
      escapeDetailsTag_(summaryText)
        .trim()
        .split(/\r?\n/)
        .map((l) => '  > ' + l)
        .join('\n') +
      '\n'
  }
  if (fileId) {
    entry +=
      '<!-- source: drive file=' + sanitizeHtmlCommentPayload(fileId) + ' -->\n'
  }
  return entry
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    processDriveFilesWithAiIngester: processDriveFilesWithAiIngester,
    setupFifteenMinuteDriveTrigger: setupFifteenMinuteDriveTrigger,
    stopAllDriveTriggers: stopAllDriveTriggers,
    sanitizeDriveSegment: sanitizeDriveSegment,
    setDriveApiPropertiesSafe_: setDriveApiPropertiesSafe_,
    getFolderPathForFile: getFolderPathForFile,
    isExcludedDriveFile: isExcludedDriveFile,
    resolveConfiguredRootFolder_: resolveConfiguredRootFolder_,
    resolveConfiguredInboxFolder_: resolveConfiguredInboxFolder_,
    isFileDirectlyInConfiguredRoot_: isFileDirectlyInConfiguredRoot_,
    isFileDirectlyInConfiguredInbox_: isFileDirectlyInConfiguredInbox_,
    getDirectCanonicalDomainParent_: getDirectCanonicalDomainParent_,
    isOoxmlMime_: isOoxmlMime_,
    isEligibleDocumentMime_: isEligibleDocumentMime_,
    isBinaryCorruptCheckMime_: isBinaryCorruptCheckMime_,
    buildEligibleMimeQuery_: buildEligibleMimeQuery_,
    extractOoxmlText_: extractOoxmlText_,
    extractFileContentText: extractFileContentText,
    trashZeroByteCorruptBinary_: trashZeroByteCorruptBinary_,
    trashIfBrokenShortcut_: trashIfBrokenShortcut_,
    trashIfExactMd5DuplicateInFolder_: trashIfExactMd5DuplicateInFolder_,
    stripSyncConflictSuffix_: stripSyncConflictSuffix_,
    hasReservedOrConflictName_: hasReservedOrConflictName_,
    isOpaqueStem_: isOpaqueStem_,
    isIsoCanonicalBinaryName_: isIsoCanonicalBinaryName_,
    isAlreadyCanonicalDriveFilename_: isAlreadyCanonicalDriveFilename_,
    findAutoFileDestinationId_: findAutoFileDestinationId_,
    resolveTargetDomainForFiling_: resolveTargetDomainForFiling_,
    reconcileMetadataWithDirectDomain_: reconcileMetadataWithDirectDomain_,
    normalizeManualCanonicalFileInPlace_: normalizeManualCanonicalFileInPlace_,
    buildGeminiInlinePart_: buildGeminiInlinePart_,
    analyzeDocumentWithAi: analyzeDocumentWithAi,
    buildGeminiResponseSchema_: buildGeminiResponseSchema_,
    isSchemaEnforcedModel_: isSchemaEnforcedModel_,
    applyDualLayerTagsToDriveFile: applyDualLayerTagsToDriveFile,
    resolveIngesterSubfolderName: resolveIngesterSubfolderName,
    formatInboxCanonicalFilename: formatInboxCanonicalFilename,
    autoFileInboxItem: autoFileInboxItem,
    extractJsonSubstring: extractJsonSubstring,
    parseRetryDelayMs: parseRetryDelayMs,
    getNotePathForDomain: getNotePathForDomain,
    formatDriveIngestionEntry: formatDriveIngestionEntry,
    readPendingTaggingMap_: readPendingTaggingMap_,
    writePendingTaggingMap_: writePendingTaggingMap_,
    recordPendingTagging_: recordPendingTagging_,
    clearPendingTagging_: clearPendingTagging_,
    executeDriveFilingOrInPlaceRename_: executeDriveFilingOrInPlaceRename_,
    completeFileFilingAndTagging_: completeFileFilingAndTagging_,
    processPendingTagging_: processPendingTagging_,
    profileMarkerKey_: profileMarkerKey_,
    detectProfileSwitch_: detectProfileSwitch_,
    applyProfileSwitchDryRun_: applyProfileSwitchDryRun_,
    recordAppliedProfile_: recordAppliedProfile_,
    resumeQuarantinedPendingTagging: resumeQuarantinedPendingTagging,
    resumeQuarantinedDriveTagging: resumeQuarantinedDriveTagging,
    normalizeIngestionMetadata_: normalizeIngestionMetadata_,
    noteLogShardSuffix_: noteLogShardSuffix_,
    isInCanonicalFolderTree_: isInCanonicalFolderTree_,
    // Read-only (frozen deep-copy) table exports for the household golden
    // snapshot oracle (#730); mutating them cannot affect resolver behaviour.
    // These are intentionally using the default household profile for golden
    // snapshot verification; tests can use getReconciliationTables_ to get
    // tables for other profiles if needed.
    INGESTER_SUBLABEL_FOLDER_MAP: deepFreezeGas_(
      getDomainProfileRegistry_().getDomainProfileSubLabelFolderMap(
        getActiveDomainProfile_()
      )
    ),
    DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_: deepFreezeGas_(
      getDomainProfileRegistry_().getDomainProfileCompatiblePrefixes(
        getActiveDomainProfile_()
      )
    ),
    DOMAIN_DEFAULT_SUBLABEL_: deepFreezeGas_(
      getDomainProfileRegistry_().getDomainProfileDefaultSubLabels(
        getActiveDomainProfile_()
      )
    ),
    // Factory function to get reconciliation tables for any profile, respecting config
    getReconciliationTables_: function (config) {
      const selectedProfile = resolveConfigDomainProfile_(config)
      if (!selectedProfile) {
        console.error(
          '[getReconciliationTables_] No valid profile found; cannot resolve reconciliation tables'
        )
        return {
          INGESTER_SUBLABEL_FOLDER_MAP: {},
          DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_: {},
          DOMAIN_DEFAULT_SUBLABEL_: {},
        }
      }
      const registry = getDomainProfileRegistry_()
      return {
        INGESTER_SUBLABEL_FOLDER_MAP:
          registry.getDomainProfileSubLabelFolderMap(selectedProfile) || {},
        DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_:
          registry.getDomainProfileCompatiblePrefixes(selectedProfile) || {},
        DOMAIN_DEFAULT_SUBLABEL_:
          registry.getDomainProfileDefaultSubLabels(selectedProfile) || {},
      }
    },
  }
}
