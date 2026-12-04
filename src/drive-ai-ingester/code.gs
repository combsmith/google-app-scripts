/**
 * Main entry point for Google Drive AI Ingestion & Dual-Layer Auto-Tagging Engine.
 * PROD RUNTIME: Runs autonomously 24/7 in Google Apps Script via 15-minute Cloud Trigger.
 * Continuously iterates page-by-page over ALL non-media files across the ENTIRE Google Drive.
 */

var DRIVE_AI_INGESTER_VERSION = 'v2.0.0-drive-continuous'

function processDriveFilesWithAiIngester() {
  console.log(
    '[processDriveFilesWithAiIngester] Engine Version: ' +
      DRIVE_AI_INGESTER_VERSION
  )
  console.log(
    '[processDriveFilesWithAiIngester] Starting continuous AI tagging & 00_Inbox auto-filing across Google Drive...'
  )
  var config = getDriveIngesterConfig()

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

  // Injected services for extracted functions
  var services = {
    DocumentApp: typeof DocumentApp !== 'undefined' ? DocumentApp : null,
    MimeType: MimeType,
    UrlFetchApp: UrlFetchApp,
    Utilities: Utilities,
    DriveApp: typeof DriveApp !== 'undefined' ? DriveApp : null,
    Drive: typeof Drive !== 'undefined' ? Drive : null,
  }

  try {
    console.log(
      '[processDriveFilesWithAiIngester] Searching non-trashed document files across Drive...'
    )
    var query =
      "trashed = false and (mimeType = 'application/vnd.google-apps.document' or mimeType = 'application/pdf' or mimeType = 'text/plain' or mimeType = 'image/jpeg' or mimeType = 'image/png')"
    var props = PropertiesService.getScriptProperties()
    var continuationToken = props.getProperty(
      'DRIVE_INGESTER_CONTINUATION_TOKEN'
    )
    var files = null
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
      processedCount < MAX_FILES_PER_RUN &&
      inspectedCount < MAX_INSPECTED_PER_RUN
    ) {
      var file = files.next()
      inspectedCount++

      try {
        var description = ''
        try {
          description = file.getDescription() || ''
        } catch (e) {}

        var isIndexed = description.indexOf('[AI_INDEXED]') !== -1
        var mime = file.getMimeType()

        // 1. Skip if already tagged & indexed
        if (isIndexed) {
          continue
        }

        // 2. Skip files residing in excluded backup/archive/system folders
        if (isExcludedDriveFile(file, config)) {
          continue
        }

        // 3. Filter to eligible document & image MIME types
        var isDocument =
          mime === MimeType.GOOGLE_DOCS ||
          mime === MimeType.PLAIN_TEXT ||
          mime === 'application/pdf' ||
          mime === 'image/jpeg' ||
          mime === 'image/png'

        if (!isDocument) {
          continue
        }

        var folderPathParts = getFolderPathForFile(file)
        var folderPath = folderPathParts.join('/')

        console.log(
          '[processDriveFilesWithAiIngester] Tagging document (' +
            (processedCount + 1) +
            '/' +
            MAX_FILES_PER_RUN +
            '): "' +
            file.getName() +
            '" (' +
            mime +
            ') [' +
            (folderPath || 'root') +
            ']'
        )

        var fileText = extractFileContentText(file, services)
        var aiServices = Object.assign({}, services, {
          file: file,
          folderPath: folderPath,
        })
        var metadata = analyzeDocumentWithAi(
          file.getName(),
          fileText,
          config,
          aiServices
        )

        if (metadata) {
          var originalNameBeforeMove = file.getName()
          var allowedDomains = Array.isArray(config.canonicalDomains)
            ? config.canonicalDomains
            : []
          var rawDomain = metadata.canonicalDomain || ''
          var targetDomain =
            allowedDomains.indexOf(rawDomain) !== -1
              ? rawDomain
              : allowedDomains[0] || '01_Household'

          var isInboxFile =
            typeof file.getParents === 'function' &&
            file.getParents().hasNext() &&
            file.getParents().next().getName() ===
              (config.inboxFolderName || '00_Inbox')
          var predictedSubfolder = isInboxFile
            ? resolveIngesterSubfolderName(
                targetDomain,
                metadata.subLabel,
                config
              )
            : ''
          var predictedTitle = isInboxFile
            ? formatInboxCanonicalFilename(
                originalNameBeforeMove,
                mime,
                metadata,
                file.getLastUpdated(),
                services
              )
            : metadata.title || originalNameBeforeMove

          // 4. Sync Executive Summary & Drive Link to GitHub self-private FIRST.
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
              config.noteLogSharding || 'quarterly'
            )
            if (notePath) {
              var entryMd = formatDriveIngestionEntry(
                docDateStr,
                predictedTitle,
                file.getUrl(),
                metadata.summary,
                metadata.tags,
                metadata.people,
                config.userAccountEmail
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
            continue
          }

          // 5. Auto-file if inside 00_Inbox (files in 01..07 remain in place)
          var filingResult = autoFileInboxItem(file, metadata, config, services)
          if (
            filingResult &&
            filingResult.moved &&
            filingResult.fileName !== originalNameBeforeMove
          ) {
            metadata.originalName = originalNameBeforeMove
          }

          // 6. Apply Native AI_INDEXED:v2 Metadata Tags (no Google Doc YAML injection).
          var tagged = applyDualLayerTagsToDriveFile(file, metadata, services)
          if (!tagged) {
            console.warn(
              '[processDriveFilesWithAiIngester] Tagging failed; leaving file for retry: ' +
                file.getName()
            )
            Utilities.sleep(2000)
            continue
          }

          console.log(
            '[processDriveFilesWithAiIngester] Successfully tagged & indexed file: ' +
              file.getName()
          )
          processedCount++
        }
      } catch (fileErr) {
        console.warn(
          '[processDriveFilesWithAiIngester] Failed processing file "' +
            file.getName() +
            '": ' +
            fileErr.message
        )
      }

      Utilities.sleep(2000)
    }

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

const INGESTER_SUBLABEL_FOLDER_MAP = {
  'household/general': 'Primary_House',
  'household/property': 'Primary_House',
  'household/primary-property': 'Primary_House',
  'household/home-maintenance': 'Maintenance',
  'household/maintenance': 'Maintenance',
  'household/utilities': 'Bills',
  'household/bills': 'Bills',
  'household/shop': 'Shop_Build',
  'household/travel': 'Primary_House',
  'household/reference': 'Reference_Library',
  'finance/banking': 'Banking',
  'finance/bills': 'Bills',
  'finance/taxes': 'Taxes',
  'finance/insurance': 'Insurance',
  'finance/eob': 'Insurance_EOBs',
  'finance/purchases': 'Purchases',
  'finance/legal': 'Legal_Court',
  'finance/charitable-donations': 'Taxes',
  'finance/estate-planning': 'Estate_Planning',
  'vehicles/general': 'Maintenance',
  'vehicles/maintenance': 'Maintenance',
  'vehicles/insurance': 'Insurance',
  'vehicles/fleet': 'Vehicle_Fleet',
  'vehicles/car-hunt': 'Car_Hunt',
  'family/general': 'Family_General',
  'family/medical': 'Medical_Records',
  'family/medical-student': 'Medical_Records',
  'family/eob': 'Insurance_EOBs',
  'family/school-student': 'Students',
  'family/kids': 'Students',
  'family/activities': 'Activities_Camps',
  'tech/alerts': 'System_Archives',
  'tech/cloud': 'System_Archives',
  'tech/backups': 'Device_Backups',
  'tech/hardware': 'Hardware_Licenses',
  'work/general': 'Career_Search',
  'work/career': 'Career_Search',
  'work/interviews': 'Career_Interviews',
  'work/employer': 'Employer',
  'work/expenses': 'Expenses_Admin',
  'community/nonprofit': 'Community_BOD',
  'community/volunteering': 'Volunteering',
  'projects/telemetry': 'Projects_Telemetry',
  'projects/business': 'Projects_Telemetry',
}

const DEFAULT_EXCLUDED_FOLDERS = [
  'Device_Backups',
  'Device-Backups',
  'NAS_Backups',
  'System_Archives',
  'Hardware_Licenses',
  'Tasker',
  'Historical_Archives',
]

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
  const excludedSet = new Set(
    excludedList.map((f) => String(f).trim().toLowerCase())
  )
  const pathParts = getFolderPathForFile(file)
  return pathParts.some((seg) => excludedSet.has(seg.trim().toLowerCase()))
}

