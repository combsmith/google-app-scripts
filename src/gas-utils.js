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
 * Removes lone UTF-16 surrogates while preserving valid surrogate pairs (such as emoji).
 *
 * @param {*} str - Input value
 * @returns {string} Valid UTF-16 string
 */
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

module.exports = {
  getCleanBody,
  getFileHash,
  trimEdgePunctuation,
  stripLoneSurrogates,
  utf8ByteLength,
  sanitizeDriveSegment,
  truncateUtf8ByBytes,
  setDriveApiPropertiesSafe,
  matchCustomSublabelFolderMap,
  nextVersionedDriveFilename,
}

/**
 * Computes the log-shard suffix (`YYYY-Q<n>` or `YYYY-MM`) for an entry date,
 * or `''` when the date cannot be parsed.
 *
 * @param {string|Date} entryDate - `yyyy-MM-dd` string or Date object
 * @param {string} mode - `'quarterly'` or `'monthly'`
 * @returns {string} Shard suffix or empty string
 */
function resolveNoteLogShardSuffix(entryDate, mode) {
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
  if (mode === 'monthly') {
    return year + '-' + String(month).padStart(2, '0')
  }
  return year + '-Q' + Math.ceil(month / 3)
}

/**
 * Strips HTML comment delimiter sequences iteratively using literal string
 * replacement (no regular expressions) so untrusted strings cannot break out
 * of a metadata HTML comment.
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
 * GitHub sync Rule 6 patterns — detect and refuse mojibake in new entries
 */
const RULE6_PATTERNS = [
  [/\S \? \S/, "' ? ' between words (was an em dash or a · separator)"],
  [/\?\?/, "'??' (was a multi-codepoint emoji)"],
  [/[A-Za-z]\?[A-Za-z]/, "'?' inside a word (was a curly apostrophe)"],
  [/\uFFFD/, 'U+FFFD replacement character'],
]

/**
 * Refuse to write an entry that already shows mojibake.
 * Strips URLs before testing to avoid false positives on URL query params.
 */
function assertClean_(text, what) {
  if (!text) return
  const stripped = String(text).replace(/https?:\/\/\S+/g, '')
  for (let i = 0; i < RULE6_PATTERNS.length; i++) {
    if (RULE6_PATTERNS[i][0].test(stripped)) {
      throw new Error(
        `Rule 6: refusing to write ${what} — ${RULE6_PATTERNS[i][1]}`
      )
    }
  }
}

/**
 * Refuse to write when a non-ASCII char in the source text became '?' on the way out.
 */
function assertNoAsciiReplacement_(source, rendered) {
  if (!source || !rendered) return
  if (rendered.indexOf('?') === -1) return
  const lost = []
  for (let i = 0; i < source.length; i++) {
    const c = source.charAt(i)
    if (
      c.charCodeAt(0) > 127 &&
      rendered.indexOf(c) === -1 &&
      lost.indexOf(c) === -1
    ) {
      lost.push(c)
    }
  }
  if (lost.length) {
    throw new Error(
      `Rule 6: refusing to write text that flattened non-ASCII to "?": ${lost.join(' ')} — encode as UTF-8, not ASCII.`
    )
  }
}

/**
 * Recursively deep-freezes an object and all nested objects/arrays to prevent mutation.
 *
 * @param {*} obj - Value to freeze
 * @returns {*} The frozen object
 */
function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj
  }
  Object.freeze(obj)
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      deepFreeze(obj[key])
    }
  }
  return obj
}

module.exports = {
  getCleanBody,
  getFileHash,
  trimEdgePunctuation,
  stripLoneSurrogates,
  utf8ByteLength,
  sanitizeDriveSegment,
  truncateUtf8ByBytes,
  setDriveApiPropertiesSafe,
  matchCustomSublabelFolderMap,
  nextVersionedDriveFilename,
  resolveNoteLogShardSuffix,
  sanitizeHtmlCommentPayload,
  RULE6_PATTERNS,
  assertClean_,
  assertNoAsciiReplacement_,
  deepFreeze,
}
