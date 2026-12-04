const crypto = require('node:crypto')

/**
 * getCleanBody - logic ported from GAS for local testing
 */
function getCleanBody(text) {
  if (!text) return ''

  const headerPatterns = [
    /^[ \t ]*On[ \t ].+(?<=[ \t ])wrote:/m,
    /^[ \t ]*From:[ \t ].+(?<=[ \t ])Sent:[ \t ]+/m,
    /^[ \t ]*_{10,}[ \t ]*$/m,
    /confidentiality notice/im,
  ]

  let splitIndex = -1
  headerPatterns.forEach((pattern) => {
    const match = text.match(pattern)
    if (match) {
      // Prefer splitting at the start of the line containing the match
      const nlIndex = text.lastIndexOf('\n', match.index)
      const lineStart = nlIndex === -1 ? 0 : nlIndex + 1
      if (splitIndex === -1 || lineStart < splitIndex) {
        splitIndex = lineStart
      }
    }
  })

  const workingText = splitIndex !== -1 ? text.substring(0, splitIndex) : text
  const lines = workingText.split('\n')
  const cleanLines = lines.filter((line) => {
    const trimmed = line.trim()
    return !(trimmed.startsWith('>') || trimmed.startsWith('<'))
  })

  // Join lines and normalize line breaks: collapse 3+ consecutive newlines to 2
  // This preserves intentional paragraph spacing while preventing excessive blank lines in Google Docs
  let result = cleanLines.join('\n').trim()
  result = result.replace(/\n{3,}/g, '\n\n')

  return result
}

/**
 * getFileHash - compute SHA-256 hex digest of a "blob" (Buffer or object with getBytes())
 */
function getFileHash(blob) {
  let bytes
  if (Buffer.isBuffer(blob)) {
    bytes = blob
  } else if (blob && typeof blob.getBytes === 'function') {
    bytes = Buffer.from(blob.getBytes())
  } else if (blob?.bytes) {
    bytes = Buffer.from(blob.bytes)
  } else {
    throw new TypeError('Unsupported blob type')
  }

  const hash = crypto.createHash('sha256').update(bytes).digest('hex')
  return hash
}

/**
 * Strips leading/trailing dots, hyphens, and whitespace in O(n) time without
 * backtracking regular expressions.
 *
 * @param {*} str - Input text
 * @returns {string} Trimmed string
 */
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
  const noCtrl = String(rawText)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|$…]/g, ' ')
    .replace(/\s+/g, ' ')
  let cleaned = trimEdgePunctuation(noCtrl)
  const limit = maxLen === undefined ? 90 : maxLen
  if (limit > 0 && cleaned.length > limit) {
    const sliced = cleaned.slice(0, limit).trim()
    const lastSpace = sliced.lastIndexOf(' ')
    cleaned = trimEdgePunctuation(
      lastSpace > limit * 0.5 ? sliced.slice(0, lastSpace) : sliced
    )
  }
  return cleaned
}

function truncateUtf8ByBytes(str, maxBytes) {
  let s = String(str)
  const byteLen = (v) =>
    encodeURIComponent(v).replace(/%[A-F\d]{2}/gi, 'U').length
  const chars = Array.from(s)
  while (chars.length > 0 && byteLen(chars.join('')) > maxBytes) {
    chars.pop()
  }
  return chars.join('')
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
  const cleanProps = {}
  const keys = Object.keys(props).slice(0, 30)
  for (let i = 0; i < keys.length; i++) {
    const k = truncateUtf8ByBytes(String(keys[i]).trim(), 40)
    if (!k) continue
    const kBytes = encodeURIComponent(k).replace(/%[A-F\d]{2}/gi, 'U').length
    const maxValBytes = Math.max(0, 120 - kBytes)
    const v = truncateUtf8ByBytes(
      String(props[keys[i]] || '').trim(),
      maxValBytes
    )
    if (v) cleanProps[k] = v
  }
  if (Object.keys(cleanProps).length === 0) return false
  try {
    driveApi.Files.update({ properties: cleanProps }, fileId)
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
 * @returns {string} Non-colliding filename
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
  return desiredName
}

module.exports = {
  getCleanBody,
  getFileHash,
  trimEdgePunctuation,
  sanitizeDriveSegment,
  truncateUtf8ByBytes,
  setDriveApiPropertiesSafe,
  matchCustomSublabelFolderMap,
  nextVersionedDriveFilename,
}
