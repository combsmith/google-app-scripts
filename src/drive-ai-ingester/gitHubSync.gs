/**
 * GitHub REST API Sync Helper for Google Apps Script.
 * Performs atomic GET -> PUT markdown updates with 404 auto-initialization.
 */

// Import shared Rule 6 helpers when running under Jest
var sharedHelpers_ = (() => {
  if (typeof module !== 'undefined' && module.exports) {
    return require('../gas-utils.js')
  }
  return {}
})()

// Use shared helpers if available (Jest), otherwise use inline fallbacks
var assertClean_ =
  sharedHelpers_.assertClean_ ||
  (function () {
    var patterns = [
      [/\S \? \S/, "' ? ' between words (was an em dash or a · separator)"],
      [/\?\?/, "'??' (was a multi-codepoint emoji)"],
      [/[A-Za-z]\?[A-Za-z]/, "'?' inside a word (was a curly apostrophe)"],
      [/�/, 'U+FFFD replacement character'],
    ]
    return function (text, what) {
      if (!text) return
      var stripped = String(text).replace(/https?:\/\/\S+/g, '')
      for (var i = 0; i < patterns.length; i++) {
        if (patterns[i][0].test(stripped)) {
          throw new Error(
            'Rule 6: refusing to write ' + what + ' — ' + patterns[i][1]
          )
        }
      }
    }
  })()

var assertNoAsciiReplacement_ =
  sharedHelpers_.assertNoAsciiReplacement_ ||
  (function () {
    return function (source, rendered) {
      if (!source || !rendered) return
      if (rendered.indexOf('?') === -1) return
      var lost = []
      for (var i = 0; i < source.length; i++) {
        var c = source.charAt(i)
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
          'Rule 6: refusing to write text that flattened non-ASCII to "?": ' +
            lost.join(' ') +
            ' — encode as UTF-8, not ASCII.'
        )
      }
    }
  })()

/** Returns the `<!-- source: ... -->` idempotency marker in an entry, or ''. */
function extractEntrySourceMarker_(entryMd) {
  var text = String(entryMd || '')
  var start = text.indexOf('<!-- source: ')
  if (start === -1) return ''
  var end = text.indexOf(' -->', start + 13)
  if (end === -1) return ''
  var nl = text.indexOf('\n', start)
  if (nl !== -1 && nl < end) return ''
  return text.slice(start, end + 4)
}

/**
 * Commits an appended markdown entry to GitHub with automatic retry on version
 * conflicts (HTTP 409). Each attempt re-runs the full GET -> merge -> PUT
 * sequence so a stale SHA is refreshed before retrying, preventing a concurrent
 * Gmail/Drive commit from permanently dropping this Drive entry.
 */
function appendMarkdownEntryToGitHubRepo(
  filePath,
  entryContent,
  commitMessage
) {
  var config = getDriveIngesterConfig()
  if (
    !config.githubToken ||
    !config.githubRepoOwner ||
    !config.githubRepoName
  ) {
    console.warn(
      '[gitHubSync] GitHub sync configuration incomplete (GITHUB_PAT, GITHUB_REPO_OWNER, or GITHUB_REPO_NAME missing). Skipping GitHub sync.'
    )
    return false
  }

  var maxRetries = 3
  for (var attempt = 1; attempt <= maxRetries; attempt++) {
    var result = executeGitHubCommit(
      filePath,
      entryContent,
      commitMessage,
      config
    )
    if (result === true || result === 'IDEMPOTENT_SKIP') {
      return true
    }
    if (result === 'FILE_TOO_LARGE') {
      break
    }
    if (attempt < maxRetries) {
      console.log(
        '[gitHubSync] Retry attempt ' +
          attempt +
          ' of ' +
          maxRetries +
          ' for ' +
          filePath
      )
      Utilities.sleep(1000 * attempt)
    }
  }

  console.error(
    '[gitHubSync] Failed to commit entry to GitHub after ' +
      maxRetries +
      ' attempts: ' +
      filePath
  )
  return false
}

/**
 * Runs a single GET -> merge -> PUT commit cycle. Returns true on success,
 * 'IDEMPOTENT_SKIP' when the entry already exists, or false on any failure
 * (including HTTP 409, which the caller retries with a refreshed SHA).
 */
