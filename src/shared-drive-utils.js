/**
 * Shared utility functions for Drive AI tagging and filing across multiple Google Apps Script projects.
 * These functions are reused by both drive-ai-ingester and gmail-ai-classifier to avoid code duplication.
 */

/**
 * Strips OneDrive/Windows/HBS3-reserved characters and normalizes whitespace.
 * @param {string} rawText - Input filename or segment
 * @param {number} [maxLen=90] - Max length (<= 0 disables truncation)
 * @returns {string} Sanitized OneDrive-safe segment
 */
function sanitizeDriveSegment(rawText, maxLen) {
  if (rawText === null || rawText === undefined) return ''
  let cleaned = String(rawText)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|$…]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')

  const limit = maxLen === undefined ? 90 : maxLen
  if (limit > 0 && cleaned.length > limit) {
    const sliced = cleaned.slice(0, limit).trim()
    const lastSpace = sliced.lastIndexOf(' ')
    cleaned = (lastSpace > limit * 0.5 ? sliced.slice(0, lastSpace) : sliced)
      .trim()
      .replace(/[.\s-]+$/g, '')
  }
  return cleaned
}

/**
 * Truncates a string to a maximum byte length (UTF-8 encoded).
 * @param {string} str - Input string
 * @param {number} maxBytes - Maximum byte count
 * @returns {string} Truncated string
 */
function truncateUtf8ByBytes_(str, maxBytes) {
  let s = String(str || '')
  const byteLen = (v) =>
    encodeURIComponent(v).replace(/%[A-F\d]{2}/gi, 'U').length
  while (s.length > 0 && byteLen(s) > maxBytes) {
    s = s.slice(0, -1)
  }
  return s
}

/**
 * Persists custom key/value properties via Drive API v3 (`Drive.Files.update`),
 * respecting Drive's 120-byte UTF-8 per-pair limit and swallowing API errors safely.
 *
 * @param {string} fileId - Drive file ID
 * @param {Object} props - Key/value map
 * @param {Object} [services] - Optional `{ Drive }`
 * @returns {boolean} True if persisted
 */
function setDriveApiPropertiesSafe_(fileId, props, services) {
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
    const k = truncateUtf8ByBytes_(String(keys[i]).trim(), 40)
    if (!k) continue
    const kBytes = encodeURIComponent(k).replace(/%[A-F\d]{2}/gi, 'U').length
    const maxValBytes = Math.max(0, 120 - kBytes)
    const v = truncateUtf8ByBytes_(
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
      '[setDriveApiPropertiesSafe_] Could not set Drive properties on ' +
        fileId +
        ': ' +
        err.message
    )
    return false
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    sanitizeDriveSegment,
    truncateUtf8ByBytes_,
    setDriveApiPropertiesSafe_,
  }
}