/**
 * Extracts plain text content from a Drive file up to 3000 characters.
 * @param {object} file - Drive file object (injected, can be mocked in tests)
 * @param {object} services - Object with DocumentApp and MimeType references
 * @returns {string} Extracted text or filename fallback
 */
function extractFileContentText(file, services) {
  const { DocumentApp, MimeType } = services
  try {
    const mime = file.getMimeType()
    if (mime === MimeType.GOOGLE_DOCS) {
      return DocumentApp.openById(file.getId())
        .getBody()
        .getText()
        .substring(0, 3000)
    } else if (mime === MimeType.PLAIN_TEXT) {
      return file.getBlob().getDataAsString().substring(0, 3000)
    }
  } catch (e) {
    console.warn(
      '[extractFileContentText] Could not extract text from file ' +
        file.getName() +
        ': ' +
        e.message
    )
  }
  return file.getName()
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
  const isPdfOrImage = mime === 'application/pdf' || mime.startsWith('image/')
  if (!isPdfOrImage) return null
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
  const prompt =
    'Analyze this document and determine its canonical domain out of: ' +
    JSON.stringify(config.canonicalDomains) +
    '.\n\n' +
    'MANDATORY HYBRID TAG DECOMPOSITION RULE:\n' +
    "For every compound/hyphenated tag (e.g. 'smart-home', 'service-receipt', 'credit-card', 'cloud-server'), you MUST also include each individual word component ('smart', 'home', 'service', 'receipt', 'credit', 'card', 'cloud', 'server') in the tags array.\n\n" +
    'RULE 15 - SMALL BUSINESS, ARTISANAL CRAFT & HOBBY SALES:\n' +
    "Classify small business and artisanal craft vendor inventories, wholesale price lists, invoices, and sales receipts under '07_Community_NonProfit' (sub-label 'Projects/Business') or '02_Finance_Legal' (sub-label 'Finance/Purchases' if pure purchase receipt/invoice).\n\n" +
    'RULE 16 - TAX FORMS, CHARITABLE DONATIONS & COURT ORDERS:\n' +
    "Classify tax forms (1095-C, 1098, W2, tax returns), charitable donation receipts, court orders, and legal work orders under '02_Finance_Legal' (sub-labels 'Finance/Taxes', 'Finance/Charitable-Donations', or 'Finance/Legal').\n\n" +
    'RULE 18 - CAR RENTALS & TRAVEL RESERVATION CONFIRMATIONS:\n' +
    "Classify car rental agreements, Hertz/Avis/Enterprise check-ins, airline tickets, hotel reservations, and travel itineraries under '01_Household' (sub-label 'Household/Travel') or '03_Vehicles' (sub-label 'Vehicles/General').\n\n" +
    (folderPath ? 'FOLDER PATH: ' + folderPath + '\n' : '') +
    'DOCUMENT FILE NAME: ' +
    fileName +
    '\n' +
    'DOCUMENT TEXT SNIPPET: ' +
    fileText +
    '\n\n' +
    'Return JSON ONLY:\n' +
    '{\n' +
    '  "canonicalDomain": "01_Household",\n' +
    '  "subLabel": "Household/Travel",\n' +
    '  "title": "Short Concise Subject Title",\n' +
    '  "docDate": "YYYY-MM-DD or empty string if undated evergreen",\n' +
    '  "docKind": "record or evergreen",\n' +
    '  "people": ["Full Name 1", "Full Name 2"],\n' +
    '  "organization": ["Org / Institution Name"],\n' +
    '  "tags": ["compound-tag", "compound", "tag", "person-name", "person", "name"],\n' +
    '  "summary": "2 sentence executive summary of document contents."\n' +
    '}'

  const parts = [{ text: prompt }]
  const inlinePart = services?.file
    ? buildGeminiInlinePart_(services.file, services)
    : null
  if (inlinePart) {
    parts.push(inlinePart)
  }

  const payload = {
    contents: [{ parts: parts }],
  }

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
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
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
function applyDualLayerTagsToDriveFile(file, metadata, services) {
  const utils = services?.Utilities
  const tagsList = Array.isArray(metadata?.tags) ? metadata.tags : []
  const peopleList = Array.isArray(metadata?.people) ? metadata.people : []
  const orgList = Array.isArray(metadata?.organization)
    ? metadata.organization
    : []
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
      '[applyDualLayerTagsToDriveFile] Layer 1 failed; [AI_INDEXED] NOT persisted for ' +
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
  if (metadata?.originalName) {
    apiProps.ai_orig_name = String(metadata.originalName)
  }
  setDriveApiPropertiesSafe_(fileId, apiProps, services)

  return true
}

/**
 * Resolves the canonical subfolder inside a domain using `customSublabelFolderMap`,
 * built-in `INGESTER_SUBLABEL_FOLDER_MAP`, and domain defaults (never dynamically creating
 * arbitrary folders).
 *
 * @param {string} canonicalDomain - e.g. '02_Finance_Legal'
 * @param {string} [subLabel] - e.g. 'Finance/Taxes'
 * @param {object} [config] - Optional config with `customSublabelFolderMap`
 * @returns {string} Canonical subfolder name
 */
function resolveIngesterSubfolderName(canonicalDomain, subLabel, config) {
  if (subLabel && typeof subLabel === 'string') {
    const normalized = subLabel.trim().toLowerCase()
    const customMatch = matchCustomSublabelFolderMap(
      config?.customSublabelFolderMap,
      normalized
    )
    if (customMatch) {
      return customMatch
    }
    if (INGESTER_SUBLABEL_FOLDER_MAP[normalized]) {
      return INGESTER_SUBLABEL_FOLDER_MAP[normalized]
    }
  }

  const defaults = {
    '01_Household': 'Primary_House',
    '02_Finance_Legal': 'Banking',
    '03_Vehicles': 'Maintenance',
    '04_Family_Health': 'Medical_Records',
    '05_Tech_Infrastructure': 'System_Archives',
    '06_Work_Career': 'Career_Search',
    '07_Community_NonProfit': 'Community_BOD',
  }
  return defaults[canonicalDomain] || 'Primary_House'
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
  const dotIdx = !isNativeWorkspace ? raw.lastIndexOf('.') : -1
  const rawStem = dotIdx > 0 ? raw.slice(0, dotIdx) : raw
  const cleanExt =
    dotIdx > 0
      ? raw
          .slice(dotIdx)
          .toLowerCase()
          .replace(/[^.a-z0-9_-]/gi, '')
      : ''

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

  let finalDate = docDate
  if (!finalDate) {
    const dt =
      fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
        ? fallbackDate
        : new Date()
    const utils = services?.Utilities
    finalDate =
      utils && typeof utils.formatDate === 'function'
        ? utils.formatDate(dt, 'America/Chicago', 'yyyy-MM-dd')
        : dt.toISOString().slice(0, 10)
  }

  return finalDate + ' - ' + (org || 'Household') + ' - ' + title + cleanExt
}

function getOrCreateFolder_(parent, name) {
  const iter = parent.getFoldersByName(name)
  if (iter && typeof iter.hasNext === 'function' && iter.hasNext()) {
    return iter.next()
  }
  return parent.createFolder(name)
}

function resolveCollisionName_(destFolder, desiredName) {
  return nextVersionedDriveFilename(destFolder, desiredName)
}

/**
 * If a file sits directly inside `config.inboxFolderName` (`00_Inbox`), renames it to the
 * canonical format (with `(v2)` collision safety) and moves it to `<canonicalDomain>/<subfolder>`.
 * Files already inside `01`–`07` remain in place.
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
  const inboxName = config?.inboxFolderName || '00_Inbox'
  const parents =
    typeof file.getParents === 'function' ? file.getParents() : null
  const immediateParent =
    parents && typeof parents.hasNext === 'function' && parents.hasNext()
      ? parents.next()
      : null
  const parentName =
    immediateParent && typeof immediateParent.getName === 'function'
      ? immediateParent.getName()
      : ''
  if (parentName !== inboxName) {
    return { moved: false, reason: 'not-in-inbox' }
  }

  const allowedDomains = Array.isArray(config?.canonicalDomains)
    ? config.canonicalDomains
    : []
  const rawDomain = metadata?.canonicalDomain || ''
  const targetDomain =
    allowedDomains.indexOf(rawDomain) !== -1
      ? rawDomain
      : allowedDomains[0] || '01_Household'
  const targetSubfolder = resolveIngesterSubfolderName(
    targetDomain,
    metadata?.subLabel || '',
    config
  )

  let root = config?.driveRootFolderId
    ? driveApp.getFolderById(config.driveRootFolderId)
    : driveApp.getRootFolder()
  if (!config?.driveRootFolderId && config?.driveRootFolderName) {
    root = getOrCreateFolder_(root, config.driveRootFolderName)
  }
  const domainFolder = getOrCreateFolder_(root, targetDomain)
  const destFolder = getOrCreateFolder_(domainFolder, targetSubfolder)

  const desiredName = formatInboxCanonicalFilename(
    file.getName(),
    typeof file.getMimeType === 'function' ? file.getMimeType() : '',
    metadata,
    typeof file.getLastUpdated === 'function' ? file.getLastUpdated() : null,
    services
  )
  const finalName = resolveCollisionName_(destFolder, desiredName)
  if (finalName !== file.getName() && typeof file.setName === 'function') {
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
 * Maps canonical domain to GitHub notes file path (`<domain>/index.md` by default,
 * or `<domain>/activity/<YYYY>-Q<n>.md` when `shardingMode === 'quarterly'`).
 *
 * @param {string} domain - Canonical domain identifier (e.g., '01_Household')
 * @param {string} [_subLabel] - Sub-label for additional context
 * @param {string} [dateStr] - YYYY-MM-DD date string for quarterly sharding
 * @param {string} [shardingMode='index'] - 'quarterly' or 'index'
 * @returns {string|null} Path to markdown file or null if domain not found
 */
function getNotePathForDomain(domain, _subLabel, dateStr, shardingMode) {
  const map = {
    '01_Household': '01_Household/index.md',
    '02_Finance_Legal': '02_Finance_Legal/index.md',
    '03_Vehicles': '03_Vehicles/index.md',
    '04_Family_Health': '04_Family_Health/index.md',
    '05_Tech_Infrastructure': '05_Tech_Infrastructure/index.md',
    '06_Work_Career': '06_Work_Career/index.md',
    '07_Community_NonProfit': '07_Community_NonProfit/index.md',
  }
  const basePath = map[domain]
  if (!basePath) return null
  if (shardingMode === 'quarterly' && dateStr) {
    const m = String(dateStr)
      .trim()
      .match(/^(\d{4})-(\d{2})/)
    if (m) {
      const monthNum = Number.parseInt(m[2], 10)
      if (monthNum >= 1 && monthNum <= 12) {
        const q = Math.floor((monthNum - 1) / 3) + 1
        return domain + '/activity/' + m[1] + '-Q' + q + '.md'
      }
    }
  }
  return basePath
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
 * @returns {string} Formatted markdown entry
 */
function formatDriveIngestionEntry(
  dateStr,
  title,
  driveUrl,
  summaryText,
  tagsList,
  peopleList,
  accountEmail
) {
  const escapedTitle = (title || '')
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
    entry += '- **People**: ' + people.join(', ') + '\n'
  }
  const tags = Array.isArray(tagsList) ? tagsList : []
  if (tags.length > 0) {
    entry += '- **Tags**: `' + tags.join('`, `') + '`\n'
  }
  if (summaryText) {
    entry +=
      '- **Summary**:\n' +
      summaryText
        .trim()
        .split(/\r?\n/)
        .map((l) => '  > ' + l)
        .join('\n') +
      '\n'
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
    extractFileContentText: extractFileContentText,
    buildGeminiInlinePart_: buildGeminiInlinePart_,
    analyzeDocumentWithAi: analyzeDocumentWithAi,
    applyDualLayerTagsToDriveFile: applyDualLayerTagsToDriveFile,
    resolveIngesterSubfolderName: resolveIngesterSubfolderName,
    formatInboxCanonicalFilename: formatInboxCanonicalFilename,
    autoFileInboxItem: autoFileInboxItem,
    extractJsonSubstring: extractJsonSubstring,
    parseRetryDelayMs: parseRetryDelayMs,
    getNotePathForDomain: getNotePathForDomain,
    formatDriveIngestionEntry: formatDriveIngestionEntry,
  }
}