function executeGitHubCommit(filePath, entryContent, commitMessage, config) {
  var repoOwner = config.githubRepoOwner
  var repoName = config.githubRepoName
  if (!repoOwner || !repoName) {
    console.error(
      '[gitHubSync] Missing repository owner or repository name. Skipping commit.'
    )
    return false
  }
  var url =
    'https://api.github.com/repos/' +
    repoOwner +
    '/' +
    repoName +
    '/contents/' +
    filePath

  var headers = {
    Authorization: 'token ' + config.githubToken,
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'GoogleAppsScript-DriveIngester',
  }

  try {
    var getResponse = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: headers,
      muteHttpExceptions: true,
    })

    var existingContent = ''
    var sha = null
    var statusCode = getResponse.getResponseCode()

    if (statusCode === 200) {
      var fileData = JSON.parse(getResponse.getContentText())
      if (fileData.encoding === 'none' || !fileData.content) {
        console.error(
          '[gitHubSync] File exceeds 1MB (encoding: none), skipping commit to prevent note truncation: ' +
            filePath
        )
        return 'FILE_TOO_LARGE'
      }
      sha = fileData.sha
      // GitHub returns Base64 wrapped in newlines every 60 chars; strip them
      // before decoding since some decoders reject embedded whitespace.
      var decodedBytes = Utilities.base64Decode(
        (fileData.content || '').replace(/[\r\n]/g, '')
      )
      existingContent = Utilities.newBlob(decodedBytes).getDataAsString()

      // Idempotency: entries with a source marker are keyed on the source file;
      // otherwise skip when this exact entry is already present.
      var marker = extractEntrySourceMarker_(entryContent)
      var alreadyPresent = marker
        ? existingContent.indexOf(marker) !== -1
        : existingContent.indexOf(entryContent.trim()) !== -1
      if (alreadyPresent) {
        console.log(
          '[gitHubSync] Idempotent Skip: Entry already exists in ' + filePath
        )
        return 'IDEMPOTENT_SKIP'
      }
    } else if (statusCode === 404) {
      var parts = String(filePath || '')
        .split('/')
        .filter(Boolean)
      var rawTopic = parts.length > 0 ? parts[0] : 'Ingested Records'
      var shardName =
        parts.length > 1
          ? parts[parts.length - 1].replace(/\.[^.]+$/, '')
          : 'index'
      var title =
        shardName && shardName !== 'index'
          ? rawTopic + ' — ' + shardName
          : rawTopic
      existingContent =
        '---\ntitle: ' +
        title +
        '\ncreated: ' +
        Utilities.formatDate(new Date(), 'GMT', 'yyyy-MM-dd') +
        '\nnotebook: self-private\nsection: activity\n---\n\n' +
        '# ' +
        title +
        '\n\n## 3. Ingested Activity Logs\n<details open><summary><b>Activity Logs</b></summary>\n</details>\n'
    } else {
      console.error(
        '[gitHubSync] GitHub GET HTTP ' +
          statusCode +
          ': ' +
          getResponse.getContentText()
      )
      return false
    }

    var updatedContent = insertEntryIntoLogSection(
      existingContent,
      entryContent
    )

    // Rule 6 Guard: refuse to commit an entry that already shows U+FFFD mojibake.
    assertClean_(entryContent, 'new entry for ' + filePath)

    var encodedContent = Utilities.base64Encode(
      Utilities.newBlob(updatedContent).getBytes()
    )

    // Validate the actual Base64 round trip: decode what we are about to PUT and
    // confirm no non-ASCII character was flattened to '?' at the payload boundary.
    var renderedContent = Utilities.newBlob(
      Utilities.base64Decode(encodedContent)
    ).getDataAsString()
    assertNoAsciiReplacement_(updatedContent, renderedContent)

    var payload = {
      message: commitMessage,
      content: encodedContent,
    }
    if (sha) {
      payload.sha = sha
    }

    var putResponse = UrlFetchApp.fetch(url, {
      method: 'put',
      headers: headers,
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    })

    var putStatus = putResponse.getResponseCode()
    if (putStatus === 200 || putStatus === 201) {
      console.log(
        '[gitHubSync] Successfully committed Markdown update to GitHub: ' +
          filePath
      )
      return true
    } else if (putStatus === 409) {
      console.warn(
        '[gitHubSync] SHA collision (HTTP 409) on file, will retry: ' + filePath
      )
      return false
    } else {
      console.error(
        '[gitHubSync] GitHub PUT HTTP ' +
          putStatus +
          ': ' +
          putResponse.getContentText()
      )
    }
  } catch (err) {
    console.error('[gitHubSync] Exception syncing to GitHub: ' + err.message)
  }
  return false
}

function insertEntryIntoLogSection(fullContent, newEntry) {
  if (!fullContent && !newEntry) return ''
  if (!fullContent) return String(newEntry)
  if (!newEntry) return String(fullContent)

  var section3Marker = '## 3. Ingested Activity'
  var section3Index = fullContent.indexOf(section3Marker)
  var detailsMarker = '</details>'
  var lastDetailsIndex =
    section3Index !== -1 ? fullContent.lastIndexOf(detailsMarker) : -1
  var detailsIndex = lastDetailsIndex >= section3Index ? lastDetailsIndex : -1

  if (detailsIndex !== -1) {
    return (
      fullContent.substring(0, detailsIndex) +
      newEntry +
      '\n' +
      fullContent.substring(detailsIndex)
    )
  }

  return fullContent + '\n' + newEntry
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    appendMarkdownEntryToGitHubRepo: appendMarkdownEntryToGitHubRepo,
    executeGitHubCommit: executeGitHubCommit,
    insertEntryIntoLogSection: insertEntryIntoLogSection,
    extractEntrySourceMarker_: extractEntrySourceMarker_,
    assertClean_: assertClean_,
    assertNoAsciiReplacement_: assertNoAsciiReplacement_,
  }
}
