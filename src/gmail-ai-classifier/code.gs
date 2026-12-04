/**
 * Gmail AI Classifier & Filing Agent
 *
 * Uses Gemini API to classify incoming emails into taxonomy labels,
 * saves canonical attachments to Google Drive, and applies retention policies.
 */

let scriptLockDepth_ = 0

function resolveLockService_(services) {
  if (services && services.LockService) return services.LockService
  if (services && services.lockService) return services.lockService
  return typeof LockService !== 'undefined' ? LockService : null
}

function isScriptLockHeld_(lock) {
  if (scriptLockDepth_ > 0) return true
  if (lock && typeof lock.hasLock === 'function') {
    try {
      return lock.hasLock() === true
    } catch {
      // Fall through when hasLock throws
    }
  }
  return false
}

function withDriveAttachmentLock_(services, fn) {
  const lockSvc = resolveLockService_(services)
  const lock =
    lockSvc && typeof lockSvc.getScriptLock === 'function'
      ? lockSvc.getScriptLock()
      : null
  let acquired = false
  if (lock && !isScriptLockHeld_(lock) && typeof lock.tryLock === 'function') {
    try {
      acquired = Boolean(lock.tryLock(5000))
    } catch {
      acquired = false
    }
    if (!acquired) {
      throw new Error(
        'Unable to acquire script lock for Drive attachment metadata update'
      )
    }
    scriptLockDepth_++
  }
  try {
    return fn()
  } finally {
    if (acquired) {
      scriptLockDepth_ = Math.max(0, scriptLockDepth_ - 1)
      if (typeof lock.releaseLock === 'function') {
        try {
          lock.releaseLock()
        } catch {
          // Ignore lock release errors
        }
      }
    }
  }
}

function normalizeDrivePropValue_(propKey, rawValue) {
  const kBytes = utf8ByteLength(propKey)
  const maxValBytes = Math.max(0, 120 - kBytes)
  return truncateUtf8ByBytes(String(rawValue || '').trim(), maxValBytes)
}

// Apps Script evaluates every .gs file in one shared global scope, so the GitHub
// sync helpers live only in gitHubSync.gs (a second copy here was silently
// shadowed at runtime). Node/Jest has no shared scope, so load them explicitly.
if (typeof module !== 'undefined' && typeof require === 'function') {
  var gitHubSyncModule_ = require('./gitHubSync.gs')
  var RULE6_PATTERNS = gitHubSyncModule_.RULE6_PATTERNS
  var assertClean_ = gitHubSyncModule_.assertClean_
  var assertNoAsciiReplacement_ = gitHubSyncModule_.assertNoAsciiReplacement_
  var extractTopicTitleFromPath = gitHubSyncModule_.extractTopicTitleFromPath
  var insertEntryIntoLogSection = gitHubSyncModule_.insertEntryIntoLogSection
  var appendMarkdownEntryToGitHubRepo =
    gitHubSyncModule_.appendMarkdownEntryToGitHubRepo
  var executeGitHubCommit = gitHubSyncModule_.executeGitHubCommit
  var recordGitHubSyncStatus_ = gitHubSyncModule_.recordGitHubSyncStatus_
}

function getFileHash(blob) {
  if (!blob) return ''
  try {
    let bytes = blob
    if (typeof blob === 'object' && typeof blob.getBytes === 'function') {
      bytes = blob.getBytes()
    }
    if (!bytes) return ''
    const util =
      typeof Utilities !== 'undefined' && Utilities
        ? Utilities
        : typeof globalThis !== 'undefined' && globalThis.Utilities
          ? globalThis.Utilities
          : null
    if (util && typeof util.computeDigest === 'function') {
      const rawDigest = util.computeDigest(util.DigestAlgorithm.MD5, bytes)
      return rawDigest
        .map((b) => {
          const v = b < 0 ? b + 256 : b
          return v.toString(16).padStart(2, '0')
        })
        .join('')
    }
    return ''
  } catch (e) {
    return ''
  }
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

function gasSetDriveApiPropertiesSafe(fileId, props, services) {
  return setDriveApiPropertiesSafe(fileId, props, services)
}

function validateClassification(classification, canonicalDomains) {
  if (!classification || typeof classification !== 'object') return false
  if (
    !classification.canonical_label ||
    typeof classification.canonical_label !== 'string'
  )
    return false
  if (!Number.isFinite(classification.confidence)) return false
  if (classification.confidence < 0 || classification.confidence > 1)
    return false
  if (
    classification.reasoning === undefined ||
    typeof classification.reasoning !== 'string'
  )
    return false
  if (
    canonicalDomains &&
    !canonicalDomains.includes(classification.canonical_label)
  )
    return false
  return true
}

const VALID_ONTOLOGICAL_CATEGORIES_ = [
  'Primary',
  'Updates',
  'Promotions',
  'Social',
  'Forums',
]
const VALID_ONTOLOGICAL_ACTIONS_ = ['keep', 'archive', 'trash', 'mark_read']

/**
 * Validates an ontological classification response object returned by classifyWithGemini.
 *
 * @param {Object} classification - Parsed response from Gemini
 * @param {string[]} [canonicalDomains] - Allowed canonical domain keys
 * @returns {boolean}
 */
function validateOntologicalClassification(classification, canonicalDomains) {
  if (
    !classification ||
    typeof classification !== 'object' ||
    Array.isArray(classification)
  ) {
    return false
  }
  if (
    typeof classification.confidence !== 'number' ||
    !Number.isFinite(classification.confidence) ||
    classification.confidence < 0 ||
    classification.confidence > 1
  ) {
    return false
  }
  // canonicalDomain may be explicitly null/empty, but the key must be present
  if (
    !Object.prototype.hasOwnProperty.call(classification, 'canonicalDomain')
  ) {
    return false
  }
  var domain = classification.canonicalDomain
  if (domain !== null && domain !== undefined && domain !== '') {
    if (typeof domain !== 'string') return false
    if (
      Array.isArray(canonicalDomains) &&
      canonicalDomains.length > 0 &&
      canonicalDomains.indexOf(domain) === -1
    ) {
      return false
    }
  }
  const subLabel = classification.subLabel
  if (
    subLabel !== null &&
    subLabel !== undefined &&
    typeof subLabel !== 'string'
  ) {
    return false
  }
  if (VALID_ONTOLOGICAL_CATEGORIES_.indexOf(classification.category) === -1) {
    return false
  }
  if (VALID_ONTOLOGICAL_ACTIONS_.indexOf(classification.action) === -1) {
    return false
  }
  return true
}

function _sleep(ms) {
  if (typeof Utilities !== 'undefined') Utilities.sleep(ms)
}

/**
 * Constructs an Ontological Knowledge Graph & Triage Matrix prompt for Gemini classification.
 * Uses positive invariant domain scopes, an orthogonal lifecycle triage matrix,
 * and user entity graph injection, eliminating negative exclusion rules.
 *
 * @param {Object} config - Classifier configuration (canonicalDomains, customPromptRules)
 * @param {string} sender - Email sender header
 * @param {string} subject - Email subject line
 * @param {string} snippet - Email body snippet
 * @returns {string} Prompt text for Gemini API
 */
function buildOntologicalPrompt(config, sender, subject, snippet) {
  const domains = (config && config.canonicalDomains) || []
  let prompt =
    'You are an executive email classifier. Perform semantic classification into ONE canonical domain key from: ' +
    JSON.stringify(domains) +
    ' (or null if non-canonical).\n\n' +
    '=== TIER 1: DOMAIN TAXONOMY ONTOLOGY (POSITIVE INVARIANTS) ===\n' +
    'Classify emails based on what each domain positively governs:\n' +
    "• '01_Household': Physical residence, real estate property, maintenance, home repairs, contractor invoices, home utilities, household inventory, and travel/lodging reservations. Valid sub-labels: 'Household/Property', 'Household/Maintenance', 'Household/Travel'.\n" +
    "• '02_Finance_Legal': Personal banking, checking/savings, credit cards, investments, mortgages, personal tax filings (W-2, 1098, 1099, returns), utility payment accounts/funding, purchase invoices/receipts, health/auto/property insurance policies and explanations of benefits (EOB), actual personal legal proceedings, court orders, attorney correspondence, dispute filings, and executed personal contracts (leases, deeds, wills, trusts, powers of attorney). (Excludes commercial terms of service updates, which are non-canonical broadcast notices). Valid sub-labels: 'Finance/Banking', 'Finance/Bills', 'Finance/Purchases', 'Finance/Insurance', 'Finance/Taxes', 'Finance/Donations', 'Finance/Charitable-Donations', 'Finance/Legal'.\n" +
    "• '03_Vehicles': Personal automobile titles, registrations, vehicle insurance, automotive maintenance, repairs, parts, and car rental reservations. Valid sub-labels: 'Vehicles/Maintenance', 'Vehicles/Purchases', 'Vehicles/Rental-Cars'.\n" +
    "• '04_Family_Health': Family correspondence, healthcare records, doctor appointments, patient portals, prescriptions, elder care, and student education/coursework/school portals. Valid sub-labels: 'Family/Kids/<ChildName>' (per-child labels configured via CUSTOM_PROMPT_RULES), 'Family/School-Student', 'Family/Medical', 'Family/Legal', 'Family/Correspondence', 'Family/Parents', 'Family/Sisters'.\n" +
    "• '05_Tech_Infrastructure': Cloud hosting, server infrastructure, domains/DNS, network hardware, security alerts, system telemetry, and developer platform quota/outage alerts. Valid sub-labels: 'Tech/Cloud', 'Tech/Security', 'Tech/Alerts'.\n" +
    "• '06_Work_Career': Professional employment, career advancement, job applications, recruiter correspondence, interview schedules, employer benefits, and consulting. Valid sub-labels: 'Work/Career', 'Work/Employer'.\n" +
    "• '07_Community_NonProfit': Official 501(c)(3) charities, non-profit boards of directors, volunteer shift schedules, civic records, community/apiary telemetry, and non-profit initiatives. Valid sub-labels: 'Projects/Charity', 'Community/BOD', 'Projects/Telemetry', 'Projects/Beekeeping', 'Projects/HOG'.\n\n" +
    'NON-CANONICAL EMAILS (canonicalDomain: null):\n' +
    '• Media, platform, and enterprise daily/weekly activity digests and newsletters (Substack, Medium, LinkedIn digests, corporate/enterprise platform activity digests, daily digest emails, news recaps, blogs, trade publications) -> canonicalDomain: null, subLabel: null, category: "Updates" (or "Promotions"), action: "archive".\n' +
    '• Retail marketing, store discounts, commercial coupons, equipment supply store sales, and e-commerce promotional blasts (e.g. retail equipment/tools/bee supply discounts, store newsletters, commercial promotional sales) -> canonicalDomain: null, subLabel: null, category: "Promotions", action: "archive". (Distinguish commercial store sales from actual community/apiary telemetry or non-profit initiatives).\n' +
    '• Customer satisfaction surveys, Net Promoter Score (NPS) ratings, support feedback forms, and service questionnaires (e.g. airline/travel surveys, cloud/developer platform feedback surveys, camp/program feedback ratings, vendor review requests) -> canonicalDomain: null, subLabel: null, category: "Promotions" (or "Updates"), action: "archive".\n' +
    '• Political campaign communications, candidate fundraising appeals, PAC broadcasts, election solicitations, and news subscription pitches (e.g. campaign fundraising appeals, news subscription drives, daily news digests) -> canonicalDomain: null, subLabel: null, category: "Promotions" (or "Updates"), action: "archive".\n' +
    '• Commercial webinars, product demos, vendor marketing broadcasts.\n' +
    '• Unsolicited real estate cold calls, off-market wholesaler pitches, bulk solicitation.\n' +
    '• Commercial Terms of Service (TOS) updates, privacy policy revisions, arbitration updates, and platform terms/agreements (e.g. Waymo, Google, Uber, Apple, bank policy updates) -> non-canonical broadcast notices; route to category "Promotions" (or "Updates") with action "archive".\n\n' +
    'AUTOMATED SEARCH & MONITORING ALERTS (Google Alerts, Talkwalker, CourtListener, web mentions):\n' +
    'Route monitoring alerts strictly according to the subject entity being monitored:\n' +
    "• Person, family member, elder care, or genealogy monitoring -> '04_Family_Health' ('Family/Legal' or 'Family/Correspondence') or '02_Finance_Legal' ('Finance/Legal').\n" +
    "• Municipal, neighborhood, zoning, or real property monitoring -> '01_Household' ('Household/Property').\n" +
    "• Corporate, business, industry, or career monitoring -> '06_Work_Career' ('Work/Career').\n" +
    "• General news or unassigned media mention -> canonicalDomain: null (category: 'Updates', action: 'archive').\n" +
    '• Student or school sub-labels apply only when the monitored alert query specifically targets an academic program or school.\n\n' +
    'AUTOMATED MACHINE & SENSOR TELEMETRY (BroodMinder, weather stations, IoT sensors, server metrics, device status pings, cron logs, uptime monitors):\n' +
    '• Community/beehive telemetry (BroodMinder monitors, "Events in your apiaries", hive alerts) -> "07_Community_NonProfit", sub-label "Projects/Telemetry" or "Projects/Beekeeping".\n' +
    '• Tech infrastructure/server telemetry (device pings, server metrics, cron logs) -> "05_Tech_Infrastructure", sub-label "Tech/Alerts".\n' +
    '• MANDATORY ROUTING: Always route machine telemetry to category "Updates" with action "archive". Keep telemetry completely archived out of the Inbox.\n\n' +
    'SCHOOL & STUDENT ANNOUNCEMENTS VS DIRECT CORRESPONDENCE (FACTS, PowerSchool, ParentSquare, Canvas, Google Classroom, Colleges):\n' +
    '• Routine school announcements, district/ParentSquare broadcasts, headmaster/principal letters, athletics/arts/club notices (e.g. "Noteworthy News", "Athletics Newsletter", "Spirit Week Update"), lunch menus, school calendars, college/admissions parent newsletters (e.g. "Parent and Family Newsletter"), Google Classroom summaries, FACTS bulletins, PowerSchool broadcasts, and weekly school newsletters -> "04_Family_Health", sub-label "Family/School-Student", category: "Updates", action: "archive". Ingest and log them to notes, but keep them archived out of the Inbox (Updates tab).\n' +
    '• Direct 1:1 personal emails from an individual teacher, principal, or guidance counselor addressed personally to the parent regarding an individual student\'s urgent academic/disciplinary matter or conference request -> category: "Primary", action: "keep".\n\n' +
    'NON-PROFIT & CHARITY BROADCASTS VS DIRECT CORRESPONDENCE:\n' +
    '• Routine mass newsletters, monthly impact reports, event notices, general fundraising appeals, and volunteer list blasts from non-profits or charities (e.g. Community Food Bank, The Lovelady Center, Southeastern Climbers Coalition, Grace Klein Community mass mail, Restoration Academy bulletins) -> "07_Community_NonProfit", sub-label "Projects/Charity", category: "Updates", action: "archive". Ingest and log them to notes, but keep them archived out of the Inbox.\n' +
    '• Direct 1:1 personal emails from non-profit leadership, board members, or staff addressed specifically to the individual (or personal volunteer shift confirmations needing attendance) -> "07_Community_NonProfit", category: "Primary", action: "keep".\n\n' +
    'TECH PLATFORM NOTIFICATIONS & SYSTEM ANNOUNCEMENTS:\n' +
    '• Automated developer platform notifications, deprecation alerts, quota notices, CI/CD run failure notices (e.g. Google AI Studio, Linear, GitHub, Cloud monitoring) -> "05_Tech_Infrastructure", sub-label "Tech/Alerts", category: "Updates", action: "archive". Ingest and log them to notes, but keep them archived out of the Inbox.\n' +
    '• Critical security incidents or billing payment failure notices requiring manual human intervention -> "05_Tech_Infrastructure", sub-label "Tech/Security" or "Tech/Alerts", category: "Primary", action: "keep".\n\n' +
    'PRIMARY PARTY ATTRIBUTION PRINCIPLE (CHILDREN & PRIMARY BENEFICIARY VS INCIDENTAL ADULTS):\n' +
    '• When an email, legal document, school notification, or healthcare record pertains to a specific child/individual (any household child named in CUSTOM_PROMPT_RULES), classify the email under that primary party\'s specific label (e.g. "Family/Kids/<ChildName>" or "Family/School-Student").\n' +
    '• Attribute the email strictly to the PRIMARY SUBJECT / TARGET BENEFICIARY of the matter, rather than incidental parties:\n' +
    '  - If an email concerns a child\'s legal name change, government IDs, FSA ID, schooling, or medical care, the primary party is that child -> "Family/Kids/<ChildName>" (or "02_Finance_Legal" / "Family/Legal" if a formal court filing).\n' +
    '  - Route child-related legal, educational, or personal matters to the child\'s sub-label, ensuring that mentioned biological parents, guardians, or relatives do not divert the classification to "Family/Sisters".\n' +
    '  - Sub-label "Family/Sisters" applies strictly to direct personal correspondence regarding the sister\'s own independent adult personal affairs.\n\n' +
    '=== TIER 2: ORTHOGONAL TRIAGE MATRIX (LIFECYCLE STATE) ===\n' +
    'Determine category and action based on the lifecycle state of the email:\n' +
    '1. Action_Required (Manual bills due without auto-pay, direct 1:1 personal/teacher/counselor correspondence needing individual human reply, audit/response deadlines, suspicious login alerts, ready prescriptions):\n' +
    "   -> category: 'Primary', action: 'keep'\n" +
    '2. Informational_Feed (Routine school bulletins/newsletters/ParentSquare updates, non-profit newsletters/appeals, automated search/monitoring alerts, active orders in transit, routine tax forms/receipts, volunteer reminders, upcoming travel itineraries):\n' +
    "   -> category: 'Updates', action: 'archive'\n" +
    '3. Completed_Transaction (Confirmed scheduled auto-payments, delivered packages, successful SSO/sign-ins, routine lunch menu digests, bank transfers, automated machine/sensor telemetry [BroodMinder, apiary events, HoneyBeeham], device/server pings):\n' +
    "   -> category: 'Updates', action: 'archive'\n" +
    '4. Broadcast_Marketing (Commercial promos, retail discounts, vendor newsletters, terms of service and privacy policy updates):\n' +
    "   -> category: 'Promotions', action: 'archive'\n" +
    '5. Spam_Solicitation (Phishing, scam attempts, cold wholesaler pitches):\n' +
    "   -> category: 'Promotions', action: 'trash'\n\n" +
    'CATEGORY-DRIVEN INBOX RETENTION INVARIANT & PRIMARY INBOX PURITY RULE (ACTION-FIRST INBOX):\n' +
    '• Primary Inbox is an Action Queue: Only emails categorized as "Primary" belong in the Primary Inbox (action: "keep").\n' +
    '• Emails that do not require prompt, personalized human action (such as automated newsletters, order receipts, shipping updates, travel confirmations, account alerts, credit scores, smart reorders, school bulletins, marketing promos, and social pings) MUST NOT stay in Primary (they must be categorized as "Updates", "Promotions", or "Social" with action: "archive"). Reserve category: "Primary" and action: "keep" ONLY for authentic human-to-human correspondence, critical urgent action items, or manual bills needing immediate human review.\n' +
    '• All non-Primary streams ("Updates", "Promotions", "Social", "Forums") are Informational Feeds that must be archived out of the Inbox (action: "archive") into their respective category tab and domain sub-label.\n\n' +
    '=== CONSTRAINTS ===\n' +
    '• Single Sub-Label Invariant: Return AT MOST ONE sub-label string (e.g. "Finance/Banking" or "Family/School-Student"). Do not stack or combine multiple sub-labels.\n\n'

  if (config && config.customPromptRules) {
    prompt +=
      '=== TIER 3: USER ENTITY KNOWLEDGE GRAPH & CUSTOM RULES ===\n' +
      config.customPromptRules +
      '\n\n'
  }

  prompt +=
    'Sender: ' +
    sender +
    '\n' +
    'Subject: ' +
    subject +
    '\n' +
    'Body Snippet: ' +
    snippet +
    '\n\n' +
    'Return JSON ONLY: {"canonicalDomain": "01_Household", "subLabel": "Household/Property", "category": "Updates", "action": "archive", "confidence": 0.98, "title": "Short Title", "summary": "2 sentence executive summary"}\n' +
    "Valid categories: 'Primary', 'Updates', 'Promotions', 'Social', 'Forums'.\n" +
    "Valid actions: 'keep', 'archive', 'trash', 'mark_read'."

  return prompt
}

/**
 * Calls the Gemini REST API and returns a validated classification object, or null.
 *
 * Returns null on network errors, malformed responses, refused responses, or
 * responses whose canonical_label does not match a configured domain.
 * Retries transient 429/5xx responses with exponential backoff (up to 3 attempts).
 *
 * @param {Object} config - Classifier configuration (modelEndpoint, geminiApiKey, canonicalDomains)
 * @param {string} sender - Email sender address
 * @param {string} subject - Email subject line
 * @param {string} bodyText - Plain-text body snippet (max 1,200 chars recommended)
 * @param {Object} urlFetchApp - GAS UrlFetchApp service (injected for testability)
 * @param {Function} [sleepFn] - Sleep function for retry delays (injected for testability, defaults to _sleep)
 * @returns {Object|null} Validated classification or null
 */
function classifyEmailWithGemini(
  config,
  sender,
  subject,
  bodyText,
  urlFetchApp,
  sleepFn
) {
  const url = config.modelEndpoint
  const sleep = sleepFn || _sleep

  const prompt =
    'You are an executive email classifier.\n' +
    'Classify the following email into exactly ONE of these canonical domain labels:\n' +
    config.canonicalDomains.join('\n') +
    '\n\n' +
    'Email Details:\n' +
    'Sender: ' +
    sender +
    '\n' +
    'Subject: ' +
    subject +
    '\n' +
    'Body Snippet: ' +
    bodyText +
    '\n\n' +
    'Respond ONLY in JSON format with these exact fields:\n' +
    '{"canonical_label": "<one of the labels above>", "confidence": <0.0-1.0>, "reasoning": "<one sentence>"}'

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { response_mime_type: 'application/json' },
  }

  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-goog-api-key': config.geminiApiKey,
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  }

  const MAX_ATTEMPTS = 3
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const response = urlFetchApp.fetch(url, options)
      const statusCode = response.getResponseCode()

      if (statusCode === 429 || (statusCode >= 500 && statusCode < 600)) {
        if (attempt < MAX_ATTEMPTS - 1) {
          sleep(Math.pow(2, attempt) * 1000)
          continue
        }
        console.error(
          '[classifyEmailWithGemini] Transient error after retries, status:',
          statusCode
        )
        return null
      }

      if (statusCode < 200 || statusCode >= 300) {
        console.error(
          '[classifyEmailWithGemini] HTTP error from Gemini API, status:',
          statusCode
        )
        return null
      }

      const jsonText = response.getContentText()
      const parsed = JSON.parse(jsonText)
      const outputText = parsed.candidates[0].content.parts[0].text
      const classification = JSON.parse(outputText)
      if (!validateClassification(classification, config.canonicalDomains)) {
        console.error(
          '[classifyEmailWithGemini] Invalid classification response:',
          JSON.stringify(classification)
        )
        return null
      }
      return classification
    } catch (e) {
      console.error(
        '[classifyEmailWithGemini] Error calling Gemini REST API:',
        e.message
      )
      return null
    }
  }
}

function computeStringHash(str, services) {
  if (!str) return ''
  try {
    var utils =
      (services && services.Utilities) ||
      (typeof Utilities !== 'undefined' ? Utilities : null)
    if (utils && typeof utils.computeDigest === 'function') {
      var algo = (utils.DigestAlgorithm && utils.DigestAlgorithm.MD5) || 'MD5'
      var digest = utils.computeDigest(algo, str)
      return digest
        .map(function (b) {
          return ('0' + (b & 0xff).toString(16)).slice(-2)
        })
        .join('')
    }
  } catch {
    // Non-blocking fallback
  }
  var hash = 0
  for (var i = 0; i < str.length; i++) {
    hash = Math.trunc((hash << 5) - hash + str.charCodeAt(i))
  }
  return 'h_' + Math.abs(hash).toString(16)
}

function classifyWithGemini(sender, subject, snippet, config, services) {
  var urlFetch =
    (services && services.UrlFetchApp) ||
    (typeof UrlFetchApp !== 'undefined' ? UrlFetchApp : null)
  var sleepFn =
    (services && services.sleepFn) ||
    (services && services.Utilities && services.Utilities.sleep) ||
    (typeof Utilities !== 'undefined' && Utilities && Utilities.sleep
      ? Utilities.sleep
      : function () {})
  var cache =
    (services && services.CacheService) ||
    (typeof CacheService !== 'undefined' &&
    CacheService &&
    CacheService.getScriptCache
      ? CacheService.getScriptCache()
      : null)
  var props =
    (services &&
    services.PropertiesService &&
    typeof services.PropertiesService.getScriptProperties === 'function'
      ? services.PropertiesService.getScriptProperties()
      : null) ||
    (services && services.properties) ||
    (typeof PropertiesService !== 'undefined' &&
    typeof PropertiesService.getScriptProperties === 'function'
      ? PropertiesService.getScriptProperties()
      : null)

  var canonicalDomains = config && config.canonicalDomains

  // 1. Check classification cache
  var cacheKey = null
  if (cache) {
    // Fingerprint the effective prompt configuration so rule/model changes
    // invalidate previously cached classifications.
    var configFingerprint = JSON.stringify([
      (config && config.customPromptRules) || '',
      (config && config.geminiModel) || '',
      (config && config.canonicalDomains) || [],
      (config && config.schoolDomains) || '',
      (config && config.familyEmails) || '',
    ])
    var rawKey =
      (sender || '') +
      '|' +
      (subject || '') +
      '|' +
      (snippet || '') +
      '|' +
      configFingerprint
    var hashed = computeStringHash(rawKey, services)
    if (hashed) {
      cacheKey = 'cls_' + hashed
      try {
        var cachedJson = cache.get(cacheKey)
        if (cachedJson) {
          var cachedResult = JSON.parse(cachedJson)
          if (
            validateOntologicalClassification(cachedResult, canonicalDomains)
          ) {
            console.log('[classifyWithGemini] Cache hit for: ' + subject)
            return cachedResult
          }
        }
      } catch {
        // Cache read is non-blocking
      }
    }
  }

  // 2. Check circuit breaker before hitting remote endpoints
  if (isCircuitBreakerOpen(props)) {
    console.warn(
      '[classifyWithGemini] Circuit breaker is open. Skipping remote API call.'
    )
    return null
  }

  var prompt = buildOntologicalPrompt(config, sender, subject, snippet)

  var payload = {
    contents: [
      {
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: { response_mime_type: 'application/json' },
  }

  // Cascading Gemini Model Matrix (Production GA models preferred)
  var endpoints = []
  if (config && config.modelEndpoint) {
    endpoints.push(config.modelEndpoint)
  }
  var fallbackModels = [
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro-latest:generateContent',
  ]
  for (var f = 0; f < fallbackModels.length; f++) {
    if (endpoints.indexOf(fallbackModels[f]) === -1) {
      endpoints.push(fallbackModels[f])
    }
  }

  if (!urlFetch) {
    console.error('[classifyWithGemini] UrlFetchApp service is not available.')
    return null
  }

  var maxRetryDelayMs = null

  for (var e = 0; e < endpoints.length; e++) {
    var url = endpoints[e]
    var options = {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-goog-api-key': (config && config.geminiApiKey) || '',
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    }

    try {
      var response = urlFetch.fetch(url, options)
      var statusCode = response.getResponseCode()
      var jsonText = response.getContentText()

      if (statusCode === 200) {
        var resData = JSON.parse(jsonText)
        if (
          resData.candidates &&
          resData.candidates[0] &&
          resData.candidates[0].content &&
          resData.candidates[0].content.parts &&
          resData.candidates[0].content.parts[0]
        ) {
          var textOutput = resData.candidates[0].content.parts[0].text
          var parsedObj = extractJsonSubstring(textOutput)
          if (
            parsedObj &&
            validateOntologicalClassification(parsedObj, canonicalDomains)
          ) {
            console.log(
              '[classifyWithGemini] Success using endpoint: ' + endpoints[e]
            )
            if (props) {
              recordCircuitBreakerSuccess(props)
            }
            if (cache && cacheKey) {
              try {
                cache.put(cacheKey, JSON.stringify(parsedObj), 21600)
              } catch {
                // Cache write is non-blocking
              }
            }
            return parsedObj
          }
          console.warn(
            '[classifyWithGemini] Invalid ontological response schema from endpoint: ' +
              endpoints[e]
          )
        }
      } else if (statusCode === 429) {
        var delayMs = parseRetryDelayMs(response)
        if (maxRetryDelayMs === null || delayMs > maxRetryDelayMs) {
          maxRetryDelayMs = delayMs
        }
        console.warn(
          '[classifyWithGemini] Endpoint ' +
            endpoints[e] +
            ' HTTP 429 Rate Limit. Honoring Retry-After / retryDelay: sleeping ' +
            delayMs / 1000 +
            's before fallback...'
        )
        sleepFn(delayMs)
      } else {
        console.warn(
          '[classifyWithGemini] Endpoint ' +
            endpoints[e] +
            ' HTTP ' +
            statusCode +
            ': ' +
            jsonText
        )
      }
    } catch (err) {
      console.warn(
        '[classifyWithGemini] Exception on endpoint ' +
          endpoints[e] +
          ': ' +
          err.message
      )
      if (
        err.message &&
        err.message.indexOf('Service invoked too many times') !== -1
      ) {
        console.error(
          '[classifyWithGemini] UrlFetchApp daily quota exhausted. Halting remote API calls.'
        )
        break
      }
    }
  }

  console.error(
    '[classifyWithGemini] All model endpoints failed or rate-limited.'
  )
  if (props) {
    recordCircuitBreakerFailure(props, maxRetryDelayMs)
  }
  return null
}

function extractJsonSubstring(text) {
  if (!text) return null
  text = text
    .replace(/```json/gi, '')
    .replace(/```/gi, '')
    .trim()

  var start = text.indexOf('{')
  var end = text.lastIndexOf('}')
  if (start !== -1 && end !== -1 && end > start) {
    var rawJson = text.substring(start, end + 1)
    try {
      return JSON.parse(rawJson)
    } catch {
      try {
        var cleaned = rawJson.replace(/,\s*([\]}])/g, '$1')
        return JSON.parse(cleaned)
      } catch (e2) {
        console.warn(
          '[extractJsonSubstring] JSON parse error on raw substring:',
          e2.message
        )
      }
    }
  }
  return null
}

function parseRetryDelayMs(response) {
  try {
    var headers =
      (response && typeof response.getHeaders === 'function'
        ? response.getHeaders()
        : null) || {}
    var retryHeader = headers['Retry-After'] || headers['retry-after']
    if (retryHeader) {
      var seconds = Number.parseInt(retryHeader, 10)
      if (!Number.isNaN(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, 30000)
      }
    }

    var jsonText =
      (response && typeof response.getContentText === 'function'
        ? response.getContentText()
        : null) || ''
    if (jsonText) {
      var resData = JSON.parse(jsonText)
      if (resData.error && resData.error.details) {
        for (var i = 0; i < resData.error.details.length; i++) {
          var detail = resData.error.details[i]
          if (detail.retryDelay) {
            var secStr = detail.retryDelay.replace('s', '')
            var sec = Number.parseFloat(secStr)
            if (!Number.isNaN(sec) && sec > 0) {
              return Math.min(Math.ceil(sec * 1000), 30000)
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn('[parseRetryDelayMs] Failed to parse retry delay:', e.message)
  }
  return 5000
}

/**
 * Cross-execution circuit breaker state check.
 * Checks whether remote AI calls should be skipped due to active backoff.
 */
function isCircuitBreakerOpen(props, nowMs) {
  if (!props || typeof props.getProperty !== 'function') return false
  var untilStr = props.getProperty('GEMINI_BACKOFF_UNTIL')
  if (!untilStr) return false
  var until = Number.parseInt(untilStr, 10)
  if (Number.isNaN(until)) return false
  var now = typeof nowMs === 'number' ? nowMs : Date.now()
  return now < until
}

/**
 * Records a remote API failure in PropertiesService, applying exponential backoff.
 */
function recordCircuitBreakerFailure(props, retryDelayMs, nowMs) {
  if (!props || typeof props.setProperty !== 'function') return 0
  var now = typeof nowMs === 'number' ? nowMs : Date.now()
  var currentFailures = 0
  if (typeof props.getProperty === 'function') {
    var fStr = props.getProperty('GEMINI_BACKOFF_FAILURES')
    currentFailures = Number.parseInt(fStr || '0', 10)
    if (Number.isNaN(currentFailures)) currentFailures = 0
  }
  var failures = currentFailures + 1
  props.setProperty('GEMINI_BACKOFF_FAILURES', String(failures))

  var backoffMs = 60000 * Math.pow(2, failures - 1)
  if (typeof retryDelayMs === 'number' && retryDelayMs > backoffMs) {
    backoffMs = retryDelayMs
  }
  if (backoffMs > 3600000) {
    backoffMs = 3600000
  }
  var backoffUntil = now + backoffMs
  props.setProperty('GEMINI_BACKOFF_UNTIL', String(backoffUntil))
  return backoffMs
}

/**
 * Resets the cross-execution circuit breaker upon a successful remote API call.
 */
function recordCircuitBreakerSuccess(props) {
  if (!props) return
  if (typeof props.deleteProperty === 'function') {
    props.deleteProperty('GEMINI_BACKOFF_UNTIL')
    props.deleteProperty('GEMINI_BACKOFF_FAILURES')
  } else if (typeof props.setProperty === 'function') {
    props.setProperty('GEMINI_BACKOFF_UNTIL', '')
    props.setProperty('GEMINI_BACKOFF_FAILURES', '0')
  }
}

/**
 * Retrieves the retry failure count for a thread from cache.
 */
function getThreadRetryCount_(thread, cache) {
  if (!thread || !cache || typeof cache.get !== 'function') return 0
  var threadId = typeof thread.getId === 'function' ? thread.getId() : ''
  if (!threadId) return 0
  var val = cache.get('retry_count_' + threadId)
  var count = Number.parseInt(val || '0', 10)
  return Number.isNaN(count) ? 0 : count
}

/**
 * Increments the retry failure count for a thread in cache (6h TTL).
 */
function incrementThreadRetryCount_(thread, cache) {
  if (!thread || !cache || typeof cache.put !== 'function') return 1
  var threadId = typeof thread.getId === 'function' ? thread.getId() : ''
  if (!threadId) return 1
  var count = getThreadRetryCount_(thread, cache) + 1
  try {
    cache.put('retry_count_' + threadId, String(count), 21600)
  } catch {
    // Cache write is non-blocking
  }
  return count
}

/**
 * Clears the retry failure count for a thread from cache.
 */
function clearThreadRetryCount_(thread, cache) {
  if (!thread || !cache || typeof cache.remove !== 'function') return
  var threadId = typeof thread.getId === 'function' ? thread.getId() : ''
  if (!threadId) return
  try {
    cache.remove('retry_count_' + threadId)
  } catch {
    // Non-blocking
  }
}

function listAvailableGeminiModels(config, services) {
  var urlFetch =
    (services && services.UrlFetchApp) ||
    (typeof UrlFetchApp !== 'undefined' ? UrlFetchApp : null)
  if (!urlFetch) return []
  var cfg =
    config ||
    (typeof getAiClassifierConfig === 'function' ? getAiClassifierConfig() : {})
  if (!cfg || !cfg.geminiApiKey) return []
  var url = 'https://generativelanguage.googleapis.com/v1beta/models'
  try {
    var response = urlFetch.fetch(url, {
      headers: {
        'x-goog-api-key': cfg.geminiApiKey,
      },
      muteHttpExceptions: true,
    })
    if (response.getResponseCode() === 200) {
      var data = JSON.parse(response.getContentText())
      var modelNames = (data.models || []).map(function (m) {
        return m.name
      })
      console.log(
        '[listAvailableGeminiModels] Available models for key:',
        JSON.stringify(modelNames)
      )
      return modelNames
    } else {
      console.warn(
        '[listAvailableGeminiModels] HTTP ' +
          response.getResponseCode() +
          ': ' +
          response.getContentText()
      )
    }
  } catch (e) {
    console.warn(
      '[listAvailableGeminiModels] Error querying models:',
      e.message
    )
  }
  return []
}

/**
 * Ensures a Gmail user label exists, creating it if necessary.
 *
 * @param {string} labelName - Full label name (e.g. "01_Household/Primary")
 * @param {Object} gmailApp - GAS GmailApp service (injected for testability)
 * @returns {Object|null} GmailLabel or null on failure
 */
function ensureGmailLabel(labelName, gmailApp, gmailAdvanced) {
  if (
    !gmailApp ||
    !labelName ||
    typeof gmailApp.getUserLabelByName !== 'function'
  ) {
    return null
  }
  const existing = gmailApp.getUserLabelByName(labelName)
  if (existing) return existing

  if (typeof gmailApp.getUserLabels === 'function') {
    const allLabels = gmailApp.getUserLabels() || []
    for (let i = 0; i < allLabels.length; i++) {
      if (
        allLabels[i] &&
        typeof allLabels[i].getName === 'function' &&
        allLabels[i].getName().toLowerCase() === labelName.toLowerCase()
      ) {
        return allLabels[i]
      }
    }
  }

  if (labelName.indexOf('/') !== -1) {
    const parts = labelName.split('/')
    let currentPath = ''
    for (let p = 0; p < parts.length - 1; p++) {
      currentPath = currentPath ? currentPath + '/' + parts[p] : parts[p]
      ensureGmailLabel(currentPath, gmailApp, gmailAdvanced)
    }
  }

  try {
    if (gmailAdvanced?.Users?.Labels?.create) {
      try {
        gmailAdvanced.Users.Labels.create(
          {
            name: labelName,
            labelListVisibility: 'labelShow',
            messageListVisibility: 'hide',
          },
          'me'
        )
        const created = gmailApp.getUserLabelByName(labelName)
        if (created) return created
      } catch {
        // Fall back to standard createLabel
      }
    }
    return gmailApp.createLabel(labelName)
  } catch (e) {
    try {
      if (typeof gmailApp.getUserLabels === 'function') {
        const existingLabels = gmailApp.getUserLabels() || []
        for (let j = 0; j < existingLabels.length; j++) {
          if (
            existingLabels[j] &&
            typeof existingLabels[j].getName === 'function' &&
            existingLabels[j].getName().toLowerCase() ===
              labelName.toLowerCase()
          ) {
            return existingLabels[j]
          }
        }
      }
    } catch {}
    console.error(
      '[ensureGmailLabel] Error creating label:',
      labelName,
      e.message
    )
    return null
  }
}

/**
 * Creates a permanent Gmail filter rule mapping a sender address to a label.
 *
 * Returns true if the filter was created, false if the Advanced Gmail Service
 * was unavailable or creation failed.
 *
 * @param {string} senderEmail - Sender address (raw, may include display name)
 * @param {string} labelName - Target canonical label name
 * @param {Object|null} gmailService - GAS Gmail advanced service (injected; may be null)
 * @param {Object} gmailApp - GAS GmailApp service (injected for testability)
 * @returns {boolean}
 */
function createPermanentGmailFilter(
  senderEmail,
  labelName,
  gmailService,
  gmailApp
) {
  if (!senderEmail || typeof senderEmail !== 'string') return false
  if (!labelName || typeof labelName !== 'string') return false
  const ltIdx = senderEmail.indexOf('<')
  const gtIdx = senderEmail.indexOf('>', ltIdx + 1)
  const cleanSender =
    ltIdx !== -1 && gtIdx !== -1
      ? senderEmail.slice(ltIdx + 1, gtIdx).trim()
      : senderEmail.trim()
  const targetLabel = ensureGmailLabel(labelName, gmailApp)
  if (!targetLabel) return false

  if (gmailService?.Users?.Settings?.Filters) {
    try {
      const existingFilters = gmailService.Users.Settings.Filters.list('me')
      if (existingFilters?.filter) {
        const targetLabelId =
          typeof targetLabel.getId === 'function' ? targetLabel.getId() : null
        const duplicate = existingFilters.filter.some(function (f) {
          const addLabelIds = f.action?.addLabelIds || []
          return (
            f.criteria?.from === cleanSender &&
            Boolean(targetLabelId) &&
            addLabelIds.indexOf(targetLabelId) !== -1
          )
        })
        if (duplicate) {
          console.log(
            '[createPermanentGmailFilter] Filter already exists for label:',
            labelName
          )
          return true
        }
      }
    } catch (e) {
      console.error(
        '[createPermanentGmailFilter] Error checking existing filters:',
        e.message
      )
    }

    const filterBody = {
      criteria: { from: cleanSender },
      action: { addLabelIds: [targetLabel.getId()] },
    }

    try {
      gmailService.Users.Settings.Filters.create(filterBody, 'me')
      console.log(
        '[createPermanentGmailFilter] Permanent filter created for label:',
        labelName
      )
      return true
    } catch (e) {
      console.error(
        '[createPermanentGmailFilter] Error creating filter:',
        e.message
      )
      return false
    }
  }

  console.log(
    '[createPermanentGmailFilter] Advanced Gmail service not enabled. Skipped.'
  )
  return false
}

/**
 * Sets the Gmail system category tab (Primary, Updates, Promotions, Social, Forums)
 * via the Advanced Gmail API.
 *
 * @param {Object} thread - GmailThread object
 * @param {string} targetCategory - One of 'Primary', 'Updates', 'Promotions', 'Social', 'Forums'
 * @param {Object} [gmailService] - Optional injected Advanced Gmail service (defaults to global Gmail)
 */
function setGmailCategoryTab(thread, targetCategory, gmailService) {
  if (!thread || typeof thread.getId !== 'function') {
    return
  }
  var gmail = gmailService || (typeof Gmail !== 'undefined' ? Gmail : null)
  if (
    !gmail ||
    !gmail.Users ||
    !gmail.Users.Threads ||
    !gmail.Users.Threads.modify
  ) {
    return
  }

  var catMap = {
    Primary: 'CATEGORY_PERSONAL',
    Updates: 'CATEGORY_UPDATES',
    Promotions: 'CATEGORY_PROMOTIONS',
    Social: 'CATEGORY_SOCIAL',
    Forums: 'CATEGORY_FORUMS',
  }

  var targetId = catMap[targetCategory]
  if (!targetId) return

  var allCategoryIds = [
    'CATEGORY_PERSONAL',
    'CATEGORY_UPDATES',
    'CATEGORY_PROMOTIONS',
    'CATEGORY_SOCIAL',
    'CATEGORY_FORUMS',
  ]

  var removeIds = allCategoryIds.filter(function (id) {
    return id !== targetId
  })

  try {
    gmail.Users.Threads.modify(
      {
        addLabelIds: [targetId],
        removeLabelIds: removeIds,
      },
      'me',
      thread.getId()
    )
    var threadSubject =
      typeof thread.getFirstMessageSubject === 'function'
        ? thread.getFirstMessageSubject()
        : thread.getId()
    console.log(
      '[setGmailCategoryTab] Assigned category ' +
        targetId +
        ' to thread: ' +
        threadSubject
    )
  } catch (e) {
    console.warn(
      '[setGmailCategoryTab] Could not modify thread category: ' + e.message
    )
  }
}

/**
 * Removes any pre-existing conflicting Core Domain labels, Sub-Labels, legacy flat labels,
 * and redundant 'Retention/Permanent' tags to enforce a strict, clean label budget.
 */
function cleanConflictingLabels(thread, targetDomain, targetSubLabel, config) {
  if (!thread || typeof thread.getLabels !== 'function') return
  try {
    var existingLabels = thread.getLabels() || []
    var canonicalDomains = (config && config.canonicalDomains) || []

    var legacyFlatLabels = [
      'Finance',
      'Household',
      'Family',
      'Projects',
      'Work',
      'Community',
      'Tech',
      'Purchases',
      'Banking',
      'Bills',
      'eBills',
      'Insurance',
      'Sent',
      'Archives',
    ]

    var removeLabelSafe = function (lObj, msgPrefix) {
      try {
        thread.removeLabel(lObj)
        console.log('[cleanConflictingLabels] ' + msgPrefix)
      } catch (err) {
        console.warn(
          '[cleanConflictingLabels] Failed ' + msgPrefix + ': ' + err.message
        )
      }
    }

    for (var j = 0; j < existingLabels.length; j++) {
      var lObj = existingLabels[j]
      var lName =
        typeof lObj.getName === 'function' ? lObj.getName() : String(lObj)

      // 1. Strip redundant Retention/Permanent (Inverted Model: blank = permanent)
      if (lName === 'Retention/Permanent') {
        removeLabelSafe(lObj, 'Stripped Retention/Permanent: ' + lName)
        continue
      }

      // 2. Protect valid short-lived retention expiration tags
      if (lName.indexOf('Retention/') === 0) {
        continue
      }

      // 3. Protect global status and system labels
      if (lName === ((config && config.processedLabel) || 'Processed')) {
        continue
      }

      // 4. Clean legacy flat labels
      var isLegacy = false
      for (var f = 0; f < legacyFlatLabels.length; f++) {
        if (lName.toLowerCase() === legacyFlatLabels[f].toLowerCase()) {
          removeLabelSafe(lObj, 'Stripped legacy flat label: ' + lName)
          isLegacy = true
          break
        }
      }
      if (isLegacy) continue

      // 5. Clean ALL Core Domain labels (threads only carry Sub-Labels, never raw domain codes)
      var isDomainCode =
        isRootDomainLabel(lName) || canonicalDomains.indexOf(lName) !== -1
      if (isDomainCode) {
        removeLabelSafe(lObj, 'Removed domain code label: ' + lName)
        continue
      }

      // 6. Clean conflicting sub-labels if they don't match targetSubLabel
      // Only classifier-owned taxonomy sub-labels may be removed; unrelated
      // user-created nested labels (e.g. Personal/Follow-Up) are left intact.
      if (
        lName.indexOf('/') !== -1 &&
        lName !== targetSubLabel &&
        lName.indexOf('Archives') === -1 &&
        lName.indexOf('Retention/') === -1 &&
        resolveCanonicalDomainFromLabels([lName], canonicalDomains)
      ) {
        removeLabelSafe(lObj, 'Removed conflicting sub-label: ' + lName)
      }
    }
  } catch (e) {
    console.warn('[cleanConflictingLabels] Error cleaning labels: ' + e.message)
  }
}

/**
 * Extracts the normalized email address from a From header string.
 *
 * @param {string} sender - Raw sender header
 * @returns {string} Lowercase email address or empty string
 */
function extractSenderAddress_(sender) {
  const raw = String(sender || '')
    .trim()
    .toLowerCase()
  const angleMatch = /<([^<>@\s]+@[^<>@\s]+)>/.exec(raw)
  if (angleMatch) return angleMatch[1]
  const tokens = raw.split(/[\s<>,"']+/)
  for (let i = 0; i < tokens.length; i++) {
    const found = findPlainEmailInToken_(tokens[i])
    if (found) return found
  }
  return ''
}

/**
 * Checks if a character is an ASCII lowercase letter.
 *
 * @param {string} ch - Single character to test
 * @returns {boolean} True if ch is in [a-z]
 */
function isAsciiLetter_(ch) {
  return ch >= 'a' && ch <= 'z'
}

/**
 * Checks if a character is valid in a domain name (letter, digit, dot, or hyphen).
 *
 * @param {string} ch - Single character to test
 * @returns {boolean} True if ch is [a-z0-9.-]
 */
function isDomainChar_(ch) {
  return (
    isAsciiLetter_(ch) || (ch >= '0' && ch <= '9') || ch === '.' || ch === '-'
  )
}

/**
 * Returns the end index of the longest `[a-z0-9.-]+\.[a-z]{2,}` match
 * anchored at `start`, or -1 if none. Linear-time replacement for the regex.
 */
function plainDomainMatchEnd_(token, start) {
  let domainEnd = start
  while (domainEnd < token.length && isDomainChar_(token[domainEnd]))
    domainEnd++
  for (let dot = domainEnd - 1; dot > start; dot--) {
    if (
      token[dot] === '.' &&
      isAsciiLetter_(token[dot + 1]) &&
      isAsciiLetter_(token[dot + 2])
    ) {
      let end = dot + 1
      while (end < domainEnd && isAsciiLetter_(token[end])) end++
      return end
    }
  }
  return -1
}

/**
 * Finds the leftmost-longest `local@domain.tld` prefix of a delimiter-free
 * token (same semantics as the former greedy regex, without backtracking).
 */
function findPlainEmailInToken_(token) {
  for (
    let at = token.lastIndexOf('@');
    at > 0;
    at = token.lastIndexOf('@', at - 1)
  ) {
    const end = plainDomainMatchEnd_(token, at + 1)
    if (end !== -1) return token.slice(0, end)
  }
  return ''
}

/**
 * Extracts the hostname portion of the sender's email address.
 *
 * @param {string} sender - Raw sender header
 * @returns {string} Lowercase domain host or empty string
 */
function extractSenderHost_(sender) {
  const addr = extractSenderAddress_(sender)
  if (addr) {
    const atIdx = addr.lastIndexOf('@')
    return atIdx === -1 ? '' : addr.slice(atIdx + 1)
  }
  const raw = String(sender || '')
    .trim()
    .toLowerCase()
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw) ? raw : ''
}

function toTermList_(items) {
  if (!items) return []
  return Array.isArray(items) ? items : String(items).split('|')
}

/**
 * Checks whether the sender's hostname exactly matches or is a subdomain of
 * any domain in the provided list. Prevents substring false positives (e.g.
 * 'x.com' matching 'netflix.com' or 'fedex.com').
 *
 * @param {string} sender - Raw sender header
 * @param {string[]|string} domains - Candidate root/sub domains (array or pipe-delimited)
 * @returns {boolean} True if sender host matches any domain
 */
function matchesSenderDomain_(sender, domains) {
  const host = extractSenderHost_(sender)
  const list = toTermList_(domains)
  if (!host || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    const target = String(list[i] || '')
      .trim()
      .toLowerCase()
    if (!target) continue
    // A configured full address (e.g. "admissions@school.edu") matches that
    // sender exactly; it would otherwise never equal a bare hostname.
    if (target.indexOf('@') !== -1) {
      if (extractSenderAddress_(sender) === target) return true
      continue
    }
    if (host === target || host.endsWith('.' + target)) {
      return true
    }
  }
  return false
}

/**
 * Checks whether the sender's email address exactly matches any address in the list.
 *
 * @param {string} sender - Raw sender header
 * @param {string[]|string} addresses - Candidate email addresses (array or pipe-delimited)
 * @returns {boolean} True if sender address matches
 */
function matchesSenderAddress_(sender, addresses) {
  const addr = extractSenderAddress_(sender)
  const list = toTermList_(addresses)
  if (!addr || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    const target = String(list[i] || '')
      .trim()
      .toLowerCase()
    if (target && addr === target) return true
  }
  return false
}

/**
 * Checks whether the lowercased text contains any of the given substrings.
 *
 * @param {string} textLower - Lowercased hay-stack string
 * @param {string[]|string} terms - Lowercase needle terms (array or pipe-delimited)
 * @returns {boolean} True if any term is found
 */
function containsAny_(textLower, terms) {
  const list = toTermList_(terms)
  if (!textLower || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    if (list[i] && textLower.indexOf(list[i]) !== -1) return true
  }
  return false
}

function isWordChar_(ch) {
  return Boolean(ch) && /[a-z0-9]/i.test(ch)
}

/**
 * Like containsAny_, but a term only matches on word boundaries, so "unifi"
 * does not match "unified" and "bill" does not match "billing". A boundary is
 * only enforced on a term edge that is itself a letter or digit, so terms such
 * as "[pypi]", "ordered:" or "interview with " keep their literal meaning.
 *
 * @param {string} textLower - Lowercased hay-stack string
 * @param {string[]|string} terms - Lowercase needle terms (array or pipe-delimited)
 * @returns {boolean} True if any term is found on word boundaries
 */
function containsAnyWord_(textLower, terms) {
  const list = toTermList_(terms)
  if (!textLower || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    const term = list[i]
    if (!term) continue
    const checkStart = isWordChar_(term.charAt(0))
    const checkEnd = isWordChar_(term.charAt(term.length - 1))
    let from = 0
    let idx = textLower.indexOf(term, from)
    while (idx !== -1) {
      const before = idx > 0 ? textLower.charAt(idx - 1) : ''
      const after = textLower.charAt(idx + term.length)
      if (
        (!checkStart || !isWordChar_(before)) &&
        (!checkEnd || !isWordChar_(after))
      ) {
        return true
      }
      from = idx + 1
      idx = textLower.indexOf(term, from)
    }
  }
  return false
}

// Single words that are reliable exclusions in a subject line but routinely
// appear in benign receipt and newsletter bodies ("Billing address", "due to",
// "national security", "SSO login", "Invoice ID"). Body snippets are checked
// against the remaining exclusion terms only.
const SUBJECT_ONLY_EXCLUSION_TERMS_ = [
  'bill',
  'due',
  'security',
  'login',
  'sign-in',
  'verify',
  'verification',
  'request',
  'requested',
  'invoice',
  'receipt',
  'billing',
  'payment',
  'transaction',
  'urgent',
  'appeal',
]

function snippetExclusionTerms_(excludeTerms) {
  return toTermList_(excludeTerms).filter(
    (t) => t && SUBJECT_ONLY_EXCLUSION_TERMS_.indexOf(t) === -1
  )
}

/**
 * Builds a normalized deterministic classification result object.
 *
 * @param {string|null} canonicalDomain - Canonical domain or null
 * @param {string|null} subLabel - Sub-label or null
 * @param {string} category - Inbox category ('Primary', 'Updates', 'Promotions', 'Social')
 * @param {string} action - Action ('keep', 'archive', 'trash')
 * @param {number} confidence - Confidence score (0.0 to 1.0)
 * @param {string} subject - Email subject
 * @param {string} summary - Classification summary
 * @param {string} reasoning - Rule reasoning identifier
 * @returns {Object} Classification result
 */
function makeDeterministicResult_(
  canonicalDomain,
  subLabel,
  category,
  action,
  confidence,
  subject,
  summary,
  reasoning
) {
  return {
    canonicalDomain: canonicalDomain,
    canonical_label: canonicalDomain,
    subLabel: subLabel,
    category: category,
    action: action,
    confidence: confidence,
    title: subject,
    summary: summary,
    reasoning: reasoning,
  }
}

/**
 * Normalizes a comma/pipe-delimited config list into a pipe-delimited term string.
 *
 * @param {string|string[]} value - Raw config list
 * @returns {string} Pipe-delimited lowercase terms
 */
function normalizeConfigTermList_(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(',')
  return items
    .map((v) =>
      String(v || '')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean)
    .join('|')
}

const SCHOOL_BROADCAST_TERMS_ =
  'weekly|newsletter|bulletin|school update|campus update|district update|digest|progress is ready|lunch|menu|portraits|news|noteworthy|announcement|athletics|e learning|e-learning|report card update|trunk or treat|spirit week|pto|pta|open house|picture day|fall festival|spring festival|school announcement|tryouts|tryout|try-outs|try-out|auditions|audition|team tryouts|absent|attendance|tardy|assignment posted|new assignment|grade updated|score published|family portal|parent portal'

const SCHOOL_ACTIONABLE_TERMS_ =
  'urgent|conference|disciplin|suspension|expulsion|action required|action needed|reply required|response required|please respond|please reply|immediate attention'

const SECURITY_WARNING_SUBJECT_TERMS_ =
  "suspicious|unusual activity|unusual sign-in|unauthorized|compromised|unrecognized sign-in|unrecognized device|unrecognized login|blocked sign-in|sign-in blocked|account locked|account has been locked|wasn't you|was not you"

const SECURITY_WARNING_SNIPPET_TERMS_ =
  'suspicious activity|suspicious sign-in|suspicious login|unauthorized access|account was compromised|account has been compromised'

const FINANCIAL_SECURITY_SENDER_DOMAINS_ =
  'chase.com|bankofamerica.com|wellsfargo.com|citi.com|citibank.com|capitalone.com|americanexpress.com|aexp.com|discover.com|usbank.com|truist.com|regions.com|pnc.com|paypal.com|venmo.com|cash.app|zellepay.com|schwab.com|fidelity.com|vanguard.com|empower.com'

const MANUAL_PAYMENT_SNIPPET_TERMS_ =
  'autopay is disabled|autopay is off|autopay is not enabled|auto-pay is off|not enrolled in autopay|please pay|pay by|pay now|payment is due|amount due|balance due|payment due|payment request|money request|sent you an invoice|sent you a money request|to avoid interruption|to avoid a late fee|to avoid late fees|manual payment'

const CAREER_SUBJECT_TERMS_ =
  'employment agreement|employment contract|offer letter|job offer|employment offer|terms of employment|independent contractor agreement|restrictive covenant|confidentiality agreement|interview confirmation|interview invitation|invitation to interview|interview with |schedule an interview|recruiter screen|phone screen|interview schedule|schedule your interview|interview availability|next round of interview|next round of interviews|round 1 interview|round 2 interview|round 3 interview|final round interview|panel interview|leadership interview|interview follow up|interview follow-up|interview debrief|next steps in the interview|update on your candidacy|update on your application|your application for|application status:'

const CAREER_SNIPPET_TERMS_ =
  'employment agreement|offer of employment|terms of employment|pleased to offer you the position|pleased to offer you|pleased to confirm our offer|congratulations on your offer|employment document|restrictive covenants agreement|interview schedule|schedule your interview|schedule an interview|interview availability|next round of interview|next round of interviews|next steps in the interview|interview with our team|candidacy for the position|your application for the position|invitation to interview|talent acquisition|reaching out regarding your application|reaching out regarding your resume|regarding your resume and application|schedule a next step interview|scheduling a next step interview'

// Generic outreach phrases ("introductory call", "opportunities at ") are
// also standard cold-sales and volunteer language, so they only count as career
// mail when the message also carries recruiting context.
const CAREER_WEAK_TERMS_ =
  'connecting on |opportunities at |introductory phone call|introductory call|time to connect regarding|discuss opportunities at|discuss the opportunity|speak with our team|discuss the role'

const CAREER_CONTEXT_TERMS_ =
  'role|position|resume|candidacy|candidate|recruiter|recruiting|recruitment|hiring|interview|job|career|talent acquisition'

const DOCUMENT_SIGNATURE_COMPLETED_TERMS_ =
  'completed: docusign|docusign: completed|has completed signing|all parties have signed|document is completed|signed copy'

const DOCUMENT_SIGNATURE_REQUEST_TERMS_ =
  'please docusign|docusign:|signature requested|sign your document|review & sign|review and sign|document for signature|ready for signature|action required: please sign|document signature required'

const DOCUMENT_SIGNATURE_REQUEST_SNIPPET_TERMS_ =
  'please docusign|docusign has sent you|invited you to sign|view and sign|signature is requested|action required: please sign|has requested your signature'

const TAX_AUTHORITY_SUBJECT_TERMS_ =
  'notice from the alabama department of revenue|alabama department of revenue|my alabama taxes|department of revenue|state tax notice|irs notice|tax correspondence|notice of deficiency|notice of assessment|tax assessment|cp2000|cp504|1099-g notice'

const WEALTH_ADVISORY_SUBJECT_TERMS_ =
  'donor-advised|donor advised|fidelity charitable|appreciated shares|stock gift|in-kind stock|backdoor roth|roth ira|ira contribution|brokerage statement|holding report|gain/loss report|unrealized gain|tax-loss harvesting|personal strategy|financial strategy|wealth management'

const WEALTH_ADVISORY_SNIPPET_TERMS_ =
  'donor-advised|donor advised|fidelity charitable|pershing|unrealized gain|appreciated shares|holding report|backdoor roth|roth ira|personal strategy|wealth management|financial advisor|shares to give|in-kind contribution'

const EVENT_INVITATION_TERMS_ =
  "you're invited|you are invited|invitation to|invitation:|invited you to|join us for|rsvp to|please rsvp|rsvp by|your invitation|has rsvp'd|has rsvpd|rsvpd|rsvp update|rsvp confirmation|will attend|attending|guest list update|responded to your invitation|new message on invitation|cannot attend|declined invitation|accepted invitation|view invitation|view your invitation"

const EVENT_INVITATION_SNIPPET_TERMS_ =
  "you're invited|you are invited|invited you to|invitation to|has invited you|rsvp to|please rsvp|has rsvp'd|has rsvpd|will attend|cannot attend|attending|guest list|responded to your invitation|view invitation|view details & rsvp|view details and rsvp|see invitation"

const NONPROFIT_ACTIONABLE_TERMS_ =
  'please confirm|confirm your|please reply|please respond|reply required|response required|rsvp|action required|action needed|your shift|volunteer shift|can you attend|are you able|need your|urgent'

const SAAS_ACTIONABLE_TERMS_ =
  'payment failed|payment failure|payment declined|payment method|update your payment|billing issue|past due|suspend|suspension|action required|action needed|urgent'

const SCHOOL_TRAVEL_ACTIONABLE_TERMS_ =
  'passport|your booking|your booked|booked tour|payment due|balance due|final payment|invoice|itinerary|action required|action needed|please confirm|please reply|please respond|reply required|response required|urgent|by friday|deadline'

const SCHOOL_TRAVEL_SOLICITATION_TERMS_ =
  'interest meeting|informational meeting|information meeting|enrollment discount|early enrollment|trip to |school travel|educational tour|travel program|join us|learn more|webinar|open house'

const SOCIAL_DIRECT_MESSAGE_TERMS_ =
  'sent you a message|sent you an inmail|new message|messaged you|replied to your|direct message|inmail|discuss a role|engineering role|open role|job opportunity|career opportunity|recruiter|hiring manager|are you available|would you be open|can we chat|schedule a call|quick call|please reply|please respond'

const CUSTOM_RULE_MATCHERS_ = {
  nonprofit: function (ctx) {
    // Sender membership alone is not broadcast evidence: direct, actionable
    // correspondence (e.g. shift confirmations) falls through to Gemini.
    const looksActionable =
      containsAny_(ctx.subLower, NONPROFIT_ACTIONABLE_TERMS_) ||
      containsAny_(ctx.snipLower, NONPROFIT_ACTIONABLE_TERMS_)
    if (looksActionable) return false
    return (
      matchesSenderDomain_(
        ctx.sender,
        'charitywater.org|compassion.com|worldvision.org'
      ) ||
      matchesSenderDomain_(
        ctx.sender,
        ctx.configTerms.nonprofitSenderDomains
      ) ||
      containsAny_(ctx.subLower, ctx.configTerms.nonprofitSubjectTerms) ||
      (containsAny_(ctx.sLower, 'newsletter|update|impact') &&
        containsAny_(
          ctx.subLower,
          'impact update|ministry update|community update'
        ))
    )
  },
  saasPlan: function (ctx) {
    return (
      containsAny_(
        ctx.subLower,
        'trial is ending|trial ending|trial will expire|trial expired|trial expiration|free trial is ending|free trial ends'
      ) ||
      (ctx.subLower.indexOf('aws') !== -1 &&
        containsAny_(
          ctx.subLower,
          'upgraded to a paid plan|free plan is ready'
        )) ||
      ((matchesSenderDomain_(
        ctx.sender,
        'aws.com|amazonaws.com|digitalocean.com|cloudflare.com|openai.com|anthropic.com|supabase.com|neon.tech'
      ) ||
        ctx.sLower.indexOf('azure') !== -1) &&
        containsAny_(
          ctx.subLower,
          'upgraded to a paid plan|free plan is ready|free tier|startup credits|account plan'
        ))
    )
  },
  schoolBroadcast: function (ctx) {
    // The ParentSquare platform sends both broadcasts and individual teacher
    // requests, so it needs broadcast evidence: actionable messages fall
    // through to Gemini.
    const isParentSquare =
      matchesSenderDomain_(ctx.sender, 'parentsquare.com') &&
      !containsAny_(ctx.subLower, SCHOOL_ACTIONABLE_TERMS_) &&
      !containsAny_(ctx.snipLower, SCHOOL_ACTIONABLE_TERMS_)
    return (
      ctx.isBrightArrow ||
      ((ctx.isSchoolDomain || isParentSquare) &&
        (ctx.isBroadcastSubject || isParentSquare))
    )
  },
  schoolTravel: function (ctx) {
    // Sender membership alone is not solicitation evidence: actionable booking
    // correspondence (e.g. passport details) falls through to Gemini.
    const looksActionable =
      containsAny_(ctx.subLower, SCHOOL_TRAVEL_ACTIONABLE_TERMS_) ||
      containsAny_(ctx.snipLower, SCHOOL_TRAVEL_ACTIONABLE_TERMS_)
    const hasSolicitation =
      containsAny_(ctx.subLower, SCHOOL_TRAVEL_SOLICITATION_TERMS_) ||
      containsAny_(ctx.snipLower, SCHOOL_TRAVEL_SOLICITATION_TERMS_)
    return (
      (!looksActionable &&
        hasSolicitation &&
        matchesSenderDomain_(
          ctx.sender,
          'ef.com|eftours.com|worldstrides.com|explorica.com|acis.com'
        )) ||
      (containsAny_(ctx.subLower, 'trip to |school travel|educational tour') &&
        containsAny_(
          ctx.subLower,
          'interest meeting|informational meeting|rsvp|enrollment discount'
        ))
    )
  },
  bankRate: function (ctx) {
    // Generic phrases like "rate increase" need banking evidence, and personal
    // or actionable requests (e.g. approvals) fall through to Gemini.
    const bankingContext =
      'apy|savings|checking|bank|interest rate|annual percentage|cash account|money market|certificate of deposit|yield'
    const actionableTerms =
      'please reply|reply today|your approval|approve|action required|please confirm|schedule your|invoice|quote'
    const hasBankingContext =
      containsAny_(ctx.subLower, bankingContext) ||
      containsAny_(ctx.snipLower, bankingContext) ||
      containsAny_(ctx.sLower, bankingContext)
    const looksActionable =
      containsAny_(ctx.subLower, actionableTerms) ||
      containsAny_(ctx.snipLower, actionableTerms)
    return (
      hasBankingContext &&
      !looksActionable &&
      (containsAny_(
        ctx.subLower,
        'higher apy|apy has increased|apy increased|earns a higher apy|rate increase|rate decrease|rate update|rates are changing|yield update|interest rate increase|savings rate increase|annual percentage yield'
      ) ||
        (ctx.subLower.indexOf('rate change') !== -1 &&
          containsAny_(ctx.subLower, 'apy|cash|savings|interest')))
    )
  },
  policyUpdate: function (ctx) {
    const policySubjects =
      'terms of service|privacy policy|terms and conditions|terms of use|user agreement|privacy notice|policy update|updates to our terms|updates to our privacy|arbitration clause|arbitration terms|consumer privacy'
    const legalActionTerms =
      'please review|for your review|please reply|your approval|please sign|sign and return|attached is|see attached|settlement|retainer|counsel|attorney|lawyer|subpoena|deposition|litigation|petition|decree|redline|draft|action required|urgent'
    const broadcastTerms =
      'no-reply|noreply|do-not-reply|donotreply|notifications@|updates@|privacy@|policy@|support@|info@|news@|hello@|notify@|mailer@|updates to our|updating our|we are updating|changes to our|revised terms of service|updated privacy policy|annual privacy notice'
    return (
      containsAny_(ctx.subLower, policySubjects) &&
      !containsAny_(ctx.sLower, 'lawyer|attorney|counsel|esq') &&
      !containsAny_(ctx.subLower, legalActionTerms) &&
      !containsAny_(ctx.snipLower, legalActionTerms) &&
      (containsAny_(ctx.sLower, broadcastTerms) ||
        containsAny_(ctx.subLower, broadcastTerms) ||
        containsAny_(ctx.snipLower, broadcastTerms))
    )
  },
}

/**
 * Declarative deterministic rule specifications.
 * Format: mode::domains::addresses::senderTerms::subjectTerms::excludeSubject::domain::subLabel::category::action::confidence::reasoning::summary
 */
const DETERMINISTIC_RULE_SPECS_ = [
  'any::::::::your day ahead::::01_Household::Household/Property::Updates::archive::0.99::Daily Digest::Automated daily agenda digest routed to Updates.',
  'sender+sub::amazon.com|hp.com|brother.com|canon.com|epson.com::auto-reorder@amazon.com|dash@amazon.com::instantink::time to order the|time to reorder|smart reorder|auto-reorder|replenishment|low ink|ink alert|toner low|toner alert|toner for your|replacement filter|reorder your::::01_Household::Household/Supplies::Updates::archive::0.99::Smart Reorder::Automated smart reorder or consumable replenishment alert routed to Updates.',
  'any::broodminder.com|mybroodminder.com::::broodminder|mybroodminder::hive alert|events in your apiaries|events in your apiary|event in your apiaries|event in your apiary|apiary alert|apiary event::::07_Community_NonProfit::Projects/Telemetry::Updates::archive::0.99::BroodMinder Telemetry::Automated hive and apiary telemetry alert routed to Projects/Telemetry.',
  'any::qnap.com::::qts notification|notificationcenter::[qnap|qts notification|qvr pro|qulog::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::QNAP Telemetry::QNAP NAS system health, RAID, backup, or QVR surveillance telemetry alert routed to Tech/Alerts.',
  'any::ui.com|ubnt.com::::::unifi::verification code|mfa|one-time|security code::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::UniFi Telemetry::UniFi Dream Machine or network infrastructure alert routed to Tech/Alerts.',
  'any::nabucasa.com|home-assistant.io::::::home assistant::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Home Assistant Telemetry::Home Assistant or Nabu Casa cloud telemetry/subscription alert routed to Tech/Alerts.',
  'custom:nonprofit::::::::::::07_Community_NonProfit::NonProfit/General::Updates::archive::0.98::NonProfit Impact Newsletter::Community non-profit organization newsletter, Bible study digest, or project impact update routed to Updates.',
  'any::linear.app::::::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Linear Alert::Linear task and project notification digest routed to Tech/Alerts.',
  'any::notifications.cubic.dev|cubic.dev::::cubic::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Cubic Code Review::Cubic AI automated code review notice routed to Tech/Alerts.',
  'any::::notifications@github.com::::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::GitHub Alert::GitHub CI/CD workflow run or notification routed to Tech/Alerts.',
  'any::sonarcloud.io|sentry.io|vercel.com::noreply-apps-scripts-notifications@google.com::::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Developer Monitoring Alert::CI/CD code quality, error monitoring, or deployment alert routed to Tech/Alerts.',
  'any::::googleaistudio-noreply@google.com::::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Google AI Studio Alert::Google AI Studio API quota, model deprecation, or project update routed to Tech/Alerts.',
  'any::updates.codeant.ai|codeant.ai::::::::::::::Promotions::archive::0.98::DevTool Promo::Developer tooling promotional or product feature announcement routed to Promotions.',
  'any::::calendar-notification@google.com::::::::01_Household::Household/Property::Updates::archive::0.99::Calendar Notification::Google Calendar event reminder notification routed to Updates.',
  'custom:saasPlan::::::::::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::SaaS / Cloud Plan Alert::Cloud provider tier status, SaaS trial expiration, or account plan notification routed to Tech/Alerts.',
  'any::pypi.org|npmjs.com|docker.com|crates.io::::::[pypi]|trusted publisher::::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.99::Package Registry Alert::Package repository publishing, release, or trusted publisher notification routed to Tech/Alerts.',
  'any::::::::you shared some google account data with|google account data with|granted access to your google account|third-party access|app access granted::::05_Tech_Infrastructure::Tech/Security::Primary::keep::1::Third-Party Authorization Shield::Third-party application account data sharing or authorization notice preserved in Primary Inbox as security warning.',
  'any::::::::verification code|security code|one-time passcode|one-time password|your login code|new sign-in|signed in from a new|new device signed in|sign-in from new device|security alert for your|password changed|password reset confirmation::::05_Tech_Infrastructure::Tech/Security::Updates::archive::0.99::Authentication/Sign-in Ping::Automated authentication verification code or device sign-in alert routed to Tech/Security.',
  'sender+sub::cvs.com|walgreens.com|questdiagnostics.com|labcorp.com|zocdoc.com|athenahealth.com::::mychart|cvshealth::prescription is ready|prescription ready|rx is ready|rx ready::picked up|already picked up|has been picked up|was picked up|delivered::04_Family_Health::Family/Health-Medical::Primary::keep::0.99::Prescription Ready Alert::Pharmacy prescription ready-for-pickup notice kept in Primary Inbox as action required.',
  'sender+sub::cvs.com|walgreens.com|questdiagnostics.com|labcorp.com|zocdoc.com|athenahealth.com::::mychart|cvshealth::appointment reminder|upcoming appointment|appointment confirmation|appointment is confirmed|refill reminder|refill confirmation|prescription picked up|order picked up::action required|abnormal|urgent|past due|overdue|prescription is ready|prescription ready|ready for pickup|rx is ready|rx ready::04_Family_Health::Family/Health-Medical::Updates::archive::0.99::Healthcare/Pharmacy Alert::Automated patient portal appointment reminder or pharmacy refill confirmation notice.',
  'sender+sub::delta.com|southwest.com|aa.com|united.com|airbnb.com|vrbo.com|marriott.com|hilton.com|uber.com|lyft.com|waymo.com::::waymo::flight confirmation|flight status|boarding pass|check in for your flight|reservation confirmed|reservation confirmation|upcoming stay|trip with uber|ride with lyft|waymo ride|riding with waymo|receipt::::01_Household::Household/Travel::Updates::archive::0.99::Travel Confirmation::Travel itinerary reservation, flight check-in, or rideshare receipt.',
  'any::::::::how was your experience|how did we do|rate your recent|rate your experience|rate your stay|tell us what you think|take our survey|take our quick survey|quick survey|feedback requested|review your purchase|leave a review|your opinion matters::::::::Promotions::archive::0.99::Customer Survey::Automated post-transaction customer satisfaction feedback or survey request.',
  'any::ifttt.com|notify.mios.com::::::::::01_Household::Household/Property::Updates::archive::0.98::IFTTT / Weather Alert::Automated weather or IoT trigger notification routed to Household/Property.',
  'custom:schoolBroadcast::::::::::::04_Family_Health::Family/School-Student::Updates::archive::0.98::School Broadcast::Routine school bulletin, newsletter, BrightArrow broadcast, or ParentSquare digest routed to Updates.',
  'custom:schoolTravel::::::::::::04_Family_Health::Family/School-Student::Promotions::archive::0.99::School Travel Solicitation::Educational travel program solicitation or informational trip meeting announcement routed to Promotions.',
  'any::hello.springhealth.com|springhealth.com::::::::::04_Family_Health::Family/Health-Medical::Updates::archive::0.98::Benefits Broadcast::Routine employer healthcare benefit announcement or wellness newsletter.',
  'sender+sub::ebay.com::::::delivered|out for delivery|order confirmed|shipped::::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Order Tracking::Online order confirmation or package delivery tracking notice.',
  'sender+sub::ups.com|fedex.com|usps.com|usps.gov::::::delivered|out for delivery|tracking|scheduled delivery|package|shipment::::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Carrier Tracking::Carrier parcel shipment or package delivery notification.',
  'sender+sub::amazon.com::::::ordered:|shipped:|delivered:|refund issued|auto-reloaded::::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Amazon Routine::Routine Amazon e-commerce order, shipping, or refund update.',
  'sender+sub::chase.com|bankofamerica.com|message.att-mail.com|att-mail.com|citi.com|americanexpress.com|rocketmortgage.com|mycirclecard.target.com|$billingSenderDomains::::capitalone|spectrum|citicards::statement|autopay|payment processed|payment confirmation|payment scheduled|payment received|scheduled payment|bill is ready|bill is available|e-statement|estatement::failed|failure|declined|past due|overdue|action required|unpaid|late fee|returned payment|insufficient funds::02_Finance_Legal::Finance/Bills::Updates::archive::0.98::Routine Billing::Routine billing statement, receipt, or AutoPay confirmation.',
  'sender+sub::bcbsal.org|bcbs.com|uhc.com|aetna.com|cigna.com|humana.com::::bluecrosspayments|unitedhealthcare::explanation of benefits|claim|claims|eob::denied|denial|appeal|action required|action needed|additional information|information needed|information requested|records request|medical records|past due|overdue|balance due|amount due::02_Finance_Legal::Finance/Insurance::Updates::archive::0.99::Insurance Claim / EOB Notice::Health insurance claim processing notice or explanation of benefits (EOB) notification routed to Finance/Insurance.',
  'sender+sub::bcbsal.org|bcbs.com|uhc.com|aetna.com|cigna.com|humana.com::::bluecrosspayments|unitedhealthcare::payment|payments|premium|statement|bill|processed|receipt::failed|failure|declined|past due|overdue|action required|unpaid|late fee|returned payment|insufficient funds::02_Finance_Legal::Finance/Bills::Updates::archive::0.99::Insurance Payment Receipt::Health insurance premium payment or processing notification routed to Finance/Bills.',
  'sender+sub::geico.com|progressive.com|statefarm.com::::::auto pay|autopay|payment|bill|statement|policy document|id card::claim|adjuster|settlement|complaint|failed|failure|declined|past due|overdue|action required|unpaid|late fee|returned payment|insufficient funds::02_Finance_Legal::Finance/Bills::Updates::archive::0.99::Auto Insurance Routine Billing::Routine auto insurance billing, AutoPay notice, or policy document routed to Finance/Bills.',
  'sender+sub::chase.com|discover.com::::creditwise|creditkarma|experian|equifax|transunion|myfico|capitalone::credit score|score went up|score went down|creditwise|score changed|credit alert|credit monitoring|credit report|fico score|new credit inquiry::::02_Finance_Legal::Finance/Banking::Updates::archive::0.99::Credit Score Alert::Automated credit score update or credit monitoring notification routed to Updates.',
  'custom:bankRate::::::::::::02_Finance_Legal::Finance/Banking::Updates::archive::0.99::Bank Rate Update::Automated bank account APY or interest rate change notification routed to Finance/Banking.',
  'custom:policyUpdate::::::::::::::::Updates::archive::0.99::Policy / Terms Update::Commercial platform terms of service, privacy policy revision, or user agreement update routed to Updates.',
  'sender+sub::paypal.com::::::receipt|payment sent|payment received|payment confirmation|payment processed|transaction|you sent|you paid|you received|authorized|usd::request|requested|invoice|bill|due|overdue|past due|action required|action needed|failed|failure|declined|unpaid|dispute|unauthorized|suspicious|late fee|returned payment|insufficient funds::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Payment Receipt::Electronic payment transaction receipt or transfer confirmation.',
  'sender+sub::homedepot.com::::::order|receipt|picked up|ready for pickup::::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Retail Order / Receipt::Home Depot store receipt or order pickup confirmation.',
  'sender+sub::target.com|costco.com|bestbuy.com|walmart.com::::::order|receipt|ready for pickup|picked up|shipped|delivered::::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Retail Order / Receipt::Retail store order confirmation, receipt, or pickup notice.',
  'sender+sub::github.com|stripe.com|cloudflare.com|digitalocean.com|anthropic.com|openai.com::::::payment receipt|payment received|billing receipt|subscription receipt|receipt for|your receipt::failed|failure|declined|past due|overdue|action required|action needed|unpaid|dispute|unauthorized|suspicious|late fee|returned payment|insufficient funds::02_Finance_Legal::Finance/Purchases::Updates::archive::0.98::Developer Platform Payment Receipt::Developer platform or cloud service subscription payment receipt routed to Finance/Purchases.',
  "sender+sub::email.claude.com|claude.ai|anthropic.com|openai.com::::::what’s new|whats new|what's new|release notes|introducing claude|introducing chatgpt|introducing gpt|introducing o1|introducing canvas|introducing projects|introducing models|introducing feature|introducing new|new in claude|changelog|product update::security|verify|verification|password|login|sign-in|invoice|receipt|billing|payment::05_Tech_Infrastructure::Tech/Alerts::Updates::archive::0.98::AI Platform Product Update::AI platform product release notes, changelog, or feature announcement routed to Tech/Alerts.",
  'sender+sub::ereceiptshell.com|autozone.com|advanceautoparts.com|rockauto.com|discounttire.com|tirerack.com::::shell e-receipt::receipt|purchase|order|fuel|tire|tires|appointment::::03_Vehicles::Vehicles/Maintenance::Updates::archive::0.99::Vehicle Fuel/Maintenance Receipt::Automated vehicle fuel purchase receipt or parts order confirmation routed to Vehicles/Maintenance.',
  'sender+sub::evite.com|paperlesspost.com|punchbowl.com|partiful.com|eventbrite.com::::::sale|deal|discount|% off|promo|templates|browse|ideas|invitation designs|holiday collection|cards collection|trending events|popular events|events near you|events in |recommended for you|events you may like|top picks for you|discover events|things to do::::::::Promotions::archive::0.98::Event Platform Promo::Event platform promotional marketing or card template sale routed to Promotions.',
  "sender+sub::eventbrite.com::::::your tickets for|order confirmation for|you're going to|you are going to|registration confirmation|ticket confirmation|tickets for your upcoming::::01_Household::Household/General::Updates::archive::0.99::Event Registration / Tickets::Event ticket or registration confirmation notice routed to Updates.",
  'any::nytimes.com|nextdoor.com|substack.com|redditmail.com|daily.therundown.ai|therundown.ai|mail.instagram.com|instagram.com|facebookmail.com|linkedin.com|pinterest.com|quora.com|youtube.com|twitter.com|x.com::::the passion translation|aibreakfast::::sent you a message|sent you an inmail|new message|messaged you|replied to your|direct message|inmail|security|verify|verification|password|login|sign-in|action required|urgent::::::Social::archive::0.98::News/Newsletter/Social::Routine media newsletter, Substack digest, social media alert, or political appeal.',
]

function evaluateDeterministicRuleSpec_(specStr, ctx, subject) {
  const parts = specStr.split('::')
  const mode = parts[0]
  const excludeTerms = parts[5]
  // Subject exclusions stay substring matches (failing open to Gemini is the
  // safe direction). Body exclusions are word-bounded and skip words that are
  // only meaningful in a subject, so routine receipt and newsletter bodies
  // ("Billing address", "national security") do not defeat the fast path.
  if (
    excludeTerms &&
    (containsAny_(ctx.subLower, excludeTerms) ||
      containsAnyWord_(ctx.snipLower, snippetExclusionTerms_(excludeTerms)))
  ) {
    return null
  }
  // Generic "bill is ready" or payment subjects can hide an outstanding manual
  // payment or money request; let those fall through to semantic classification.
  if (
    (parts[7] === 'Finance/Bills' || parts[7] === 'Finance/Purchases') &&
    containsAny_(ctx.snipLower, MANUAL_PAYMENT_SNIPPET_TERMS_)
  ) {
    return null
  }
  // Personal/direct messages or recruiter outreach on social platforms must
  // fall through to semantic classification instead of archiving as social noise.
  if (
    parts[8] === 'Social' &&
    (containsAny_(ctx.subLower, SOCIAL_DIRECT_MESSAGE_TERMS_) ||
      containsAny_(ctx.snipLower, SOCIAL_DIRECT_MESSAGE_TERMS_))
  ) {
    return null
  }
  // Actionable billing/payment failures or suspension warnings on tech/monitoring
  // platforms must fall through to semantic classification so they stay in Primary.
  if (
    parts[7] === 'Tech/Alerts' &&
    (containsAny_(ctx.subLower, SAAS_ACTIONABLE_TERMS_) ||
      containsAny_(ctx.snipLower, SAAS_ACTIONABLE_TERMS_))
  ) {
    return null
  }
  let matched = false
  if (mode.indexOf('custom:') === 0) {
    matched = CUSTOM_RULE_MATCHERS_[mode.slice(7)](ctx)
  } else {
    const domainTerms = String(parts[1] || '').replace(
      /\$(\w+)/g,
      function (_m, key) {
        return (ctx.configTerms && ctx.configTerms[key]) || ''
      }
    )
    const senderHit =
      matchesSenderDomain_(ctx.sender, domainTerms) ||
      matchesSenderAddress_(ctx.sender, parts[2]) ||
      containsAny_(ctx.sLower, parts[3])
    // In 'any' mode the subject alone decides, from any sender, so it must
    // match on word boundaries ("unifi" must not catch "Unified School District").
    const subjectHit =
      mode === 'sender+sub'
        ? containsAny_(ctx.subLower, parts[4])
        : containsAnyWord_(ctx.subLower, parts[4])
    matched =
      mode === 'sender+sub' ? senderHit && subjectHit : senderHit || subjectHit
  }
  if (!matched) return null
  return makeDeterministicResult_(
    parts[6] || null,
    parts[7] || null,
    parts[8],
    parts[9],
    Number.parseFloat(parts[10]),
    subject,
    parts[12],
    parts[11]
  )
}

/**
 * Chooses the canonical domain and sub-label for a signature request or
 * completion notice from its content, so school permission slips, medical
 * consents and offer letters are not all filed as legal documents.
 *
 * @param {string} subLower - Lowercased subject
 * @param {string} snipLower - Lowercased body snippet
 * @returns {string[]} [canonicalDomain, subLabel]
 */
function signatureDocumentFiling_(subLower, snipLower) {
  const text = subLower + ' ' + snipLower
  if (
    containsAnyWord_(
      text,
      'offer letter|employment|onboarding|new hire|i-9|w-4|independent contractor'
    )
  ) {
    return ['06_Work_Career', 'Work/Career']
  }
  if (
    containsAnyWord_(
      text,
      'patient|medical|consent for treatment|clinic|hipaa|dental|pediatric|therapy'
    )
  ) {
    return ['04_Family_Health', 'Family/Medical']
  }
  if (
    containsAnyWord_(
      text,
      'school|student|field trip|permission slip|enrollment|teacher|camp'
    )
  ) {
    return ['04_Family_Health', 'Family/School-Student']
  }
  return ['02_Finance_Legal', 'Finance/Legal']
}

/**
 * Fast-path deterministic rule-based classifier.
 * Categorizes unambiguous broadcast feeds, machine telemetry, routine receipts,
 * and social newsletters in 0ms without consuming Gemini API quota.
 * Strictly respects safety shields (user-sent, family, and 1:1 teacher correspondence).
 *
 * @param {string} sender - Email sender header
 * @param {string} subject - Email subject line
 * @param {string} snippet - Email body snippet
 * @param {Object} [thread] - GmailThread object (for sender/reply safety checks)
 * @param {Object} [config] - Classifier configuration
 * @returns {Object|null} Classification object or null if email requires Gemini LLM reasoning
 */
function deterministicRuleClassify_(sender, subject, snippet, thread, config) {
  const sLower = (sender || '').toLowerCase()
  const subLower = (subject || '').toLowerCase()
  const snipLower = (snippet || '').toLowerCase()
  const userEmail = (
    config && config.userAccountEmail ? config.userAccountEmail : ''
  ).toLowerCase()

  // 1. Safety Shields
  let userParticipated = false
  if (thread && typeof thread.getMessages === 'function' && userEmail) {
    try {
      const msgs = thread.getMessages() || []
      for (let m = 0; m < msgs.length; m++) {
        const fromA = extractSenderAddress_(
          msgs[m] && typeof msgs[m].getFrom === 'function'
            ? msgs[m].getFrom()
            : (msgs[m] && msgs[m].from) || ''
        )
        if (fromA === userEmail.trim()) {
          userParticipated = true
          // Preserve any existing canonical filing; if the thread has not yet
          // been filed under a canonical domain, allow canonical deterministic
          // rules or Gemini semantic classification to assign one while the
          // caller keeps category='Primary' and action='keep'.
          const existingNames = (
            typeof thread.getLabels === 'function'
              ? thread.getLabels() || []
              : []
          ).map((lb) =>
            lb && typeof lb.getName === 'function' ? lb.getName() : String(lb)
          )
          const existingDomain = resolveCanonicalDomainFromLabels(
            existingNames,
            config && config.canonicalDomains
          )
          const existingSub =
            existingNames.find(
              (n) =>
                n.indexOf('/') !== -1 &&
                resolveCanonicalDomainFromLabels(
                  [n],
                  config && config.canonicalDomains
                ) === existingDomain
            ) || null
          if (existingDomain) {
            return makeDeterministicResult_(
              existingDomain,
              existingSub,
              'Primary',
              'keep',
              1.0,
              subject,
              'User-sent or replied thread preserved in Primary Inbox.',
              'User-Sent Shield'
            )
          }
          break
        }
      }
    } catch {
      // ignore thread check errors
    }
  }

  function applyUserSentShield_(res) {
    if (!userParticipated) return res
    if (!res || !res.canonicalDomain) return null
    return makeDeterministicResult_(
      res.canonicalDomain,
      res.subLabel,
      'Primary',
      'keep',
      1.0,
      subject,
      'User-sent or replied thread preserved in Primary Inbox.',
      'User-Sent Shield'
    )
  }

  // Family 1:1 Shield (configurable via config.familyEmails or customPromptRules)
  const familyList =
    config && config.familyEmails
      ? config.familyEmails.toLowerCase().split(',')
      : []
  if (
    familyList.length > 0 &&
    familyList.some(function (f) {
      return f.trim() && extractSenderAddress_(sender) === f.trim()
    })
  ) {
    return applyUserSentShield_(
      makeDeterministicResult_(
        '04_Family_Health',
        'Family/Correspondence',
        'Primary',
        'keep',
        1.0,
        subject,
        'Direct family correspondence preserved in Primary Inbox.',
        'Family 1:1 Shield'
      )
    )
  }

  // Teacher / Academic Counselor 1:1 Shield (exclude mass broadcast subjects)
  const isSchoolDomain = matchesSenderDomain_(
    sender,
    normalizeConfigTermList_(config && config.schoolDomains)
  )
  const isBrightArrow =
    matchesSenderDomain_(sender, ['brightarrow.com']) ||
    sLower.indexOf('brightarrow') !== -1
  // Urgent/actionable individual requests (conference, discipline) stay Primary even
  // when the subject also matches a broadcast term such as "attendance".
  const isActionableSchool =
    isSchoolDomain &&
    !isBrightArrow &&
    (containsAny_(subLower, SCHOOL_ACTIONABLE_TERMS_) ||
      containsAny_(snipLower, SCHOOL_ACTIONABLE_TERMS_))
  const isBroadcastSubject =
    containsAny_(subLower, SCHOOL_BROADCAST_TERMS_) && !isActionableSchool

  if (isSchoolDomain && !isBroadcastSubject && !isBrightArrow) {
    return applyUserSentShield_(
      makeDeterministicResult_(
        '04_Family_Health',
        'Family/School-Student',
        'Primary',
        'keep',
        1.0,
        subject,
        'Direct 1:1 teacher or school counselor correspondence preserved in Primary Inbox.',
        'Teacher 1:1 Shield'
      )
    )
  }

  // 06_Work_Career: Employment Agreements, Offer Letters, Employment Contracts, Recruiter Screens & Interviews
  const isAtsPlatformSender = matchesSenderDomain_(
    sender,
    'greenhouse.io|lever.co|myworkday.com|workday.com|avature.net|icims.com|smartrecruiters.com|ashbyhq.com|taleo.net'
  )
  const isCareerContent =
    containsAny_(subLower, CAREER_SUBJECT_TERMS_) ||
    containsAny_(snipLower, CAREER_SNIPPET_TERMS_) ||
    ((containsAny_(subLower, CAREER_WEAK_TERMS_) ||
      containsAny_(snipLower, CAREER_WEAK_TERMS_)) &&
      containsAnyWord_(subLower + ' ' + snipLower, CAREER_CONTEXT_TERMS_))
  const isJobAlertSpam = containsAny_(
    subLower,
    'job alert|job recommendations|recommended jobs|new jobs matching|jobs you might like'
  )

  if (isCareerContent || (isAtsPlatformSender && !isJobAlertSpam)) {
    return applyUserSentShield_(
      makeDeterministicResult_(
        '06_Work_Career',
        'Work/Career',
        'Primary',
        'keep',
        0.99,
        subject,
        'Employment agreement, offer letter, or career interview communication preserved in Primary Inbox.',
        'Career / Employment Contract Rule'
      )
    )
  }

  // 02_Finance_Legal: Document Signature Shield (DocuSign, HelloSign, Adobe Sign)
  const isDocuSignSender = matchesSenderDomain_(
    sender,
    'docusign.net|docusign.com|hellosign.com|adobesign.com|echosign.com'
  )
  const isDocuSignCompleted =
    containsAny_(subLower, DOCUMENT_SIGNATURE_COMPLETED_TERMS_) ||
    containsAny_(snipLower, DOCUMENT_SIGNATURE_COMPLETED_TERMS_)
  const isDocuSignRequest =
    containsAny_(subLower, DOCUMENT_SIGNATURE_REQUEST_TERMS_) ||
    containsAny_(snipLower, DOCUMENT_SIGNATURE_REQUEST_SNIPPET_TERMS_)

  if (isDocuSignSender && isDocuSignCompleted) {
    const filing = signatureDocumentFiling_(subLower, snipLower)
    return applyUserSentShield_(
      makeDeterministicResult_(
        filing[0],
        filing[1],
        'Updates',
        'archive',
        0.99,
        subject,
        'Completed/executed signed document notification routed to Updates.',
        'Document Signature Completed'
      )
    )
  }

  // Signature requests stay in Primary from any sender; the platform sender is
  // not required (requests also arrive from law firms and schools directly).
  if (isDocuSignRequest) {
    const filing = signatureDocumentFiling_(subLower, snipLower)
    return applyUserSentShield_(
      makeDeterministicResult_(
        filing[0],
        filing[1],
        'Primary',
        'keep',
        1.0,
        subject,
        'Document signature request preserved in Primary Inbox.',
        'Document Signature Shield'
      )
    )
  }

  // 02_Finance_Legal: Official Tax Authority Correspondence Shield
  const isTaxAuthoritySender =
    matchesSenderDomain_(
      sender,
      'irs.gov|treasury.gov|revenue.alabama.gov|myalabamataxes.alabama.gov'
    ) ||
    (matchesSenderDomain_(sender, 'alabama.gov') &&
      containsAny_(sLower, 'revenue|dor|tax')) ||
    containsAny_(sLower, 'myalabamataxes|department of revenue|tax commission')

  const hasTaxNoticeContent =
    containsAny_(subLower, TAX_AUTHORITY_SUBJECT_TERMS_) ||
    containsAny_(
      snipLower,
      'alabama department of revenue|internal revenue service|tax assessment|notice of deficiency|my alabama taxes'
    )

  if (isTaxAuthoritySender && hasTaxNoticeContent) {
    return applyUserSentShield_(
      makeDeterministicResult_(
        '02_Finance_Legal',
        'Finance/Taxes',
        'Primary',
        'keep',
        1.0,
        subject,
        'Official government tax authority correspondence or filing notice preserved in Primary Inbox.',
        'Tax Authority Correspondence Shield'
      )
    )
  }

  // 02_Finance_Legal: Wealth Management & Investment Advisory Shield (Empower, Fidelity, Vanguard, Schwab, Pershing)
  const isWealthMgmtSender = matchesSenderDomain_(
    sender,
    'empower.com|fidelity.com|vanguard.com|schwab.com|pershing.com|morganstanley.com|merrilledge.com'
  )
  const isWealthAdvisorySubject = containsAny_(
    subLower,
    WEALTH_ADVISORY_SUBJECT_TERMS_
  )
  const isWealthAdvisorySnippet = containsAny_(
    snipLower,
    WEALTH_ADVISORY_SNIPPET_TERMS_
  )
  const isWealthBroadcast = containsAny_(
    subLower + ' ' + snipLower,
    'market recap|weekly market|daily market|market update|market insights|webinar|newsletter'
  )

  if (
    isWealthMgmtSender &&
    (isWealthAdvisorySubject || isWealthAdvisorySnippet) &&
    !isWealthBroadcast
  ) {
    const isDonationOrGift = containsAny_(
      subLower + ' ' + snipLower,
      'charitable|donor-advised|donor advised|appreciated shares|stock gift'
    )
    const subLabel = isDonationOrGift
      ? 'Finance/Charitable-Donations'
      : 'Finance/Banking'
    return applyUserSentShield_(
      makeDeterministicResult_(
        '02_Finance_Legal',
        subLabel,
        'Primary',
        'keep',
        1.0,
        subject,
        'Direct wealth management or investment advisory communication preserved in Primary Inbox.',
        'Wealth Management Advisory Shield'
      )
    )
  }

  // 01_Household: Event Invitation & RSVP Shield (Evite, Paperless Post, Punchbowl, Partiful, Eventbrite)
  const isEventPlatformSender = matchesSenderDomain_(
    sender,
    'evite.com|paperlesspost.com|punchbowl.com|partiful.com|eventbrite.com'
  )
  const isInvitationOrRsvp =
    containsAny_(subLower, EVENT_INVITATION_TERMS_) ||
    containsAny_(snipLower, EVENT_INVITATION_SNIPPET_TERMS_)
  const isEventPromo = containsAny_(
    subLower,
    'sale|discount|% off|promo|special offer|holiday collection|cards collection'
  )

  if (isEventPlatformSender && isInvitationOrRsvp && !isEventPromo) {
    return applyUserSentShield_(
      makeDeterministicResult_(
        '01_Household',
        'Household/General',
        'Primary',
        'keep',
        1.0,
        subject,
        'Personal event invitation or guest RSVP notification preserved in Primary Inbox.',
        'Event Invitation Shield'
      )
    )
  }

  // Suspicious-login / account-compromise warnings need human attention, so they
  // outrank the routine authentication fast path below.
  if (
    containsAny_(subLower, SECURITY_WARNING_SUBJECT_TERMS_) ||
    containsAny_(snipLower, SECURITY_WARNING_SNIPPET_TERMS_)
  ) {
    // Card and account-fraud alerts belong with the bank, not with IT security.
    const isFinancialSecurity =
      matchesSenderDomain_(
        sender,
        FINANCIAL_SECURITY_SENDER_DOMAINS_ +
          '|' +
          normalizeConfigTermList_(config && config.billingSenderDomains)
      ) ||
      containsAnyWord_(
        subLower + ' ' + snipLower,
        'charge|charges|transaction|transactions|purchase|debit card|credit card|your card|card ending|withdrawal|transfer'
      )
    return applyUserSentShield_(
      makeDeterministicResult_(
        isFinancialSecurity ? '02_Finance_Legal' : '05_Tech_Infrastructure',
        isFinancialSecurity ? 'Finance/Banking' : 'Tech/Security',
        'Primary',
        'keep',
        0.99,
        subject,
        isFinancialSecurity
          ? 'Possible fraudulent charge or account-security alert from a financial institution preserved in Primary Inbox.'
          : 'Suspicious sign-in or account-security warning preserved in Primary Inbox.',
        'Security Warning Shield'
      )
    )
  }

  // 2. Deterministic Feeds & Broadcasts
  const ruleContext = {
    sender: sender,
    sLower: sLower,
    subLower: subLower,
    snipLower: snipLower,
    isSchoolDomain: isSchoolDomain,
    isBrightArrow: isBrightArrow,
    isBroadcastSubject: isBroadcastSubject,
    configTerms: {
      billingSenderDomains: normalizeConfigTermList_(
        config && config.billingSenderDomains
      ),
      nonprofitSenderDomains: normalizeConfigTermList_(
        config && config.nonprofitSenderDomains
      ),
      nonprofitSubjectTerms: String(
        (config && config.nonprofitSubjectTerms) || ''
      )
        .split(/[,|]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
        .join('|'),
      promoSenderTerms: normalizeConfigTermList_(
        config && config.promoSenderTerms
      ),
    },
  }
  for (let r = 0; r < DETERMINISTIC_RULE_SPECS_.length; r++) {
    const ruleHit = applyUserSentShield_(
      evaluateDeterministicRuleSpec_(
        DETERMINISTIC_RULE_SPECS_[r],
        ruleContext,
        subject
      )
    )
    if (ruleHit) return ruleHit
  }

  // Retail & E-Commerce Marketing Blasts
  // Household-specific promotional senders (e.g. local studios/clubs) are configured
  // via PROMO_SENDER_TERMS; operational schedule/curriculum mail from them is exempt.
  const isConfiguredPromoSender = containsAny_(
    sLower,
    ruleContext.configTerms.promoSenderTerms
  )
  const isConfiguredPromoOperational =
    isConfiguredPromoSender &&
    /\b(curriculum|schedule|testing|belt|forms?)\b/i.test(
      (subject || '') + ' ' + (snippet || '')
    )

  const isPromoSubject =
    /\b(sale|\d+%\s*off|deal of the day|daily deals?|clearance|limited time offer|coupon|promo code|shop now|shop today|exclusive offer|special offer|flash sale|black friday|cyber monday|memorial day sale|labor day sale|presidents day sale|discount|save \$\d+|save up to|free shipping|buy one get one|bogo|don't miss out|last chance to save|doorbusters?|rewards balance|earn bonus points|member exclusive|weekly ad|new arrivals)\b/i.test(
      (subject || '') + ' ' + (snippet || '')
    )
  const isMarketingSender =
    /\b(promotions|promo|deals|marketing|offers|newsletter|news|store|shop|rewards)@/i.test(
      sLower
    )
  const isNonTransactional =
    !containsAny_(
      subLower,
      'order|receipt|invoice|statement|autopay|tracking|shipped|delivered|action required|verify|security|support|case|ticket|return|refund|appointment|recall|warranty|proposal|estimate|quote|contract|agreement'
    ) &&
    !containsAny_(
      snipLower,
      'proposal|estimate|quote|contract|agreement|please confirm|please reply|please respond|action required|attached is'
    )

  const isRetailVendor =
    matchesSenderDomain_(
      sender,
      'target.com|costco.com|bestbuy.com|walmart.com|doordash.com|kohls.com|samsclub.com|em1.cloudflare.com'
    ) ||
    containsAny_(
      sLower,
      'lowes|mannlake|urotuning|ray-ban|americanmeadows|foxhound|bhphotovideo|starbucks|trailerparts|hillco'
    )

  if (
    !userParticipated &&
    isNonTransactional &&
    (((isRetailVendor || isMarketingSender) && isPromoSubject) ||
      (isRetailVendor && isMarketingSender) ||
      (isConfiguredPromoSender && !isConfiguredPromoOperational))
  ) {
    return makeDeterministicResult_(
      null,
      null,
      'Promotions',
      'archive',
      0.98,
      subject,
      'Commercial vendor retail promo, discount, or marketing announcement.',
      'Retail Promo'
    )
  }

  return null
}

/**
 * Processes a batch of Gmail threads: classify, label, and optionally create filters.
 *
 * @param {Object[]} threads - Array of GmailThread objects
 * @param {Object} config - Classifier configuration
 * @param {Object} services - Injected GAS services: { GmailApp, UrlFetchApp, Gmail }
 * @returns {Object[]} Array of result objects describing outcome per thread
 */
function processThreadBatch(threads, config, services) {
  threads = sortThreadsByLastMessageDate_(threads)
  const processedLabel = ensureGmailLabel(
    config.processedLabel,
    services.GmailApp
  )
  if (!processedLabel) {
    console.error(
      '[processThreadBatch] Processed label unavailable; aborting batch to avoid reprocessing.'
    )
    return []
  }
  const results = []

  threads.forEach(function (thread) {
    const threadId =
      typeof thread.getId === 'function'
        ? thread.getId()
        : thread.id || 'unknown'
    const messages =
      typeof thread.getMessages === 'function' ? thread.getMessages() : []
    if (!messages || messages.length === 0) {
      results.push({ threadId: threadId, status: 'empty' })
      return
    }

    const latestMsg = messages[0]
    const sender =
      typeof latestMsg.getFrom === 'function'
        ? latestMsg.getFrom()
        : latestMsg.from || ''
    const subject =
      typeof latestMsg.getSubject === 'function'
        ? latestMsg.getSubject()
        : latestMsg.subject || ''
    let bodySnippet =
      typeof latestMsg.getPlainBody === 'function'
        ? latestMsg.getPlainBody().substring(0, 1200)
        : latestMsg.snippet || ''
    bodySnippet = enrichSnippetWithAttachments_(bodySnippet, latestMsg)

    let classification = deterministicRuleClassify_(
      sender,
      subject,
      bodySnippet,
      thread,
      config
    )
    if (!classification) {
      classification = classifyEmailWithGemini(
        config,
        sender,
        subject,
        bodySnippet,
        services.UrlFetchApp
      )
    }
    if (!classification) {
      console.log('[processThreadBatch] Could not classify thread:', threadId)
      results.push({ threadId: threadId, status: 'unclassified' })
      return
    }

    console.log(
      '[processThreadBatch] Classified as:',
      classification.canonical_label,
      '(Confidence:',
      classification.confidence,
      ')'
    )

    var primaryTag = classification.subLabel
    if (!primaryTag || isRootDomainLabel(primaryTag)) {
      var dom = classification.canonicalDomain || classification.canonical_label
      primaryTag = (dom && DEFAULT_DOMAIN_SUBLABEL_MAP[dom]) || dom || null
    }

    var categoryLabel = null
    if (primaryTag) {
      categoryLabel = ensureGmailLabel(
        primaryTag,
        services.GmailApp,
        services.Gmail
      )
      if (!categoryLabel) {
        console.error(
          '[processThreadBatch] Failed to create category label:',
          primaryTag
        )
        results.push({
          threadId: threadId,
          status: 'label_creation_failed',
        })
        return
      }
    }

    if (typeof cleanConflictingLabels === 'function') {
      cleanConflictingLabels(
        thread,
        classification.canonicalDomain || classification.canonical_label,
        primaryTag,
        config
      )
    }

    classification = withEffectiveSubLabel_(classification, primaryTag)

    if (categoryLabel) {
      thread.addLabel(categoryLabel)
    }
    thread.addLabel(processedLabel)

    // Category-Driven Action Invariant:
    // Primary belongs in the Action Queue (Inbox).
    // Non-Primary categories (Updates, Promotions, Social, Forums) are Informational Streams
    // that bypass the Primary Inbox — subject to the same destructive-action
    // shield (confidence + user participation) as the main processing path.
    const wantsArchive =
      classification.action === 'archive' ||
      (Boolean(classification.category) &&
        classification.category !== 'Primary' &&
        classification.action !== 'trash')

    if (
      classification.category &&
      classification.action !== 'trash' &&
      typeof setGmailCategoryTab === 'function'
    ) {
      setGmailCategoryTab(thread, classification.category, services.Gmail)
    }

    let archived = false
    if (wantsArchive && typeof thread.moveToArchive === 'function') {
      const userSent = isThreadSentOrRepliedByUser(
        thread,
        config.userAccountEmail
      )
      const archiveAllowed = isDestructiveActionAllowed_({
        action: 'archive',
        confidence: classification.confidence,
      })
      if (!userSent && archiveAllowed) {
        thread.moveToArchive()
        archived = true
      } else {
        console.warn(
          '[processThreadBatch] Shield: Skipped archive for thread ' +
            threadId +
            (userSent
              ? ' (user sent or replied).'
              : ' (low/invalid confidence ' + classification.confidence + ').')
        )
      }
    }

    let filterCreated = false
    if (
      primaryTag &&
      classification.confidence >= config.autoFilterConfidenceThreshold
    ) {
      filterCreated = createPermanentGmailFilter(
        sender,
        primaryTag,
        services.Gmail,
        services.GmailApp
      )
    }

    const savedAttachments = persistCanonicalAttachmentsToDrive(
      thread,
      classification,
      config,
      services
    )

    if (savedAttachments && savedAttachments.hadErrors) {
      // Persistence failed: withhold Processed and queue a durable retry
      try {
        if (typeof thread.removeLabel === 'function') {
          thread.removeLabel(processedLabel)
        }
        const retryObj = ensureGmailLabel(
          config.retryLabel || 'AI/Needs-Retry',
          services.GmailApp,
          services.Gmail
        )
        if (retryObj && typeof thread.addLabel === 'function') {
          thread.addLabel(retryObj)
        }
      } catch (retryErr) {
        console.warn(
          '[processThreadBatch] Failed to queue attachment retry: ' +
            retryErr.message
        )
      }
      results.push({
        threadId: threadId,
        status: 'attachment_persistence_failed',
        label: classification.canonical_label,
        confidence: classification.confidence,
        archived: archived,
        filterCreated: filterCreated,
        savedAttachments: savedAttachments,
      })
      return
    }

    results.push({
      threadId: threadId,
      status: 'classified',
      label: classification.canonical_label,
      confidence: classification.confidence,
      archived: archived,
      filterCreated: filterCreated,
      savedAttachments: savedAttachments,
    })
  })

  return results
}

/**
 * Formats one ingested-email log entry. When `sourceRef` is given (e.g.
 * "gmail thread=<id> msg=<id>"), an invisible HTML-comment marker is appended so
 * idempotency keys on the message itself rather than on generated prose, which
 * changes between runs and collides for same-day lookalike receipts.
 */
function formatProgressiveDisclosureEntry(
  dateStr,
  title,
  sender,
  subject,
  summaryText,
  accountEmail,
  attachments,
  sourceRef
) {
  let entry = '\n### ' + dateStr + ' — ' + title + '\n'
  entry += '- **Account**: ' + accountEmail + '\n'
  entry += '- **From**: ' + sender + '\n'
  entry += '- **Subject**: ' + subject + '\n'
  if (summaryText) {
    entry += '- **Summary**:\n  > ' + summaryText.trim() + '\n'
  }
  if (attachments && attachments.length > 0) {
    entry += '- **Attachments**:\n'
    for (let a = 0; a < attachments.length; a++) {
      const att = attachments[a]
      if (att?.name) {
        if (att.url) {
          entry += '  - [' + att.name + '](' + att.url + ')\n'
        } else {
          entry += '  - ' + att.name + '\n'
        }
      }
    }
  }
  if (sourceRef) {
    entry += '<!-- source: ' + sanitizeHtmlCommentPayload(sourceRef) + ' -->\n'
  }
  return entry
}

/**
 * Reads an integer pagination offset cursor from ScriptProperties and returns
 * a best-effort persistence helper for audit/retention batch sweeps.
 *
 * @param {Object} [services] - Optional `{ PropertiesService }`
 * @param {string} cursorKey - ScriptProperty key holding the numeric offset
 * @returns {{ offset: number, saveCursor: function(number): void }}
 */
function bindScriptOffsetCursor_(services, cursorKey) {
  const propsSvc =
    services && services.PropertiesService
      ? services.PropertiesService
      : typeof PropertiesService !== 'undefined'
        ? PropertiesService
        : null
  const props =
    propsSvc && typeof propsSvc.getScriptProperties === 'function'
      ? propsSvc.getScriptProperties()
      : null
  const saveCursor = function (value) {
    try {
      if (props && typeof props.setProperty === 'function') {
        props.setProperty(cursorKey, String(value))
      }
    } catch {
      // Best-effort cursor persistence
    }
  }
  let offset = 0
  try {
    const stored =
      props && typeof props.getProperty === 'function'
        ? Number.parseInt(props.getProperty(cursorKey), 10)
        : 0
    offset = Number.isFinite(stored) && stored > 0 ? stored : 0
  } catch {
    offset = 0
  }
  return { offset: offset, saveCursor: saveCursor }
}

/**
 * True when a sub-label is listed in config.noteExcludedSubLabels
 * (NOTE_EXCLUDED_SUBLABELS, comma-separated, case-insensitive). A trailing
 * "/*" excludes a whole branch, e.g. "Tech/Alerts,Promotions/*".
 *
 * @param {string} subLabel - Effective sub-label
 * @param {Object} config - Classifier config
 * @returns {boolean}
 */
function isSubLabelExcludedFromNotes_(subLabel, config) {
  const label = String(subLabel || '')
    .trim()
    .toLowerCase()
  if (!label) return false
  const list = String((config && config.noteExcludedSubLabels) || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
  return list.some((entry) =>
    entry.endsWith('/*')
      ? label === entry.slice(0, -2) || label.startsWith(entry.slice(0, -1))
      : label === entry
  )
}

/**
 * Returns the log-shard suffix ("2026-Q4" or "2026-11") for an entry date, or ''
 * when the date cannot be read.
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
    const m = /^(\d{4})-(\d{2})/.exec(String(entryDate || ''))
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
 * Maps a canonical domain to the note that receives its ingested log entries.
 * CUSTOM_NOTE_PATHS (JSON) wins; otherwise NOTE_LOG_SHARDING ("quarterly" or
 * "monthly") routes entries to `<domain>/activity/<shard>.md` so the domain
 * index never grows toward the GitHub Contents API's 1 MB read limit.
 *
 * @param {string} domain - Canonical domain code
 * @param {string} [_subLabel] - Unused; reserved for sub-label routing
 * @param {string|Date} [entryDate] - Entry date used to pick the shard
 * @returns {string|null} Repo-relative note path
 */
function getNotePathForDomain(domain, _subLabel, entryDate) {
  const map = {
    '01_Household': '01_Household/index.md',
    '02_Finance_Legal': '02_Finance_Legal/index.md',
    '03_Vehicles': '03_Vehicles/index.md',
    '04_Family_Health': '04_Family_Health/index.md',
    '05_Tech_Infrastructure': '05_Tech_Infrastructure/index.md',
    '06_Work_Career': '06_Work_Career/index.md',
    '07_Community_NonProfit': '07_Community_NonProfit/index.md',
  }
  let shardMode = ''
  if (typeof PropertiesService !== 'undefined') {
    try {
      const props = PropertiesService.getScriptProperties()
      const all =
        typeof props.getProperties === 'function'
          ? props.getProperties() || {}
          : {
              CUSTOM_NOTE_PATHS: props.getProperty('CUSTOM_NOTE_PATHS'),
              NOTE_LOG_SHARDING: props.getProperty('NOTE_LOG_SHARDING'),
            }
      if (all.CUSTOM_NOTE_PATHS) {
        const customMap = JSON.parse(all.CUSTOM_NOTE_PATHS)
        if (customMap && customMap[domain]) {
          return customMap[domain]
        }
      }
      shardMode = String(all.NOTE_LOG_SHARDING || '')
        .trim()
        .toLowerCase()
    } catch {
      // Fall through to default map
    }
  }
  const base = map[domain] || null
  if (base && (shardMode === 'quarterly' || shardMode === 'monthly')) {
    const suffix = noteLogShardSuffix_(entryDate, shardMode)
    if (suffix) return domain + '/activity/' + suffix + '.md'
  }
  return base
}

function formatAuditDate_(d) {
  const y = d.getFullYear()
  const m = ('0' + (d.getMonth() + 1)).slice(-2)
  const da = ('0' + d.getDate()).slice(-2)
  return y + '/' + m + '/' + da
}

function getSearchDateRange_(dateStr, days) {
  const parts = dateStr.split('-')
  const year = Number.parseInt(parts[0], 10)
  const month = Number.parseInt(parts[1], 10) - 1
  const day = Number.parseInt(parts[2], 10)
  const dt = new Date(year, month, day)

  const beforeDt = new Date(dt.getTime() + (days + 1) * 86400000)
  const afterDt = new Date(dt.getTime() - days * 86400000)

  return {
    after: formatAuditDate_(afterDt),
    before: formatAuditDate_(beforeDt),
  }
}

/**
 * Checks whether a sender matches known non-canonical newsletter or social domains.
 *
 * @param {string} sender - Raw sender header
 * @returns {boolean} True if sender is a non-canonical newsletter/social source
 */
function isNonCanonicalSender_(sender) {
  return (
    matchesSenderDomain_(sender, [
      'substack.com',
      'redditmail.com',
      'nextdoor.com',
      'facebookmail.com',
      'instagram.com',
      'twitter.com',
      'x.com',
      'pinterest.com',
      'quora.com',
    ]) || /\bnewsletters?@/i.test(String(sender || ''))
  )
}

/**
 * Checks whether a thread has been assigned a secondary Gmail category tab
 * (Updates, Promotions, Social, Forums) via user labels, thread properties,
 * or the Advanced Gmail API (`CATEGORY_*` system label IDs).
 *
 * @param {Object} thread - GmailThread or mock object
 * @param {string[]} rawLabels - User label names on the thread
 * @param {Object} [services] - Optional injected services ({ Gmail })
 * @returns {boolean} True if thread is in a secondary category stream
 */
function hasSecondaryCategory_(thread, rawLabels, services) {
  if (
    Array.isArray(rawLabels) &&
    rawLabels.some(function (l) {
      return /promotions|updates|social|forums|archive/i.test(String(l || ''))
    })
  ) {
    return true
  }

  const threadCat =
    typeof thread?.getCategory === 'function'
      ? thread.getCategory()
      : thread?.category || ''
  if (
    threadCat &&
    /promotions|updates|social|forums|CATEGORY_(UPDATES|PROMOTIONS|SOCIAL|FORUMS)/i.test(
      String(threadCat)
    )
  ) {
    return true
  }

  const gmailAdv =
    services?.Gmail || (typeof Gmail !== 'undefined' ? Gmail : null)
  const threadId =
    typeof thread?.getId === 'function' ? thread.getId() : thread?.id || ''
  if (threadId && typeof gmailAdv?.Users?.Threads?.get === 'function') {
    try {
      const threadMeta = gmailAdv.Users.Threads.get('me', threadId)
      const labelIds = [].concat(
        Array.isArray(threadMeta?.labelIds) ? threadMeta.labelIds : []
      )
      if (Array.isArray(threadMeta?.messages)) {
        for (let m = 0; m < threadMeta.messages.length; m++) {
          if (Array.isArray(threadMeta.messages[m]?.labelIds)) {
            labelIds.push(...threadMeta.messages[m].labelIds)
          }
        }
      }
      if (
        labelIds.some(function (id) {
          return /^CATEGORY_(UPDATES|PROMOTIONS|SOCIAL|FORUMS)$/i.test(
            String(id || '')
          )
        })
      ) {
        return true
      }
    } catch {
      // Non-blocking fallback when Advanced Gmail API is unavailable
    }
  }

  return false
}

/**
 * Audits a collection of processed Gmail threads for classification anomalies.
 *
 * @param {Array} threads - Array of GmailThread-like objects
 * @param {Object} config - Classifier config
 * @param {Object} [services] - Optional injected services ({ Gmail })
 * @returns {Object} report - { scannedCount, flaggedCount, findings, summary }
 */
function auditClassifications(threads, config, services) {
  const canonicalDomains = config?.canonicalDomains || [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]

  const PROMO_KEYWORDS =
    /\b(sale|\d+% off|deal of the day|clearance|limited time offer|coupon|shop now)\b/i
  const NEWSLETTER_KEYWORDS =
    /\b(weekly digest|daily digest|newsletter|roundup|top stories)\b/i
  const ORDER_KEYWORDS =
    /\b(order confirmation|your order|receipt|payment received|invoice|shipped)\b/i
  const TOS_KEYWORDS =
    /\b(terms of service|privacy policy|terms and conditions|user agreement|arbitration terms)\b/i
  const SURVEY_KEYWORDS =
    /\b(survey|feedback|net promoter|nps|rate your experience|how did we do|review us)\b/i
  const POLITICAL_KEYWORDS =
    /\b(campaign|pac|fundraiser|election|candidate|contribute now|donate to our campaign)\b/i

  const findings = []

  if (!Array.isArray(threads)) {
    return {
      scannedCount: 0,
      flaggedCount: 0,
      findings: [],
      summary: 'No threads to audit.',
    }
  }

  threads.forEach((thread) => {
    if (!thread) return
    const id =
      typeof thread.getId === 'function' ? thread.getId() : thread.id || ''
    const subject =
      typeof thread.getFirstMessageSubject === 'function'
        ? thread.getFirstMessageSubject()
        : thread.subject || ''

    let sender = ''
    if (typeof thread.getMessages === 'function') {
      const msgs = thread.getMessages()
      if (msgs && msgs.length > 0 && typeof msgs[0].getFrom === 'function') {
        sender = msgs[0].getFrom()
      }
    } else if (thread.sender) {
      sender = thread.sender
    }

    let rawLabels = []
    if (typeof thread.getLabels === 'function') {
      const labelObjs = thread.getLabels() || []
      rawLabels = labelObjs.map((l) =>
        typeof l.getName === 'function' ? l.getName() : String(l)
      )
    } else if (Array.isArray(thread.labels)) {
      rawLabels = thread.labels
    }

    const assignedCanonical = []
    rawLabels.forEach((l) => {
      if (!l || typeof l !== 'string') return
      const resolved = resolveCanonicalDomainFromLabels([l], canonicalDomains)
      if (resolved && canonicalDomains.includes(resolved)) {
        if (!assignedCanonical.includes(resolved)) {
          assignedCanonical.push(resolved)
        }
        return
      }
      const match = l.match(/^(0[1-7]_[A-Za-z_]+)/)
      if (match && canonicalDomains.includes(match[1])) {
        if (!assignedCanonical.includes(match[1])) {
          assignedCanonical.push(match[1])
        }
      }
    })

    let isInTrash = false
    if (typeof thread.isInTrash === 'function') {
      try {
        isInTrash = thread.isInTrash()
      } catch {}
    } else if (thread.isInTrash === true || thread.isTrash === true) {
      isInTrash = true
    }

    const flags = []
    const fullText = (subject + ' ' + sender).toLowerCase()
    const isReceiptOrOrder = ORDER_KEYWORDS.test(fullText)
    const isNonCanonicalStream =
      isInTrash ||
      (!isReceiptOrOrder &&
        (rawLabels.some((l) =>
          /promotions|social|forums|marketing|promo|deal|newsletter/i.test(l)
        ) ||
          isNonCanonicalSender_(sender) ||
          PROMO_KEYWORDS.test(subject) ||
          NEWSLETTER_KEYWORDS.test(subject) ||
          TOS_KEYWORDS.test(subject) ||
          SURVEY_KEYWORDS.test(subject) ||
          POLITICAL_KEYWORDS.test(subject) ||
          // Gmail system categories assigned by the processor (lazy: only when unfiled)
          (assignedCanonical.length === 0 &&
            hasSecondaryCategory_(thread, rawLabels, services))))

    // 1. Missing Domain
    if (assignedCanonical.length === 0 && !isNonCanonicalStream) {
      flags.push(
        'MISSING_CANONICAL_DOMAIN: Thread marked as processed has no canonical domain label.'
      )
    }

    // 2. Conflicting Domains
    if (assignedCanonical.length > 1) {
      flags.push(
        'CONFLICTING_DOMAINS: Multiple canonical domain labels assigned: ' +
          assignedCanonical.join(', ')
      )
    }

    // 3. Heuristic Checks
    if (ORDER_KEYWORDS.test(fullText)) {
      const hasFinanceOrHousehold = assignedCanonical.some(
        (l) =>
          l.includes('02_Finance_Legal') ||
          l.includes('01_Household') ||
          l.includes('03_Vehicles')
      )
      if (assignedCanonical.length > 0 && !hasFinanceOrHousehold) {
        flags.push(
          'SUSPICIOUS_ROUTING: Purchase/receipt keywords detected but domain is ' +
            assignedCanonical.join(', ') +
            ' instead of 02_Finance_Legal.'
        )
      }
    }

    if (PROMO_KEYWORDS.test(subject) && assignedCanonical.length > 0) {
      const hasMarketingSublabel = rawLabels.some((l) =>
        /promo|marketing|deal|coupon/i.test(l)
      )
      if (!hasMarketingSublabel) {
        flags.push(
          'PROMOTIONAL_CONTENT: Promotional sale keywords in subject tagged under core domain ' +
            assignedCanonical.join(', ') +
            ' without marketing sub-label.'
        )
      }
    }

    if (NEWSLETTER_KEYWORDS.test(subject) && assignedCanonical.length > 0) {
      const hasNewsletterSublabel = rawLabels.some((l) =>
        /newsletter|digest|news|school|student|nonprofit|community/i.test(l)
      )
      if (!hasNewsletterSublabel) {
        flags.push(
          'UNLABELED_NEWSLETTER: Generic newsletter/digest subject tagged under core domain ' +
            assignedCanonical.join(', ') +
            ' without newsletter sub-label.'
        )
      }
    }

    if (
      TOS_KEYWORDS.test(subject) &&
      assignedCanonical.some((l) => l.includes('02_Finance_Legal'))
    ) {
      flags.push(
        'COMMERCIAL_TOS_IN_LEGAL: Routine commercial terms of service/privacy policy update tagged under 02_Finance_Legal instead of non-canonical broadcast.'
      )
    }

    // 4. Drive Attachment Persistence & Tagging Check
    const driveApp =
      config?.driveApp || (typeof DriveApp !== 'undefined' ? DriveApp : null)
    if (
      driveApp &&
      assignedCanonical.length === 1 &&
      typeof thread.getMessages === 'function'
    ) {
      const domain = assignedCanonical[0]
      const subLabel =
        rawLabels.find((l) => {
          if (
            !l ||
            typeof l !== 'string' ||
            !l.includes('/') ||
            l.toLowerCase().startsWith('ai/') ||
            l.startsWith('Retention/') ||
            l.includes('Archives')
          ) {
            return false
          }
          if (/^0[1-7]_/.test(l)) {
            return l.startsWith(domain + '/')
          }
          return isSubLabelOfDomain_(l, domain)
        }) || ''
      const subfolderName = resolveTaxonomySubfolderName(
        domain,
        subLabel,
        config
      )
      const msgs = thread.getMessages() || []
      msgs.forEach((msg) => {
        const atts = getMessageAttachments_(msg)
        atts.forEach((att) => {
          if (isEligibleAttachment(att)) {
            const attName =
              typeof att.getName === 'function'
                ? att.getName()
                : att.name || 'unnamed'
            try {
              const canonicalAttName = computeMessageAttachmentName_(
                attName,
                msg,
                subject,
                services
              )
              const altNames =
                canonicalAttName !== attName ? [attName] : undefined
              // Reuse the backfill's content-matching lookup across current and legacy
              // subfolders so a legacy-folder match is not flagged as missing.
              const auditHelperFns = {
                getFileHash: config?.getFileHash || getFileHash,
                allowCrossThreadContentMatch: true,
              }
              const driveFile = findAuditAttachmentAcrossFolders_(
                {
                  domain: domain,
                  subLabel: subLabel,
                  subfolderName: subfolderName,
                  driveApp: driveApp,
                  config: config,
                },
                {
                  canonicalAttName: canonicalAttName,
                  altNames: altNames,
                  att: att,
                  threadId: id,
                  auditHelperFns: auditHelperFns,
                }
              )
              if (!driveFile) {
                flags.push(
                  'MISSING_DRIVE_ATTACHMENT: Eligible attachment "' +
                    attName +
                    '" is missing from Drive folder "' +
                    domain +
                    '/' +
                    subfolderName +
                    '".'
                )
              } else {
                const desc =
                  typeof driveFile.getDescription === 'function'
                    ? driveFile.getDescription()
                    : ''
                if (!desc || !desc.includes('[AI_INDEXED]')) {
                  flags.push(
                    'UNTAGGED_DRIVE_ATTACHMENT: Attachment "' +
                      attName +
                      '" exists in Drive but lacks [AI_INDEXED] metadata description.'
                  )
                }
              }
            } catch {
              // Non-blocking folder check
            }
          }
        })
      })
    }

    // 5. Archived from Inbox Without Action Check
    const isArchived =
      (typeof thread.isInInbox === 'function' &&
        thread.isInInbox() === false) ||
      thread.isInInbox === false
    if (isArchived && assignedCanonical.length > 0) {
      const isStarred =
        (typeof thread.isStarred === 'function' &&
          thread.isStarred() === true) ||
        thread.isStarred === true
      const userEmail = (config && config.userAccountEmail) || ''
      const isSentOrReplied =
        typeof isThreadSentOrRepliedByUser === 'function'
          ? isThreadSentOrRepliedByUser(thread, userEmail)
          : false
      const hasSecondaryCategory = hasSecondaryCategory_(
        thread,
        rawLabels,
        services
      )

      if (!isStarred && !isSentOrReplied && !hasSecondaryCategory) {
        flags.push(
          'ARCHIVED_WITHOUT_ACTION: Thread tagged under ' +
            assignedCanonical.join(', ') +
            ' was archived from Inbox without user reply or star; candidate for secondary stream routing (Updates).'
        )
      }
    }

    if (flags.length > 0) {
      findings.push({
        threadId: id,
        subject: subject,
        sender: sender,
        canonicalLabels: assignedCanonical,
        allLabels: rawLabels,
        flags: flags,
      })
    }
  })

  return {
    scannedCount: threads.length,
    flaggedCount: findings.length,
    findings: findings,
    summary:
      'Audited ' +
      threads.length +
      ' thread(s); ' +
      findings.length +
      ' anomaly flag(s) identified.',
  }
}

/**
 * Formats an audit report into a human-readable email digest or log message.
 *
 * @param {Object} report - Result from auditClassifications
 * @returns {string} Formatted digest text
 */
function formatAuditDigest(report) {
  if (!report || report.flaggedCount === 0) {
    return (
      'Gmail AI Classifier Audit: All ' +
      (report ? report.scannedCount : 0) +
      ' analyzed threads are compliant. No anomalies detected.'
    )
  }

  let text = '===================================================\n'
  text += '   GMAIL AI CLASSIFICATION AUDIT REPORT\n'
  text += '===================================================\n'
  text += report.summary + '\n\n'

  report.findings.forEach((finding, idx) => {
    if (!finding) return
    const labelsStr =
      Array.isArray(finding.canonicalLabels) &&
      finding.canonicalLabels.length > 0
        ? finding.canonicalLabels.join(', ')
        : '(none)'
    const flagsList = Array.isArray(finding.flags) ? finding.flags : []

    text +=
      idx + 1 + '. Subject: "' + (finding.subject || '(no subject)') + '"\n'
    text += '   Sender:  ' + (finding.sender || '(unknown)') + '\n'
    text += '   Labels:  ' + labelsStr + '\n'
    text += '   Flags:\n'
    flagsList.forEach((f) => {
      text += '     • ' + f + '\n'
    })
    text += '\n'
  })

  text += '---------------------------------------------------\n'
  text +=
    'Tuning Action: Update ScriptProperty CUSTOM_PROMPT_RULES to add calibrated sender rules.\n'
  text += '===================================================\n'
  return text
}

/**
 * Daily audit sweep that examines recently classified threads (default: last 2 days),
 * identifies classification anomalies, logs them, and sends an email digest.
 *
 * @param {Object} [customConfig] - Optional override configuration
 * @param {Object} [customServices] - Optional injected services (GmailApp)
 * @returns {Object} report - { scannedCount, flaggedCount, findings, summary }
 */
function auditEmailClassifications(customConfig, customServices) {
  console.log(
    '[auditEmailClassifications] Starting daily classification audit sweep...'
  )
  const services = customServices || {}
  const config = resolveEffectiveConfig_(customConfig)
  const gmail =
    services.GmailApp || (typeof GmailApp !== 'undefined' ? GmailApp : null)
  const lookback = config.auditLookbackDays || 2
  const query =
    'label:' +
    (config.processedLabel || 'Processed') +
    ' newer_than:' +
    lookback +
    'd'

  const pageSize = 50
  const maxPages =
    config.auditMaxPages && config.auditMaxPages > 0 ? config.auditMaxPages : 5
  const cursorState = bindScriptOffsetCursor_(
    services,
    'AUDIT_CLASSIFICATIONS_OFFSET'
  )
  let offset = cursorState.offset
  const saveCursor = cursorState.saveCursor

  const rawThreads = []
  const seenThreads = []
  const seenThreadIds = {}
  if (gmail && typeof gmail.search === 'function') {
    let reachedEnd = false
    for (let page = 0; page < maxPages; page++) {
      let pageThreads = gmail.search(query, offset, pageSize) || []
      if (page === 0 && pageThreads.length === 0 && offset > 0) {
        offset = 0
        pageThreads = gmail.search(query, offset, pageSize) || []
      }
      let addedOnPage = 0
      for (let i = 0; i < pageThreads.length; i++) {
        const t = pageThreads[i]
        if (!t || seenThreads.indexOf(t) !== -1) continue
        const tid = typeof t.getId === 'function' ? String(t.getId() || '') : ''
        if (tid && seenThreadIds[tid]) continue
        seenThreads.push(t)
        if (tid) seenThreadIds[tid] = true
        rawThreads.push(t)
        addedOnPage++
      }
      if (pageThreads.length < pageSize || addedOnPage === 0) {
        reachedEnd = true
        break
      }
      offset += pageThreads.length
    }
    saveCursor(reachedEnd ? 0 : offset)
  }
  const threads = sortThreadsByLastMessageDate_(rawThreads)
  console.log(
    '[auditEmailClassifications] Found ' +
      threads.length +
      ' processed thread(s) in last ' +
      lookback +
      ' day(s).'
  )

  const report = auditClassifications(threads, config, services)
  console.log('[auditEmailClassifications] ' + report.summary)

  if (report.flaggedCount > 0) {
    const digest = formatAuditDigest(report)
    console.warn('[auditEmailClassifications] Anomalies detected:\n' + digest)

    if (
      config.auditDigestEmail &&
      gmail &&
      typeof gmail.sendEmail === 'function'
    ) {
      try {
        gmail.sendEmail(
          config.auditDigestEmail,
          '[Gmail AI Classifier] Daily Classification Audit: ' +
            report.flaggedCount +
            ' anomalies detected',
          digest
        )
        console.log(
          '[auditEmailClassifications] Audit digest email sent to ' +
            config.auditDigestEmail
        )
      } catch (e) {
        console.error(
          '[auditEmailClassifications] Failed to send audit digest email:',
          e.message
        )
      }
    }
  } else {
    console.log(
      '[auditEmailClassifications] All analyzed threads are compliant with taxonomy rules.'
    )
  }

  return report
}

/**
 * Sets up a weekly cloud trigger to run purgeExpiredEmailsByRetentionPolicy every Sunday at 1:00 AM.
 */
function setupWeeklyRetentionTrigger(services) {
  const scriptApp =
    services?.ScriptApp || (typeof ScriptApp !== 'undefined' ? ScriptApp : null)
  if (!scriptApp) return
  const triggers = scriptApp.getProjectTriggers() || []
  for (let i = 0; i < triggers.length; i++) {
    if (
      triggers[i].getHandlerFunction() === 'purgeExpiredEmailsByRetentionPolicy'
    ) {
      scriptApp.deleteTrigger(triggers[i])
    }
  }

  scriptApp
    .newTrigger('purgeExpiredEmailsByRetentionPolicy')
    .timeBased()
    .onWeekDay(scriptApp.WeekDay ? scriptApp.WeekDay.SUNDAY : 1)
    .atHour(1)
    .create()

  console.log(
    '[setupWeeklyRetentionTrigger] Established weekly Sunday 1:00 AM retention cleanup trigger.'
  )
}

/**
 * Sets up a daily cloud trigger to run auditEmailClassifications every morning at 6:00 AM.
 */
function setupDailyAuditTrigger(services) {
  const scriptApp =
    services?.ScriptApp || (typeof ScriptApp !== 'undefined' ? ScriptApp : null)
  if (!scriptApp) return
  const triggers = scriptApp.getProjectTriggers() || []
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'auditEmailClassifications') {
      scriptApp.deleteTrigger(triggers[i])
    }
  }

  scriptApp
    .newTrigger('auditEmailClassifications')
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .create()

  console.log(
    '[setupDailyAuditTrigger] Established daily 6:00 AM classification audit trigger.'
  )
}

/**
 * Sets up a recurring cloud trigger to run auditEmailClassifications every 4 hours.
 */
function setupFourHourAuditTrigger(services) {
  const scriptApp =
    services?.ScriptApp || (typeof ScriptApp !== 'undefined' ? ScriptApp : null)
  if (!scriptApp) return
  const triggers = scriptApp.getProjectTriggers() || []
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'auditEmailClassifications') {
      scriptApp.deleteTrigger(triggers[i])
    }
  }

  scriptApp
    .newTrigger('auditEmailClassifications')
    .timeBased()
    .everyHours(4)
    .create()

  console.log(
    '[setupFourHourAuditTrigger] Established 4-hour classification audit trigger.'
  )
}

/**
 * Clears all active time-driven triggers for this script.
 */
function stopAllTriggers(services) {
  const scriptApp =
    services?.ScriptApp || (typeof ScriptApp !== 'undefined' ? ScriptApp : null)
  if (!scriptApp) return
  const triggers = scriptApp.getProjectTriggers() || []
  for (let i = 0; i < triggers.length; i++) {
    scriptApp.deleteTrigger(triggers[i])
  }
  console.log('[stopAllTriggers] All script triggers removed.')
}

/**
 * Creates an automatic Cloud Trigger that runs email classification every 5 minutes 24/7.
 */
function setupFiveMinuteTrigger(services) {
  const scriptApp =
    services?.ScriptApp || (typeof ScriptApp !== 'undefined' ? ScriptApp : null)
  if (!scriptApp) return
  // Only remove triggers owned by this module; preserve unrelated project triggers.
  const ownedHandlers = [
    'processEmailsWithAiClassifier',
    'purgeExpiredEmailsByRetentionPolicy',
    'auditEmailClassifications',
  ]
  const existing = scriptApp.getProjectTriggers() || []
  for (let i = 0; i < existing.length; i++) {
    if (ownedHandlers.indexOf(existing[i].getHandlerFunction()) !== -1) {
      scriptApp.deleteTrigger(existing[i])
    }
  }
  scriptApp
    .newTrigger('processEmailsWithAiClassifier')
    .timeBased()
    .everyMinutes(5)
    .create()
  setupWeeklyRetentionTrigger(services)
  setupDailyAuditTrigger(services)
  console.log(
    '[setupFiveMinuteTrigger] Successfully established 5-minute recurring cloud trigger, weekly retention trigger, and daily audit trigger.'
  )
}

/**
 * Decommissioned static filter creation helper (retained as no-op for backward compatibility).
 */
function createGmailFilterRule(_senderEmail, _targetLabelName) {
  console.log(
    '[createGmailFilterRule] Permanent filter auto-creation is permanently decommissioned. No-op.'
  )
}

// ---------------------------------------------------------------------------
// Attachment Persistence to Google Drive along Taxonomy Path
// ---------------------------------------------------------------------------

const CANONICAL_TAXONOMY_SUBFOLDERS = {
  '01_Household': [
    'Primary_House',
    'Shop_Build',
    'Rental_Property',
    'Archive_Property',
    'Bills',
    'Maintenance',
    'Reference_Library',
  ],
  '02_Finance_Legal': [
    'Taxes',
    'Insurance',
    'Insurance_EOBs',
    'Banking',
    'Legal_Court',
    'Estate_Planning',
    'Bills',
    'Purchases',
  ],
  '03_Vehicles': [
    'Car_Hunt',
    'Vehicle_Fleet',
    'Tractors_Trailers',
    'Archive_Vehicles',
    'Insurance',
    'Maintenance',
  ],
  '04_Family_Health': [
    'Family_General',
    'Kids_Students',
    'Students',
    'Adults',
    'Medical_Records',
    'Insurance_EOBs',
    'Activities_Camps',
  ],
  '05_Tech_Infrastructure': [
    'Device_Backups',
    'NAS_Backups',
    'System_Archives',
    'Tasker',
    'Hardware_Licenses',
  ],
  '06_Work_Career': ['Career_Interviews', 'Employer', 'Expenses_Admin'],
  '07_Community_NonProfit': [
    'Community_BOD',
    'Projects_Telemetry',
    'Volunteering',
  ],
}

const DEFAULT_DOMAIN_SUBLABEL_MAP = {
  '01_Household': 'Household/General',
  '02_Finance_Legal': 'Finance/Banking',
  '03_Vehicles': 'Vehicles/General',
  '04_Family_Health': 'Family/General',
  '05_Tech_Infrastructure': 'Tech/Infrastructure',
  '06_Work_Career': 'Work/General',
  '07_Community_NonProfit': 'Community/NonProfit',
}

function isRootDomainLabel(name) {
  if (!name || typeof name !== 'string') return false
  return (
    !name.includes('/') &&
    (/^0[1-7]_/.test(name) ||
      (typeof DEFAULT_DOMAIN_SUBLABEL_MAP !== 'undefined' &&
        Object.prototype.hasOwnProperty.call(
          DEFAULT_DOMAIN_SUBLABEL_MAP,
          name
        )))
  )
}

const SUBLABEL_TO_FOLDER_MAP = {
  // 01_Household
  'household/general': 'Primary_House',
  'household/property': 'Primary_House',
  'household/primary-property': 'Primary_House',
  'household/primary_house': 'Primary_House',
  'household/primary': 'Primary_House',
  'household/home-maintenance': 'Maintenance',
  'household/maintenance': 'Maintenance',
  'household/utilities': 'Bills',
  'household/bills': 'Bills',
  'household/shop': 'Shop_Build',
  'household/shop-build': 'Shop_Build',
  'household/travel': 'Primary_House',
  'household/supplies': 'Primary_House',
  'household/deliveries': 'Maintenance',
  'household/packages': 'Maintenance',

  // 02_Finance_Legal
  'finance/banking': 'Banking',
  'finance/bills': 'Bills',
  'finance/taxes': 'Taxes',
  'finance/insurance': 'Insurance',
  'finance/purchases': 'Purchases',
  'finance/legal': 'Legal_Court',
  'finance/legal_court': 'Legal_Court',
  'finance/donations': 'Taxes',
  'finance/charitable-donations': 'Taxes',
  'finance/estate-planning': 'Estate_Planning',
  'finance/estate_planning': 'Estate_Planning',

  // 03_Vehicles
  'vehicles/general': 'Maintenance',
  'vehicles/maintenance': 'Maintenance',
  'vehicles/parts-orders': 'Maintenance',
  'vehicles/insurance': 'Insurance',
  'vehicles/registration': 'Maintenance',
  'vehicles/rental-cars': 'Maintenance',
  'vehicles/car-hunt': 'Car_Hunt',
  'vehicles/car_hunt': 'Car_Hunt',

  // 04_Family_Health
  'family/general': 'Family_General',
  'family/correspondence': 'Family_General',
  'family/personal-correspondence': 'Family_General',
  'family/legal': 'Family_General',
  'family/medical': 'Medical_Records',
  'family/medical-records': 'Medical_Records',
  'family/medical-student': 'Medical_Records',
  'family/health-general': 'Medical_Records',
  'family/health-medical': 'Medical_Records',
  'family/health': 'Medical_Records',
  'family/school-student': 'Students',
  'family/parents': 'Family_General',
  'family/kids': 'Students',
  'family/kids/school': 'Students',
  'family/activities': 'Activities_Camps',
  'family/camps': 'Activities_Camps',
  'family/sisters': 'Family_General',
  'family/eob': 'Insurance_EOBs',
  'family/eobs': 'Insurance_EOBs',
  'family/insurance-eobs': 'Insurance_EOBs',
  'family/couple': 'Family_General',

  // 05_Tech_Infrastructure
  'tech/infrastructure': 'Hardware_Licenses',
  'tech/cloud': 'NAS_Backups',
  'tech/security': 'Hardware_Licenses',
  'tech/alerts': 'NAS_Backups',
  'tech/alerts-monitoring': 'NAS_Backups',
  'tech/backups': 'NAS_Backups',
  'tech/hardware': 'Hardware_Licenses',
  'tech/hardware-licenses': 'Hardware_Licenses',
  'tech/cloud-gcp': 'NAS_Backups',

  // 06_Work_Career
  'work/general': 'Career_Interviews',
  'work/career': 'Career_Interviews',
  'work/employer': 'Career_Interviews',
  'career/employer': 'Employer',
  'work/notes': 'Career_Interviews',
  'work/expenses': 'Expenses_Admin',
  'work/expenses-admin': 'Expenses_Admin',
  'work/architecture': 'Career_Interviews',

  // 07_Community_NonProfit
  'community/nonprofit': 'Community_BOD',
  'nonprofit/general': 'Community_BOD',
  'projects/charity': 'Community_BOD',
  'community/bod': 'Community_BOD',
  'projects/telemetry': 'Projects_Telemetry',
  'projects/beekeeping': 'Projects_Telemetry',
  'projects/hog': 'Community_BOD',
  'community/nonprofit-bod': 'Community_BOD',
  'community/charity': 'Community_BOD',
  'community/volunteering': 'Volunteering',
  'community/sponsorship': 'Volunteering',
}

const V2_NEW_SUBLABEL_MAP_KEYS_ = {
  'household/deliveries': true,
  'household/packages': true,
  'family/eob': true,
  'family/eobs': true,
  'family/insurance-eobs': true,
  'family/couple': true,
  'community/volunteering': true,
  'community/sponsorship': true,
}

const V2_NEW_CANONICAL_SUBFOLDERS_ = {
  Reference_Library: true,
  Insurance_EOBs: true,
  Tractors_Trailers: true,
  Archive_Vehicles: true,
  Kids_Students: true,
  Device_Backups: true,
  System_Archives: true,
  Volunteering: true,
}

function hasBuiltInSublabelMapping_(normalized, options) {
  if (!SUBLABEL_TO_FOLDER_MAP[normalized]) return false
  if (
    options &&
    options.preV2Routing === true &&
    V2_NEW_SUBLABEL_MAP_KEYS_[normalized]
  ) {
    return false
  }
  return true
}

function findCanonicalSubfolderMatch_(canonicalDomain, sanitized, options) {
  const knownSubfolders = CANONICAL_TAXONOMY_SUBFOLDERS[canonicalDomain] || []
  const preV2 = Boolean(options && options.preV2Routing === true)
  const target = sanitized.toLowerCase()
  return (
    knownSubfolders.find((sf) => {
      if (sf.toLowerCase() !== target) return false
      if (!preV2) return true
      if (V2_NEW_CANONICAL_SUBFOLDERS_[sf]) return false
      return !(canonicalDomain === '03_Vehicles' && sf === 'Insurance')
    }) || null
  )
}

/**
 * Validates whether an email classification represents a canonical domain.
 * Non-canonical emails (promotions, newsletters, spam) return null/empty for canonicalDomain.
 *
 * @param {Object} classification - Gemini classification object
 * @param {Object} [config] - Classifier configuration
 * @returns {boolean} True if canonical domain, false if non-canonical or null
 */
function isCanonicalClassification(classification, config) {
  if (!classification || typeof classification !== 'object') return false
  const domain =
    classification.canonicalDomain || classification.canonical_label
  if (!domain || typeof domain !== 'string') return false
  const trimmed = domain.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined')
    return false

  const allowedDomains = config?.canonicalDomains || [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]

  return allowedDomains.some(
    (d) => trimmed === d || trimmed.startsWith(d + '/')
  )
}

/**
 * Resolves the 2nd-level Google Drive taxonomy subfolder name given a canonical domain and sub-label.
 *
 * @param {string} canonicalDomain - e.g. "02_Finance_Legal"
 * @param {string} [subLabel] - e.g. "Finance/Banking" or "Bills"
 * @returns {string} Subfolder name
 */
function resolveTaxonomySubfolderName(canonicalDomain, subLabel, options) {
  if (subLabel && typeof subLabel === 'string') {
    const normalized = subLabel.trim().toLowerCase()
    const customMatch = matchCustomSublabelFolderMap(
      options && options.customSublabelFolderMap,
      normalized
    )
    if (customMatch) {
      return customMatch
    }

    if (hasBuiltInSublabelMapping_(normalized, options)) {
      return SUBLABEL_TO_FOLDER_MAP[normalized]
    }

    if (
      normalized.startsWith('family/kids') ||
      normalized.startsWith('family/school')
    ) {
      if (normalized.includes('health') || normalized.includes('medical')) {
        return 'Medical_Records'
      }
      return 'Students'
    }
    if (normalized.startsWith('career/')) {
      const careerPart = subLabel.split('/').slice(1).join('_').trim()
      const careerSanitized = careerPart.replace(/[-\s]+/g, '_')
      if (careerSanitized.length > 0) return 'Career_' + careerSanitized
    }
    if (
      normalized.startsWith('family/sisters') ||
      normalized.startsWith('family/parents')
    ) {
      return 'Family_General'
    }

    const parts = subLabel.split('/')
    const subPart = (parts.length > 1 ? parts[1] : parts[0]).trim()
    const sanitized = subPart.replace(/[-\s]+/g, '_')

    const match = findCanonicalSubfolderMatch_(
      canonicalDomain,
      sanitized,
      options
    )
    if (match) return match

    if (
      options &&
      options.allowDynamicSubfolders === true &&
      sanitized.length > 0
    ) {
      return sanitized
    }
  }

  const defaults = {
    '01_Household': 'Primary_House',
    '02_Finance_Legal': 'Banking',
    '03_Vehicles': 'Maintenance',
    '04_Family_Health': 'Medical_Records',
    '05_Tech_Infrastructure': 'NAS_Backups',
    '06_Work_Career': 'Career_Interviews',
    '07_Community_NonProfit': 'Community_BOD',
  }
  return defaults[canonicalDomain] || 'General'
}

/**
 * Extracts a concise organization or sender name from an RFC-5322 `From` header.
 *
 * @param {string} fromHeader - Email From header (e.g. `"Acme Insurance <noreply@acme.com>"`)
 * @returns {string} OneDrive-safe organization segment
 */
function extractSenderOrg_(fromHeader) {
  const raw = String(fromHeader || '').trim()
  if (!raw) return 'Email'

  const ltIdx = raw.indexOf('<')
  const hasAngle = ltIdx !== -1 && raw.endsWith('>')
  const displayPart = hasAngle
    ? raw.slice(0, ltIdx).replace(/["']/g, '').trim()
    : ''
  const emailPart = (hasAngle ? raw.slice(ltIdx + 1, -1) : raw)
    .trim()
    .toLowerCase()

  const genericNames = new Set([
    'no-reply',
    'noreply',
    'do-not-reply',
    'donotreply',
    'notifications',
    'notification',
    'info',
    'support',
    'billing',
    'admin',
    'service',
    'customer service',
    'mailer',
  ])

  if (
    displayPart &&
    displayPart.indexOf('@') === -1 &&
    !genericNames.has(displayPart.toLowerCase())
  ) {
    const safeDisplay = sanitizeDriveSegment(displayPart, 36)
    if (safeDisplay) return safeDisplay
  }

  const atIdx = emailPart.lastIndexOf('@')
  if (atIdx !== -1) {
    const host = emailPart.slice(atIdx + 1)
    const parts = host.split('.').filter(Boolean)
    const skipSubs = new Set([
      'mail',
      'email',
      'mg',
      'em',
      'e',
      'notify',
      'notifications',
      'noreply',
      'billing',
      'support',
      'www',
      'co',
      'com',
      'org',
      'net',
      'gov',
      'edu',
    ])
    let domainLabel = ''
    if (parts.length >= 2) {
      const candidateParts = parts.slice(0, -1).filter((p) => !skipSubs.has(p))
      domainLabel =
        candidateParts[candidateParts.length - 1] || parts[parts.length - 2]
    } else if (parts.length === 1) {
      domainLabel = parts[0]
    }
    if (domainLabel) {
      const titled = domainLabel.charAt(0).toUpperCase() + domainLabel.slice(1)
      const safeDomain = sanitizeDriveSegment(titled, 36)
      if (safeDomain) return safeDomain
    }
  }

  return sanitizeDriveSegment(raw, 36) || 'Email'
}

/**
 * Formats an email attachment filename into `YYYY-MM-DD - <Org> - <Subject>.<ext>`.
 * Preserves already-dated `YYYY-MM-DD - ...` filenames and always strips OneDrive-reserved chars.
 *
 * @param {string} originalName - Original attachment filename
 * @param {Date|string|null} messageDate - Message timestamp
 * @param {string} [senderHeader] - Email From header
 * @param {string} [subject] - Email subject or document description
 * @param {Object} [options] - Optional { Utilities, Session }
 * @returns {string} Canonical OneDrive-safe filename
 */
function resolveScriptTimeZone_(services) {
  const session =
    (services && services.Session) ||
    (typeof Session !== 'undefined' ? Session : null)
  if (session && typeof session.getScriptTimeZone === 'function') {
    const tz = session.getScriptTimeZone()
    if (tz) return tz
  }
  return 'America/Chicago'
}

function formatCanonicalAttachmentName(
  originalName,
  messageDate,
  senderHeader,
  subject,
  options
) {
  const rawName = String(originalName || 'attachment').trim()
  const dotIdx = rawName.lastIndexOf('.')
  const rawStem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName
  const rawExt = dotIdx > 0 ? rawName.slice(dotIdx).toLowerCase() : ''
  const cleanExt = rawExt.replace(/[^.a-z0-9_-]/gi, '')
  const cleanStem = sanitizeDriveSegment(rawStem, 110) || 'Attachment'

  if (/^\d{4}-\d{2}-\d{2}\s*-\s*/.test(cleanStem)) {
    return cleanStem + cleanExt
  }

  let dateObj = null
  if (messageDate instanceof Date && !Number.isNaN(messageDate.getTime())) {
    dateObj = messageDate
  } else if (messageDate && typeof messageDate === 'string') {
    const parsed = new Date(messageDate)
    if (!Number.isNaN(parsed.getTime())) dateObj = parsed
  }

  if (!dateObj) {
    return cleanStem + cleanExt
  }

  const utils =
    (options && options.Utilities) ||
    (typeof Utilities !== 'undefined' ? Utilities : null)
  let datePrefix = ''
  if (utils && typeof utils.formatDate === 'function') {
    const tz = resolveScriptTimeZone_(options)
    const formatted = String(utils.formatDate(dateObj, tz, 'yyyy-MM-dd') || '')
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
      datePrefix = formatted
    }
  }
  if (!datePrefix) {
    datePrefix = dateObj.toISOString().slice(0, 10)
  }

  const org = extractSenderOrg_(senderHeader)
  const strippedSubj = String(subject || '')
    .replace(/^(re|fwd|fw):\s*/gi, '')
    .trim()
  const cleanSubj = sanitizeDriveSegment(strippedSubj, 70)
  const genericStems =
    /^(doc|document|file|scan|scanned|img|image|attachment|download|invoice|receipt|statement|\d+)$/i
  let desc = cleanSubj || cleanStem
  if (
    cleanSubj &&
    !genericStems.test(cleanStem) &&
    cleanStem.length > 2 &&
    cleanSubj.toLowerCase().indexOf(cleanStem.toLowerCase()) === -1
  ) {
    desc = sanitizeDriveSegment(cleanSubj + ' - ' + cleanStem, 85)
  }

  return datePrefix + ' - ' + org + ' - ' + (desc || cleanStem) + cleanExt
}

/**
 * Formats a message date as yyyy-MM-dd using the same timezone policy as
 * canonical attachment filenames so metadata and filenames agree.
 */
function formatMessageDocDate_(dateObj, services) {
  const utils =
    (services && services.Utilities) ||
    (typeof Utilities !== 'undefined' ? Utilities : null)
  if (utils && typeof utils.formatDate === 'function') {
    const tz = resolveScriptTimeZone_(services)
    const formatted = String(utils.formatDate(dateObj, tz, 'yyyy-MM-dd') || '')
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted
  }
  return dateObj.toISOString().slice(0, 10)
}

function computeMessageAttachmentName_(
  rawName,
  msg,
  fallbackSubject,
  services
) {
  if (!msg || typeof msg.getDate !== 'function') {
    return rawName
  }
  const msgDate = msg.getDate()
  if (!(msgDate instanceof Date) || Number.isNaN(msgDate.getTime())) {
    return rawName
  }
  const fromHeader = typeof msg.getFrom === 'function' ? msg.getFrom() : ''
  const msgSubject =
    typeof msg.getSubject === 'function'
      ? msg.getSubject() || fallbackSubject
      : fallbackSubject
  return formatCanonicalAttachmentName(
    rawName,
    msgDate,
    fromHeader,
    msgSubject,
    services
  )
}

/**
 * Formats an `AI_INDEXED:v2` native Drive description block while preserving
 * `[AI_INDEXED]`, `Domain:`, `Sub-label:`, and `Thread-ID:` lines for v1 readers.
 *
 * @param {Object} meta - Tag metadata fields
 * @returns {string} Multi-line description block
 */
function formatAiDescriptionBlock_(meta) {
  const m = meta || {}
  const lines = [
    '[AI_INDEXED] [AI_INDEXED:v2] ' + (m.indexedAt || new Date().toISOString()),
    'Domain: ' + (m.domain || ''),
    'Sub-label: ' + (m.subLabel || ''),
    'Source: ' + (m.source || 'Gmail Attachment'),
  ]
  if (m.org) lines.push('Org: ' + m.org)
  if (m.docDate) lines.push('Doc-Date: ' + m.docDate)
  if (m.threadId) lines.push('Thread-ID: ' + m.threadId)
  if (m.subject) lines.push('Email-Subject: ' + m.subject)
  if (m.originalName) lines.push('Original-Filename: ' + m.originalName)
  return lines.join('\n')
}

function setDriveApiPropertiesSafe_(fileId, props, services) {
  return gasSetDriveApiPropertiesSafe(fileId, props, services)
}

function parseStoredAiDescription_(desc) {
  const out = {
    domain: '',
    subLabel: '',
    org: '',
    docDate: '',
    threadId: '',
    originalName: '',
  }
  if (!desc) return out
  const lines = String(desc).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    const lower = trimmed.toLowerCase()
    if (!out.domain && lower.startsWith('domain:')) {
      out.domain = trimmed.slice('domain:'.length).trim()
    } else if (!out.subLabel && lower.startsWith('sub-label:')) {
      out.subLabel = trimmed.slice('sub-label:'.length).trim()
    } else if (!out.org && lower.startsWith('org:')) {
      out.org = trimmed.slice('org:'.length).trim()
    } else if (!out.docDate && lower.startsWith('doc-date:')) {
      out.docDate = trimmed.slice('doc-date:'.length).trim()
    } else if (!out.threadId && lower.startsWith('thread-id:')) {
      out.threadId = trimmed.slice('thread-id:'.length).trim()
    } else if (!out.originalName && lower.startsWith('original-filename:')) {
      out.originalName = trimmed.slice('original-filename:'.length).trim()
    }
  }
  return out
}

function readRepairLiveDescription_(file, fallbackDesc, foundId) {
  if (file && typeof file.getDescription === 'function') {
    try {
      const currentDesc = file.getDescription()
      return {
        ok: true,
        desc:
          typeof currentDesc === 'string' && currentDesc
            ? currentDesc
            : fallbackDesc || '',
      }
    } catch (err) {
      console.warn(
        '[repairIndexedFileProperties_] Could not read description for ' +
          foundId +
          ': ' +
          err.message
      )
      return { ok: false, desc: '' }
    }
  }
  return { ok: true, desc: (file && file.description) || fallbackDesc || '' }
}

function fetchExistingDriveProperties_(driveApi, foundId) {
  let fileMeta = null
  let readErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fileMeta = driveApi.Files.get(foundId, {
        fields: 'properties',
        supportsAllDrives: true,
      })
      readErr = null
      break
    } catch (err) {
      readErr = err
    }
  }
  if (readErr) {
    console.warn(
      '[repairIndexedFileProperties_] Could not read properties for ' +
        foundId +
        ': ' +
        readErr.message
    )
    return { ok: false, properties: {} }
  }
  return { ok: true, properties: (fileMeta && fileMeta.properties) || {} }
}

function resolveRepairSublabelState_(
  liveDesc,
  parsed,
  existing,
  currentDriveProps,
  sharedWithOthers
) {
  const callerHasSublabelProp = Object.prototype.hasOwnProperty.call(
    currentDriveProps,
    'ai_sublabel'
  )
  const exclusiveCleared =
    !sharedWithOthers && callerHasSublabelProp && !currentDriveProps.ai_sublabel
  const descCleared =
    !parsed.subLabel &&
    String(liveDesc || '')
      .split('\n')
      .some((line) => line.trim().toLowerCase() === 'sub-label:')
  if (exclusiveCleared) {
    return {
      targetSublabel: '',
      shouldClearSublabel: Boolean(existing.ai_sublabel),
    }
  }
  const targetSublabel =
    (!sharedWithOthers && currentDriveProps.ai_sublabel) ||
    parsed.subLabel ||
    (descCleared ? '' : existing.ai_sublabel) ||
    currentDriveProps.ai_sublabel ||
    ''
  return {
    targetSublabel: targetSublabel,
    shouldClearSublabel: Boolean(
      descCleared && !targetSublabel && existing.ai_sublabel
    ),
  }
}

function repairIndexedFileProperties_(
  file,
  desc,
  currentDriveProps,
  currentThreadId,
  services
) {
  const foundId = file && typeof file.getId === 'function' ? file.getId() : ''
  const driveApi =
    (services && services.Drive) ||
    (typeof Drive !== 'undefined' ? Drive : null)
  if (
    !foundId ||
    !driveApi ||
    !driveApi.Files ||
    typeof driveApi.Files.get !== 'function'
  ) {
    return 'unchanged'
  }
  const fetchedProps = fetchExistingDriveProperties_(driveApi, foundId)
  if (!fetchedProps.ok) {
    return 'error'
  }
  const existing = fetchedProps.properties
  const descRead = readRepairLiveDescription_(file, desc, foundId)
  if (!descRead.ok) {
    return 'error'
  }
  const liveDesc = descRead.desc
  const parsed = parseStoredAiDescription_(liveDesc)
  const sharedWithOthers = isDescriptionSharedWithOtherThreads_(
    liveDesc,
    currentThreadId
  )
  const targetDomain =
    (!sharedWithOthers && currentDriveProps.ai_domain) ||
    parsed.domain ||
    existing.ai_domain ||
    currentDriveProps.ai_domain ||
    ''
  const sublabelState = resolveRepairSublabelState_(
    liveDesc,
    parsed,
    existing,
    currentDriveProps,
    sharedWithOthers
  )
  const targetSublabel = sublabelState.targetSublabel
  const shouldClearSublabel = sublabelState.shouldClearSublabel
  const samePrimaryThread =
    !parsed.threadId || parsed.threadId === currentThreadId
  const targetThreadId =
    existing.ai_thread_id ||
    parsed.threadId ||
    currentDriveProps.ai_thread_id ||
    ''
  const targetDocDate =
    existing.ai_doc_date ||
    parsed.docDate ||
    (samePrimaryThread ? currentDriveProps.ai_doc_date : '') ||
    ''
  const targetOrg =
    existing.ai_org ||
    parsed.org ||
    (samePrimaryThread ? currentDriveProps.ai_org : '') ||
    ''

  const normalizedTargetDomain = targetDomain
    ? normalizeDrivePropValue_('ai_domain', targetDomain)
    : ''
  const normalizedTargetSublabel = targetSublabel
    ? normalizeDrivePropValue_('ai_sublabel', targetSublabel)
    : ''
  const needsUpdate =
    existing.ai_indexed !== 'v2' ||
    (normalizedTargetDomain && existing.ai_domain !== normalizedTargetDomain) ||
    shouldClearSublabel ||
    Boolean(
      normalizedTargetSublabel &&
      existing.ai_sublabel !== normalizedTargetSublabel
    )
  if (!needsUpdate) {
    return 'unchanged'
  }

  const nextProps = {
    ai_indexed: 'v2',
    ai_domain: targetDomain,
    ai_sublabel: targetSublabel || (shouldClearSublabel ? null : ''),
    ai_org: targetOrg,
    ai_doc_date: targetDocDate,
    ai_thread_id: targetThreadId,
  }
  const origName = existing.ai_orig_name || parsed.originalName || ''
  if (origName) {
    nextProps.ai_orig_name = origName
  }
  return setDriveApiPropertiesSafe_(foundId, nextProps, services)
    ? 'repaired'
    : 'error'
}

/**
 * Evaluates whether an email attachment is an eligible canonical document
 * and filters out inline images, email signatures, tracking pixels, and non-document artifacts.
 *
 * @param {Object} att - Attachment blob or mock object
 * @returns {{ eligible: boolean, reason: string }}
 */
function evaluateAttachmentEligibility(att) {
  if (!att) return { eligible: false, reason: 'NULL_OR_EMPTY' }
  const name =
    typeof att.getName === 'function' ? att.getName() : att.name || ''
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return { eligible: false, reason: 'MISSING_NAME' }
  }

  let size = 0
  if (typeof att.getSize === 'function') {
    size = att.getSize()
  } else if (typeof att.getBytes === 'function') {
    const bytes = att.getBytes()
    size = bytes ? bytes.length : 0
  } else if (att.bytes) {
    size = att.bytes.length
  } else if (att.size !== undefined) {
    size = att.size
  }

  // 1. Skip empty files or files exceeding GAS payload limit (30MB limit; cap at 25MB)
  if (size <= 0) {
    return { eligible: false, reason: 'ZERO_BYTE' }
  }
  if (size > 25 * 1024 * 1024) {
    return { eligible: false, reason: 'EXCEEDS_GAS_SIZE_LIMIT (>25MB)' }
  }

  const cleanName = name.trim()
  const dotIndex = cleanName.lastIndexOf('.')
  const ext = dotIndex > 0 ? cleanName.slice(dotIndex + 1).toLowerCase() : ''
  const stem = (
    dotIndex > 0 ? cleanName.slice(0, dotIndex) : cleanName
  ).toLowerCase()
  const mimeType = (
    typeof att.getContentType === 'function'
      ? att.getContentType()
      : att.contentType || ''
  ).toLowerCase()

  // 2. Unconditionally blocked non-document extensions
  const BLOCKED_EXTENSIONS = new Set([
    'ics',
    'ical',
    'ifb',
    'vcf',
    'vcard',
    'html',
    'htm',
    'css',
    'js',
    'mjs',
    'json',
    'xml',
    'rss',
    'p7s',
    'p7m',
    'p7c',
    'asc',
    'sig',
    'dat',
    'eml',
    'msg',
    'exe',
    'dmg',
    'pkg',
    'bin',
    'apk',
    'app',
    'sh',
    'bat',
    'cmd',
    'msi',
    'ttf',
    'woff',
    'woff2',
    'eot',
    'otf',
    'ico',
    'gif',
  ])

  if (BLOCKED_EXTENSIONS.has(ext)) {
    return { eligible: false, reason: 'BLOCKED_EXTENSION:.' + ext }
  }

  // 4. Canonical document types (Whitelisted)
  const DOCUMENT_EXTENSIONS = new Set([
    'pdf',
    'docx',
    'doc',
    'rtf',
    'odt',
    'pages',
    'xlsx',
    'xls',
    'csv',
    'tsv',
    'ods',
    'numbers',
    'pptx',
    'ppt',
    'key',
  ])

  if (DOCUMENT_EXTENSIONS.has(ext)) {
    return { eligible: true, reason: 'CANONICAL_DOCUMENT' }
  }

  // 5. Plain text files (.txt) - must be substantial and not boilerplate disclaimer
  if (ext === 'txt') {
    if (/^(disclaimer|signature|notice|footer|legal|terms)$/i.test(stem)) {
      return { eligible: false, reason: 'TEXT_BOILERPLATE_DISCLAIMER' }
    }
    return { eligible: true, reason: 'CANONICAL_TEXT_DOCUMENT' }
  }

  // 6. Archives (.zip)
  if (ext === 'zip') {
    return { eligible: true, reason: 'CANONICAL_ARCHIVE' }
  }

  // 7. Image files (.jpg, .jpeg, .png, .heic, .tiff, .tif, .webp)
  const IMAGE_EXTENSIONS = new Set([
    'jpg',
    'jpeg',
    'png',
    'heic',
    'tiff',
    'tif',
    'webp',
  ])

  const isImage = IMAGE_EXTENSIONS.has(ext) || mimeType.startsWith('image/')

  if (isImage) {
    // 7a. Stricter size threshold: genuine receipt/document photos are virtually always >= 35KB
    if (size < 35 * 1024) {
      return { eligible: false, reason: 'IMAGE_BELOW_SIZE_THRESHOLD (<35KB)' }
    }

    // 7b. Tracking, logo, signature stem blacklist
    const SIGNATURE_STEM_PATTERNS = [
      /logo/i,
      /(^|[-_.\s])(sig|signature)($|[-_.\s\d])/i,
      /banner/i,
      /header/i,
      /footer/i,
      /avatar/i,
      /badge/i,
      /icon/i,
      /button/i,
      /social/i,
      /facebook/i,
      /twitter/i,
      /instagram/i,
      /linkedin/i,
      /youtube/i,
      /tiktok/i,
      /pinterest/i,
      /whatsapp/i,
      /spacer/i,
      /pixel/i,
      /tracking/i,
      /divider/i,
      /border/i,
      /bullet/i,
      /(^|[-_.\s])(rating|ratings)($|[-_.\s\d])/i,
      /(^|[-_.\s])(star|stars)($|[-_.\s\d])/i,
      /thumbnail/i,
      /thumb/i,
      /outlook-[a-z0-9]+/i,
      /^image\d*$/i,
      /^unnamed/i,
      /^pasted/i,
      /^photo$/i,
      /^img$/i,
      /^attachment$/i,
    ]

    for (let i = 0; i < SIGNATURE_STEM_PATTERNS.length; i++) {
      if (SIGNATURE_STEM_PATTERNS[i].test(stem)) {
        return {
          eligible: false,
          reason:
            'SIGNATURE_OR_LOGO_PATTERN:' + SIGNATURE_STEM_PATTERNS[i].source,
        }
      }
    }

    return { eligible: true, reason: 'CANONICAL_IMAGE_SCAN' }
  }

  // Unknown or unsupported extension
  return { eligible: false, reason: 'UNKNOWN_OR_UNSUPPORTED_EXTENSION:.' + ext }
}

/**
 * Backward-compatible boolean evaluator.
 *
 * @param {Object} att - Attachment blob or mock object
 * @returns {boolean} True if eligible canonical document
 */
function isEligibleAttachment(att) {
  return evaluateAttachmentEligibility(att).eligible
}

/**
 * Retrieves attachments from a Gmail message, excluding inline images by default.
 *
 * @param {Object} msg - GmailMessage or mock
 * @returns {Array} Array of attachments
 */
function getMessageAttachments_(msg) {
  if (!msg) return []
  if (typeof msg.getAttachments === 'function') {
    try {
      const nonInline =
        msg.getAttachments({
          includeInlineImages: false,
          includeAttachments: true,
        }) || []
      // Check for inline documents/receipts (e.g. PDFs or spreadsheets with inline disposition)
      const all = msg.getAttachments() || []
      if (all.length > nonInline.length) {
        // Multiset of names already returned as regular attachments. Same-name
        // inline documents are distinct attachments, so each regular entry
        // only "consumes" one matching entry from the full list.
        const remaining = new Map()
        nonInline.forEach((a) => {
          const n = typeof a.getName === 'function' ? a.getName() : a.name || ''
          remaining.set(n, (remaining.get(n) || 0) + 1)
        })
        const DOCUMENT_EXTENSIONS = new Set([
          'pdf',
          'docx',
          'doc',
          'rtf',
          'odt',
          'pages',
          'xlsx',
          'xls',
          'csv',
          'tsv',
          'ods',
          'numbers',
          'pptx',
          'ppt',
          'key',
          'zip',
        ])
        for (let i = 0; i < all.length; i++) {
          const a = all[i]
          const name =
            typeof a.getName === 'function' ? a.getName() : a.name || ''
          const dot = name.lastIndexOf('.')
          const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
          const left = remaining.get(name) || 0
          if (left > 0) {
            remaining.set(name, left - 1)
            continue
          }
          if (name && DOCUMENT_EXTENSIONS.has(ext)) {
            nonInline.push(a)
          }
        }
      }
      return nonInline
    } catch {
      return msg.getAttachments() || []
    }
  }
  return msg.attachments || []
}

/**
 * Enriches email snippet text with eligible attachment filenames so classifiers
 * (deterministic rules and Gemini) have full document context.
 *
 * @param {string} snippet - Raw or truncated body snippet
 * @param {Object} message - GmailMessage or mock
 * @returns {string} Enriched snippet string
 */
function enrichSnippetWithAttachments_(snippet, message) {
  var baseSnippet = (snippet || '').trim()
  if (!message || typeof message.getAttachments !== 'function') {
    return baseSnippet
  }
  if (baseSnippet.indexOf('[Attached:') !== -1) {
    return baseSnippet
  }
  try {
    var atts = message.getAttachments() || []
    var attNames = atts
      .map(function (a) {
        return typeof a.getName === 'function' ? a.getName() : a.name || ''
      })
      .filter(function (name) {
        if (!name || typeof name !== 'string') return false
        var clean = name.trim()
        var dot = clean.lastIndexOf('.')
        var ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : ''
        var stem =
          dot > 0 ? clean.slice(0, dot).toLowerCase() : clean.toLowerCase()
        if (
          /(logo|banner|header|footer|avatar|badge|icon|button|spacer|pixel|tracking|divider|rating|star|thumb|unnamed|outlook-)/i.test(
            stem
          ) ||
          /(^|[-_.])sig(nature)?([-_.]|$)/i.test(stem) ||
          /^image\d*$/i.test(stem)
        ) {
          return false
        }
        if (
          /^(ics|ical|vcf|vcard|htm|html|css|js|json|xml|dat|p7s|p7m|eml|msg)$/i.test(
            ext
          )
        ) {
          return false
        }
        return true
      })
    if (attNames.length > 0) {
      return (
        (baseSnippet ? baseSnippet + ' ' : '') +
        '[Attached: ' +
        attNames.join(', ') +
        ']'
      )
    }
  } catch {
    // ignore attachment inspection errors
  }
  return baseSnippet
}

function getExistingChildFolder_(parentFolder, folderName) {
  const folders =
    parentFolder && typeof parentFolder.getFoldersByName === 'function'
      ? parentFolder.getFoldersByName(folderName)
      : null
  return folders && typeof folders.hasNext === 'function' && folders.hasNext()
    ? folders.next()
    : null
}

function getOrCreateChildFolder_(parentFolder, folderName, lockService) {
  const existing = getExistingChildFolder_(parentFolder, folderName)
  if (existing) {
    return existing
  }
  const lockSvc =
    lockService || (typeof LockService !== 'undefined' ? LockService : null)
  const lock =
    lockSvc && typeof lockSvc.getScriptLock === 'function'
      ? lockSvc.getScriptLock()
      : null
  let acquired = false
  // tryLock is a no-op when this execution already holds the script lock, so a
  // caller-held lock must be left untouched (never released here).
  const alreadyHeld = isScriptLockHeld_(lock)
  if (!alreadyHeld && lock && typeof lock.tryLock === 'function') {
    try {
      acquired = Boolean(lock.tryLock(5000))
    } catch {
      acquired = false
    }
    if (!acquired) {
      throw new Error(
        'Unable to acquire script lock to create Drive folder: ' + folderName
      )
    }
    scriptLockDepth_++
  }
  try {
    return (
      getExistingChildFolder_(parentFolder, folderName) ||
      parentFolder.createFolder(folderName)
    )
  } finally {
    if (acquired) {
      scriptLockDepth_ = Math.max(0, scriptLockDepth_ - 1)
      if (lock && typeof lock.releaseLock === 'function') {
        try {
          lock.releaseLock()
        } catch {
          // Ignore lock release errors
        }
      }
    }
  }
}

function recordAndRepairDuplicateAttachment_(
  duplicateFile,
  dupThreadId,
  msg,
  canonicalDomain,
  subLabel,
  services
) {
  withDriveAttachmentLock_(services, function () {
    // Record this thread as a co-owner so realigning the original thread
    // copies rather than moves the shared file.
    recordDriveFileCoOwner_(duplicateFile, dupThreadId)
    let dupDesc = ''
    try {
      dupDesc =
        typeof duplicateFile.getDescription === 'function'
          ? duplicateFile.getDescription() || ''
          : ''
    } catch (descErr) {
      console.warn(
        '[persistCanonicalAttachmentsToDrive] Could not read duplicate description for repair: ' +
          descErr.message
      )
      return
    }
    if (!dupDesc || !dupDesc.includes('[AI_INDEXED]')) {
      return
    }
    const dupFrom =
      msg && typeof msg.getFrom === 'function' ? msg.getFrom() : ''
    const dupOrg = dupFrom ? extractSenderOrg_(dupFrom) : ''
    const dupDateObj =
      msg && typeof msg.getDate === 'function' ? msg.getDate() : null
    const dupDocDate =
      dupDateObj instanceof Date && !Number.isNaN(dupDateObj.getTime())
        ? formatMessageDocDate_(dupDateObj, services)
        : ''
    repairIndexedFileProperties_(
      duplicateFile,
      dupDesc,
      {
        ai_indexed: 'v2',
        ai_domain: canonicalDomain,
        ai_sublabel: subLabel,
        ai_org: dupOrg,
        ai_doc_date: dupDocDate,
        ai_thread_id: dupThreadId,
      },
      dupThreadId,
      services
    )
  })
}

function findExistingBackfillAttachment_(
  targetFolder,
  targetName,
  altNames,
  newFileBlob,
  helperFns
) {
  if (!targetFolder) return null
  const existingFiles = collectCandidateDriveFiles_(
    targetFolder,
    targetName,
    altNames
  )
  return findMatchingDuplicateFile_(existingFiles, newFileBlob, helperFns)
}

function resolveLegacySubfolderCandidates_(
  domain,
  subLabel,
  excludeSubfolder,
  cfg
) {
  if (!domain) return []
  const variants = [
    cfg,
    Object.assign({}, cfg, { customSublabelFolderMap: null }),
    Object.assign({}, cfg, { allowDynamicSubfolders: true }),
    Object.assign({}, cfg, {
      customSublabelFolderMap: null,
      allowDynamicSubfolders: true,
    }),
    Object.assign({}, cfg, {
      customSublabelFolderMap: null,
      preV2Routing: true,
      allowDynamicSubfolders: true,
    }),
  ]
  const candidates = []
  for (let i = 0; i < variants.length; i++) {
    const sf = resolveTaxonomySubfolderName(domain, subLabel, variants[i])
    if (
      sf &&
      candidates.indexOf(sf) === -1 &&
      (!excludeSubfolder || sf !== excludeSubfolder)
    ) {
      candidates.push(sf)
    }
  }
  return candidates
}

function resolveBackfillLegacyFolders_(
  canonicalDomain,
  subLabel,
  subfolderName,
  drive,
  cfg,
  folderCache
) {
  const legacyNames = resolveLegacySubfolderCandidates_(
    canonicalDomain,
    subLabel,
    subfolderName,
    cfg
  )
  const result = []
  for (let i = 0; i < legacyNames.length; i++) {
    const legacySub = legacyNames[i]
    const cacheKey = `${canonicalDomain}::legacy::${legacySub}`
    let legacyFolder = folderCache[cacheKey]
    if (legacyFolder === undefined) {
      legacyFolder = findDriveTaxonomyFolder_(
        canonicalDomain,
        legacySub,
        drive,
        driveRootOptions_(cfg)
      )
      folderCache[cacheKey] = legacyFolder
    }
    if (legacyFolder) {
      result.push({ subfolder: legacySub, folder: legacyFolder })
    }
  }
  return result
}

function findMatchingAuditAttachmentInFolder_(folder, lookupOpts) {
  if (!folder) return null
  const candidates = collectCandidateDriveFiles_(
    folder,
    lookupOpts.canonicalAttName,
    lookupOpts.altNames
  )
  while (
    candidates &&
    typeof candidates.hasNext === 'function' &&
    candidates.hasNext()
  ) {
    const candidate = candidates.next()
    if (
      doesDriveFileMatchThreadAttachment_(
        candidate,
        lookupOpts.att,
        lookupOpts.threadId,
        lookupOpts.auditHelperFns
      )
    ) {
      return candidate
    }
  }
  return null
}

function findAuditAttachmentAcrossFolders_(auditCtx, lookupOpts) {
  const rootOpts = driveRootOptions_(auditCtx.config)
  const targetFolder = findDriveTaxonomyFolder_(
    auditCtx.domain,
    auditCtx.subfolderName,
    auditCtx.driveApp,
    rootOpts
  )
  const inTarget = findMatchingAuditAttachmentInFolder_(
    targetFolder,
    lookupOpts
  )
  if (inTarget) return inTarget
  const legacySubs = resolveLegacySubfolderCandidates_(
    auditCtx.domain,
    auditCtx.subLabel,
    auditCtx.subfolderName,
    auditCtx.config
  )
  for (let i = 0; i < legacySubs.length; i++) {
    const legacyFolder = findDriveTaxonomyFolder_(
      auditCtx.domain,
      legacySubs[i],
      auditCtx.driveApp,
      rootOpts
    )
    const inLegacy = findMatchingAuditAttachmentInFolder_(
      legacyFolder,
      lookupOpts
    )
    if (inLegacy) return inLegacy
  }
  return null
}

function relocateLegacyBackfillFileIfOwned_(
  legacyFile,
  relocateOpts,
  services
) {
  const targetFolder = relocateOpts.targetFolder
  if (!targetFolder || typeof legacyFile.moveTo !== 'function') return false
  return withDriveAttachmentLock_(services, function () {
    const isShared =
      typeof legacyFile.makeCopy === 'function' &&
      isDriveFileSharedWithOtherThreads_(legacyFile, relocateOpts.threadId)
    if (isShared) return false
    const curName =
      typeof legacyFile.getName === 'function'
        ? legacyFile.getName()
        : relocateOpts.rawAttName || ''
    const destName = curName
      ? resolveAttachmentName(targetFolder, curName, legacyFile, services)
      : ''
    if (
      relocateOpts.rawAttName &&
      destName &&
      destName !== relocateOpts.rawAttName
    ) {
      registerFolderFileNameAlias_(
        targetFolder,
        relocateOpts.rawAttName,
        destName
      )
    }
    if (destName && destName !== curName) {
      renameDriveEntityForRelocation_(legacyFile, destName)
    }
    legacyFile.moveTo(targetFolder)
    const effectiveZipName = (
      destName ||
      curName ||
      relocateOpts.rawAttName ||
      ''
    ).toLowerCase()
    if (relocateOpts.sourceFolder && effectiveZipName.endsWith('.zip')) {
      const oldZipStem = curName.replace(/\.zip$/i, '')
      const destZipStem = (destName || curName).replace(/\.zip$/i, '')
      relocateZipExtractedFolder_(
        relocateOpts.sourceFolder,
        targetFolder,
        oldZipStem,
        destZipStem,
        false
      )
    }
    return true
  })
}

function pushUniqueZipStem_(stems, rawZipName) {
  const clean = String(rawZipName || '').trim()
  if (!clean.toLowerCase().endsWith('.zip')) return
  const stem = clean.slice(0, -4)
  if (stem && stems.indexOf(stem) === -1) {
    stems.push(stem)
  }
}

function collectCandidateLegacyZipStems_(
  foundZipFile,
  destZipStem,
  lookupSpec
) {
  const stems = []
  if (destZipStem) {
    stems.push(destZipStem)
    const unversioned = destZipStem.replace(/ \(v\d+\)$/i, '')
    if (unversioned && stems.indexOf(unversioned) === -1) {
      stems.push(unversioned)
    }
  }
  const desc =
    typeof foundZipFile.getDescription === 'function'
      ? foundZipFile.getDescription() || ''
      : ''
  const parsedOrig = desc ? parseStoredAiDescription_(desc).originalName : ''
  pushUniqueZipStem_(stems, parsedOrig)
  pushUniqueZipStem_(stems, lookupSpec && lookupSpec.fileName)
  pushUniqueZipStem_(stems, lookupSpec && lookupSpec.targetName)
  return stems
}

function hasZipArchiveWithStemInFolder_(folder, stem) {
  if (!folder || !stem || typeof folder.getFilesByName !== 'function') {
    return false
  }
  const iter = folder.getFilesByName(stem + '.zip')
  return Boolean(iter && typeof iter.hasNext === 'function' && iter.hasNext())
}

function retryStemsInLegacyFolder_(
  legacyFolder,
  targetFolder,
  stems,
  destZipStem
) {
  for (let j = 0; j < stems.length; j++) {
    const stem = stems[j]
    if (!hasZipArchiveWithStemInFolder_(legacyFolder, stem)) {
      relocateZipExtractedFolder_(
        legacyFolder,
        targetFolder,
        stem,
        destZipStem,
        false
      )
    }
  }
}

function retryOrphanedLegacyZipCompanion_(
  foundFile,
  targetFolder,
  legacyFolders,
  lookupSpec,
  services
) {
  if (
    lookupSpec.isDryRun ||
    !targetFolder ||
    !legacyFolders ||
    legacyFolders.length === 0
  ) {
    return
  }
  const curZipName =
    typeof foundFile.getName === 'function' ? foundFile.getName() || '' : ''
  if (!curZipName.toLowerCase().endsWith('.zip')) return
  const destZipStem = curZipName.slice(0, -4)
  const stems = collectCandidateLegacyZipStems_(
    foundFile,
    destZipStem,
    lookupSpec
  )
  withDriveAttachmentLock_(services, function () {
    if (isDriveFileSharedWithOtherThreads_(foundFile, lookupSpec.threadId)) {
      return
    }
    for (let i = 0; i < legacyFolders.length; i++) {
      retryStemsInLegacyFolder_(
        legacyFolders[i].folder,
        targetFolder,
        stems,
        destZipStem
      )
    }
  })
}

function findBackfillAttachmentAcrossFolders_(
  targetFolder,
  legacyFolders,
  lookupSpec,
  services
) {
  const foundInTarget = findExistingBackfillAttachment_(
    targetFolder,
    lookupSpec.targetName,
    lookupSpec.altNames,
    lookupSpec.newFileBlob,
    lookupSpec.helperFns
  )
  if (foundInTarget) {
    retryOrphanedLegacyZipCompanion_(
      foundInTarget,
      targetFolder,
      legacyFolders,
      lookupSpec,
      services
    )
    return { file: foundInTarget, effectiveSubfolder: null }
  }
  for (let i = 0; i < legacyFolders.length; i++) {
    const entry = legacyFolders[i]
    const matched = findExistingBackfillAttachment_(
      entry.folder,
      lookupSpec.targetName,
      lookupSpec.altNames,
      lookupSpec.newFileBlob,
      lookupSpec.helperFns
    )
    if (!matched) continue
    if (!lookupSpec.isDryRun) {
      const moved = relocateLegacyBackfillFileIfOwned_(
        matched,
        {
          sourceFolder: entry.folder,
          targetFolder: targetFolder,
          threadId: lookupSpec.threadId,
          rawAttName: lookupSpec.fileName,
        },
        services
      )
      return {
        file: matched,
        effectiveSubfolder: moved ? null : entry.subfolder,
      }
    }
    return { file: matched, effectiveSubfolder: entry.subfolder }
  }
  return { file: null, effectiveSubfolder: null }
}

function pushBackfillReportItem_(report, itemCtx, status, extra) {
  const row = {
    threadId: itemCtx.threadId,
    subject: itemCtx.subject,
    fileName: itemCtx.fileName,
    fileSizeKb: itemCtx.fileSizeKb,
    mimeType: itemCtx.mimeType,
    extension: itemCtx.ext,
    domain: itemCtx.canonicalDomain,
    subfolder: itemCtx.subfolder,
    status: status,
  }
  if (extra && extra.error) {
    row.error = extra.error
  }
  report.items.push(row)
}

function extractBackfillAttachmentMetrics_(att, msg, subject, services) {
  const fileName =
    typeof att.getName === 'function' ? att.getName() : att.name || 'unnamed'
  const targetName = computeMessageAttachmentName_(
    fileName,
    msg,
    subject,
    services
  )
  const cleanName = targetName.trim()
  const dotIndex = cleanName.lastIndexOf('.')
  const ext =
    dotIndex > 0 ? cleanName.slice(dotIndex + 1).toLowerCase() : 'other'

  let fileSize = extractFileSize_(att)
  if (!fileSize && typeof att.getBytes === 'function') {
    const b = att.getBytes()
    fileSize = b ? b.length : 0
  }
  const fileSizeKb = Math.round((fileSize / 1024) * 10) / 10
  const mimeType =
    typeof att.getContentType === 'function'
      ? att.getContentType()
      : att.contentType || ''

  return {
    fileName: fileName,
    targetName: targetName,
    ext: ext,
    fileSizeKb: fileSizeKb,
    mimeType: mimeType,
    newFileBlob: typeof att.copyBlob === 'function' ? att.copyBlob() : att,
    altNames: targetName !== fileName ? [fileName] : undefined,
  }
}

function recordThreadLookupErrorItems_(
  report,
  eligibleAtts,
  threadCtx,
  services,
  errMessage
) {
  report.threadsWithEligibleAttachments++
  eligibleAtts.forEach((item) => {
    report.totalEligibleAttachments++
    const meta = extractBackfillAttachmentMetrics_(
      item.att,
      item.msg,
      threadCtx.subject,
      services
    )
    report.eligibleByType[meta.ext] = (report.eligibleByType[meta.ext] || 0) + 1
    pushBackfillReportItem_(
      report,
      {
        threadId: threadCtx.threadId,
        subject: threadCtx.subject,
        fileName: meta.fileName,
        fileSizeKb: meta.fileSizeKb,
        mimeType: meta.mimeType,
        ext: meta.ext,
        canonicalDomain: threadCtx.canonicalDomain,
        subfolder: threadCtx.subfolderName,
      },
      'LOOKUP_ERROR',
      { error: errMessage }
    )
  })
}

function isAlreadyIndexedSafe_(file) {
  try {
    const desc =
      file && typeof file.getDescription === 'function'
        ? file.getDescription() || ''
        : ''
    return Boolean(desc && desc.includes('[AI_INDEXED]'))
  } catch {
    return false
  }
}

function repairIndexedFileUnderLock_(
  foundFile,
  liveDesc,
  itemCtx,
  report,
  services
) {
  recordDriveFileCoOwner_(foundFile, itemCtx.threadId)
  if (
    repairIndexedFileProperties_(
      foundFile,
      liveDesc,
      itemCtx.driveProps,
      itemCtx.threadId,
      services
    ) === 'repaired'
  ) {
    report.propertiesRepaired++
  }
  report.alreadyStoredAndTagged++
  pushBackfillReportItem_(report, itemCtx, 'ALREADY_STORED_AND_TAGGED')
}

function tagUntaggedFileUnderLock_(
  foundFile,
  liveDesc,
  itemCtx,
  report,
  services
) {
  if (typeof foundFile.setDescription !== 'function') {
    report.alreadyStoredUntagged++
    pushBackfillReportItem_(report, itemCtx, 'TAG_ERROR', {
      error: 'File description is not writable',
    })
    return
  }
  const nextDesc = liveDesc
    ? liveDesc + '\n' + itemCtx.tagBlock
    : itemCtx.tagBlock
  foundFile.setDescription(nextDesc)
  recordDriveFileCoOwner_(foundFile, itemCtx.threadId)
  if (typeof foundFile.getId === 'function') {
    setDriveApiPropertiesSafe_(foundFile.getId(), itemCtx.driveProps, services)
  }
  report.alreadyStoredUntagged++
  report.taggedCount++
  pushBackfillReportItem_(report, itemCtx, 'TAGGED_EXISTING')
}

function reconcileFoundBackfillFileLive_(foundFile, itemCtx, report, services) {
  let sawIndexed = null
  try {
    withDriveAttachmentLock_(services, function () {
      const liveDesc =
        typeof foundFile.getDescription === 'function'
          ? foundFile.getDescription() || ''
          : ''
      sawIndexed = liveDesc.includes('[AI_INDEXED]')
      if (sawIndexed) {
        repairIndexedFileUnderLock_(
          foundFile,
          liveDesc,
          itemCtx,
          report,
          services
        )
        return
      }
      tagUntaggedFileUnderLock_(foundFile, liveDesc, itemCtx, report, services)
    })
  } catch (err) {
    const alreadyIndexed =
      sawIndexed !== null ? sawIndexed : isAlreadyIndexedSafe_(foundFile)
    if (alreadyIndexed) {
      console.warn(
        '[auditAndBackfillCanonicalAttachments] Could not repair properties: ' +
          err.message
      )
      report.alreadyStoredAndTagged++
      pushBackfillReportItem_(report, itemCtx, 'ALREADY_STORED_AND_TAGGED')
      return
    }
    report.alreadyStoredUntagged++
    pushBackfillReportItem_(report, itemCtx, 'TAG_ERROR', {
      error: err.message,
    })
  }
}

function createOrReconcileMissingBackfillFileLive_(
  targetFolder,
  legacyFolders,
  lookupSpec,
  itemCtx,
  report,
  services
) {
  try {
    withDriveAttachmentLock_(services, function () {
      const recheck = findBackfillAttachmentAcrossFolders_(
        targetFolder,
        legacyFolders,
        lookupSpec,
        services
      )
      if (recheck && recheck.file) {
        const liveItemCtx = recheck.effectiveSubfolder
          ? Object.assign({}, itemCtx, {
              subfolder: recheck.effectiveSubfolder,
            })
          : itemCtx
        reconcileFoundBackfillFileLive_(
          recheck.file,
          liveItemCtx,
          report,
          services
        )
        return
      }
      if (
        itemCtx.targetName !== itemCtx.fileName &&
        lookupSpec.newFileBlob &&
        typeof lookupSpec.newFileBlob.setName === 'function'
      ) {
        lookupSpec.newFileBlob.setName(itemCtx.targetName)
      }
      const finalName = resolveAttachmentName(
        targetFolder,
        itemCtx.targetName,
        lookupSpec.newFileBlob,
        services
      )
      const createdFile = targetFolder.createFile(lookupSpec.newFileBlob)
      if (createdFile && typeof createdFile.setDescription === 'function') {
        createdFile.setDescription(itemCtx.tagBlock)
      }
      if (createdFile && typeof createdFile.getId === 'function') {
        setDriveApiPropertiesSafe_(
          createdFile.getId(),
          itemCtx.driveProps,
          services
        )
      }
      report.missingFromDrive++
      report.backfilledCount++
      pushBackfillReportItem_(
        report,
        Object.assign({}, itemCtx, { fileName: finalName }),
        'BACKFILLED_TO_DRIVE'
      )
    })
  } catch (saveErr) {
    report.missingFromDrive++
    pushBackfillReportItem_(report, itemCtx, 'BACKFILL_ERROR', {
      error: saveErr.message,
    })
  }
}

function relocateMatchedAttachmentFile_(
  fileToMove,
  attName,
  newFolder,
  newDomain,
  newSubLabel,
  threadId,
  relocServices
) {
  return withDriveAttachmentLock_(relocServices, function () {
    const oldFileName =
      typeof fileToMove.getName === 'function' ? fileToMove.getName() : attName
    const isShared =
      typeof fileToMove.makeCopy === 'function' &&
      isDriveFileSharedWithOtherThreads_(fileToMove, threadId)
    const destFileName = resolveAttachmentName(
      newFolder,
      oldFileName,
      !isShared ? fileToMove : null,
      relocServices
    )
    if (destFileName !== attName) {
      registerFolderFileNameAlias_(newFolder, attName, destFileName)
    }
    let destFile = null
    if (isShared) {
      // Shared via cross-thread dedup: keep the source for the
      // other thread(s) and place a copy in the new folder.
      destFile = fileToMove.makeCopy(destFileName, newFolder)
    } else {
      if (destFileName !== oldFileName) {
        renameDriveEntityForRelocation_(fileToMove, destFileName)
      }
      fileToMove.moveTo(newFolder)
      destFile = fileToMove
    }
    if (destFile) {
      refreshRelocatedFileClassification_(
        destFile,
        newDomain,
        newSubLabel,
        relocServices
      )
    }
    return {
      oldFileName: oldFileName,
      destFileName: destFileName,
      isShared: isShared,
    }
  })
}

/**
 * Builds the Drive root argument for taxonomy folder helpers from config,
 * preferring an explicit shared root folder ID over a My Drive folder name.
 */
function driveRootOptions_(cfg) {
  const rootFolderId = String(cfg?.driveRootFolderId || '').trim()
  if (rootFolderId) {
    return {
      rootFolderId: rootFolderId,
      rootFolderName: cfg?.driveRootFolderName || '',
    }
  }
  return cfg?.driveRootFolderName
}

function resolveDriveRootContainer_(
  driveApp,
  rootFolderName,
  createIfMissing,
  lockService
) {
  const drive =
    driveApp !== undefined
      ? driveApp
      : typeof DriveApp !== 'undefined'
        ? DriveApp
        : null
  if (!drive) {
    throw new Error('DriveApp service unavailable')
  }

  // A shared taxonomy tree (e.g. a second household account with Editor access)
  // is not a child of this account's My Drive root, so an explicit folder ID wins.
  const rootFolderId =
    typeof rootFolderName === 'object' && rootFolderName
      ? String(rootFolderName.rootFolderId || '').trim()
      : ''
  if (rootFolderId) {
    if (typeof drive.getFolderById !== 'function') {
      throw new Error('DriveApp service cannot resolve shared root folder ID')
    }
    return drive.getFolderById(rootFolderId)
  }
  if (typeof rootFolderName === 'object' && rootFolderName) {
    rootFolderName = rootFolderName.rootFolderName || ''
  }

  let root =
    typeof drive.getRootFolder === 'function' ? drive.getRootFolder() : drive

  if (!root || typeof root.getFoldersByName !== 'function') {
    throw new Error('DriveApp service unavailable or invalid root folder')
  }

  const trimmedRootName =
    typeof rootFolderName === 'string' ? rootFolderName.trim() : ''
  if (trimmedRootName) {
    root = createIfMissing
      ? getOrCreateChildFolder_(root, trimmedRootName, lockService)
      : getExistingChildFolder_(root, trimmedRootName)
  }
  return root
}

/**
 * Idempotently traverses or creates the 2-level Drive taxonomy path (Domain / Subfolder),
 * optionally nested under a configured root folder (`DRIVE_ROOT_FOLDER_NAME`).
 *
 * @param {string} canonicalDomain - e.g. "02_Finance_Legal"
 * @param {string} subfolderName - e.g. "Banking"
 * @param {Object} driveApp - GAS DriveApp service (injected)
 * @param {string|Object} [rootFolderNameOrOptions] - Optional Drive container folder name or options ({ rootFolderName, lockService })
 * @returns {Object} Target folder object
 */
function ensureDriveTaxonomyFolder(
  canonicalDomain,
  subfolderName,
  driveApp,
  rootFolderNameOrOptions
) {
  const rootFolderName =
    typeof rootFolderNameOrOptions === 'string'
      ? rootFolderNameOrOptions
      : rootFolderNameOrOptions?.rootFolderName || ''
  const lockService =
    typeof rootFolderNameOrOptions === 'object' && rootFolderNameOrOptions
      ? rootFolderNameOrOptions.lockService ||
        rootFolderNameOrOptions.LockService
      : null
  const root = resolveDriveRootContainer_(
    driveApp,
    rootFolderNameOrOptions?.rootFolderId
      ? rootFolderNameOrOptions
      : rootFolderName,
    true,
    lockService
  )
  const domainFolder = getOrCreateChildFolder_(
    root,
    canonicalDomain,
    lockService
  )
  if (!subfolderName) return domainFolder

  return getOrCreateChildFolder_(domainFolder, subfolderName, lockService)
}

/**
 * Non-mutating lookup of an existing 2-level Drive taxonomy folder.
 * Returns null instead of creating folders when any segment does not exist.
 *
 * @param {string} canonicalDomain - e.g. "02_Finance_Legal"
 * @param {string} subfolderName - e.g. "Banking"
 * @param {Object} driveApp - GAS DriveApp service (injected)
 * @param {string} [rootFolderName] - Optional Drive container folder name
 * @returns {Object|null} Existing target folder or null
 */
function findDriveTaxonomyFolder_(
  canonicalDomain,
  subfolderName,
  driveApp,
  rootFolderName
) {
  const root = resolveDriveRootContainer_(driveApp, rootFolderName, false)
  if (!root) return null
  const domainFolder = getExistingChildFolder_(root, canonicalDomain)
  if (!domainFolder) return null
  if (!subfolderName) return domainFolder
  return getExistingChildFolder_(domainFolder, subfolderName)
}

function extractBlobBytes_(blob) {
  try {
    if (typeof blob?.getBytes === 'function') {
      return blob.getBytes() || Buffer.from('')
    }
    if (blob?.bytes) {
      return blob.bytes
    }
    if (Buffer.isBuffer(blob)) {
      return blob
    }
  } catch {
    return Buffer.from('')
  }
  return Buffer.from('')
}

function extractFileSize_(file) {
  if (!file) return 0
  if (typeof file.getSize === 'function') {
    return file.getSize()
  }
  if (file.size !== undefined) {
    return file.size
  }
  return 0
}

const FOLDER_FILENAME_ALIASES_ = new WeakMap()

function registerFolderFileNameAlias_(folder, originalName, resolvedName) {
  const key = String(originalName).trim().toLowerCase()
  const map = FOLDER_FILENAME_ALIASES_.get(folder) || new Map()
  FOLDER_FILENAME_ALIASES_.set(folder, map)
  const list = map.get(key) || []
  if (list.indexOf(resolvedName) === -1) list.push(resolvedName)
  map.set(key, list)
}

function queryFolderFilesWithFallback_(folder, searchQuery, state) {
  const canSearch = folder && typeof folder.searchFiles === 'function'
  const canList = folder && typeof folder.getFiles === 'function'
  if (!folder || (!canSearch && !canList)) return null
  if (canSearch) {
    try {
      return folder.searchFiles(searchQuery)
    } catch (searchErr) {
      state.lastLookupError = searchErr
      if (!canList) {
        state.incompleteLookup = true
        return null
      }
    }
  }
  try {
    return folder.getFiles()
  } catch (listErr) {
    state.incompleteLookup = true
    state.lastLookupError = listErr
    return null
  }
}

/**
 * Collects candidate existing Drive files for duplicate comparison, including both
 * exact filename matches (`getFilesByName(fileName)`), conflict-renamed variants
 * (`stem_<timestamp>.ext` / `stem (vN).ext`), and files whose `Original-Filename:`
 * description matches an alternate raw attachment name.
 *
 * @param {Object} folder - Drive folder
 * @param {string} fileName - Original or canonical attachment filename
 * @param {string[]} [alternateNames] - Alternate raw filenames to match
 * @returns {{ hasNext: function(): boolean, next: function(): Object }} Iterator over candidate files
 */
function collectCandidateDriveFiles_(folder, fileName, alternateNames) {
  const items = []
  const seenRefs = new Set()
  const state = { incompleteLookup: false, lastLookupError: null }

  function addFromIterator(iter, filterFn) {
    if (!iter || typeof iter.hasNext !== 'function') return
    while (iter.hasNext()) {
      const f = iter.next()
      if (!f || seenRefs.has(f)) continue
      if (filterFn && !filterFn(f)) continue
      seenRefs.add(f)
      items.push(f)
    }
  }

  const nameList = []
  if (fileName) nameList.push(String(fileName).trim())
  const altLowerSet = new Set()
  if (Array.isArray(alternateNames)) {
    for (let i = 0; i < alternateNames.length; i++) {
      const alt = String(alternateNames[i] || '').trim()
      if (alt) {
        altLowerSet.add(alt.toLowerCase())
        if (nameList.indexOf(alt) === -1) {
          nameList.push(alt)
        }
      }
    }
  }

  for (let n = 0; n < nameList.length; n++) {
    const clean = nameList[n]
    if (folder && typeof folder.getFilesByName === 'function') {
      try {
        addFromIterator(folder.getFilesByName(clean))
        if (FOLDER_FILENAME_ALIASES_) {
          const aliasMap = FOLDER_FILENAME_ALIASES_.get(folder)
          const aliases = aliasMap ? aliasMap.get(clean.toLowerCase()) : null
          if (aliases) {
            for (let a = 0; a < aliases.length; a++) {
              addFromIterator(folder.getFilesByName(aliases[a]))
            }
          }
        }
      } catch (exactErr) {
        state.incompleteLookup = true
        state.lastLookupError = exactErr
      }
    }

    const dotIdx = clean.lastIndexOf('.')
    const stem = (dotIdx > 0 ? clean.slice(0, dotIdx) : clean).toLowerCase()
    const ext = dotIdx > 0 ? clean.slice(dotIdx).toLowerCase() : ''
    const candidates = queryFolderFilesWithFallback_(
      folder,
      "title contains '" +
        stem.replace(/\\/g, '\\\\').replace(/'/g, "\\'") +
        "'",
      state
    )
    if (candidates) {
      addFromIterator(candidates, function (f) {
        const fName = (
          typeof f.getName === 'function' ? f.getName() : f.name || ''
        ).toLowerCase()
        if (!fName) return false
        if (fName === clean.toLowerCase()) return true
        if (ext && !fName.endsWith(ext)) return false
        const fStem = ext ? fName.slice(0, fName.length - ext.length) : fName
        return (
          fName.startsWith(stem + '_') ||
          (fStem.startsWith(stem + ' (v') && /\s\(v\d+\)$/.test(fStem))
        )
      })
    }
  }

  if (folder && altLowerSet.size > 0) {
    const origCandidates = queryFolderFilesWithFallback_(
      folder,
      "fullText contains 'Original-Filename:'",
      state
    )
    if (origCandidates) {
      addFromIterator(origCandidates, function (f) {
        const desc =
          typeof f.getDescription === 'function'
            ? f.getDescription()
            : f.description || ''
        if (!desc) return false
        const lines = String(desc).split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          const trimmedLine = lines[i].trim()
          if (trimmedLine.toLowerCase().startsWith('original-filename:')) {
            const origVal = trimmedLine
              .slice('original-filename:'.length)
              .trim()
              .toLowerCase()
            if (origVal && altLowerSet.has(origVal)) {
              return true
            }
          }
        }
        return false
      })
    }
  }

  if (items.length === 0 && state.incompleteLookup && state.lastLookupError) {
    throw state.lastLookupError
  }

  let idx = 0
  return {
    hasNext: function () {
      if (idx < items.length) return true
      if (state.incompleteLookup && state.lastLookupError) {
        throw state.lastLookupError
      }
      return false
    },
    next: function () {
      return items[idx++]
    },
  }
}

/**
 * Finds and returns the first existing file in `existingFiles` that matches
 * `newFileBlob` by size and MD5 content hash, or null if none match.
 *
 * @param {Object} existingFiles - Iterator of Drive files
 * @param {Object} newFileBlob - Blob of incoming file
 * @param {Object} [helperFns] - Optional helper functions ({ getFileHash })
 * @returns {Object|null} Matching Drive file or null
 */
function findMatchingDuplicateFile_(existingFiles, newFileBlob, helperFns) {
  if (
    !existingFiles ||
    typeof existingFiles.hasNext !== 'function' ||
    !newFileBlob
  ) {
    return null
  }
  const hashFn = helperFns?.getFileHash || getFileHash
  const newFileBytes = extractBlobBytes_(newFileBlob)
  const newFileLength = newFileBytes.length
  let newFileHash = null

  while (existingFiles.hasNext()) {
    const existingFile = existingFiles.next()
    if (extractFileSize_(existingFile) !== newFileLength) {
      continue
    }

    if (newFileHash === null) {
      try {
        newFileHash = hashFn(newFileBlob)
      } catch {
        return null
      }
      // An empty hash means digest computation failed; never treat as a match
      if (!newFileHash) return null
    }

    const existingBlob =
      typeof existingFile.getBlob === 'function'
        ? existingFile.getBlob()
        : existingFile
    const existingHash = hashFn(existingBlob)
    if (existingHash && existingHash === newFileHash) {
      return existingFile
    }
  }
  return null
}

/**
 * Checks if an exact duplicate file already exists in target folder (size match + MD5 hash).
 *
 * @param {Object} existingFiles - Iterator from folder.getFilesByName
 * @param {Object} newFileBlob - Blob of incoming file
 * @param {Object} [helperFns] - Optional helper functions ({ getFileHash })
 * @returns {boolean}
 */
function isDuplicateAttachment(existingFiles, newFileBlob, helperFns) {
  return Boolean(
    findMatchingDuplicateFile_(existingFiles, newFileBlob, helperFns)
  )
}

/**
 * Resolves naming conflicts for attachments. If a file of the same name exists
 * with different content, appends ` (v2)`, ` (v3)`, ... before the extension.
 *
 * @param {Object} folder - Target Drive folder
 * @param {string} fileName - Attachment filename
 * @param {Object} newFileBlob - Blob being saved
 * @param {Object} [_options] - Unused legacy options parameter (kept for signature stability)
 * @returns {string} Safe filename
 */
function resolveAttachmentName(folder, fileName, newFileBlob, _options) {
  const finalName = nextVersionedDriveFilename(folder, fileName)
  if (finalName === null) {
    throw new Error('Attachment version limit exhausted for ' + fileName)
  }
  if (finalName === fileName) {
    return fileName
  }

  if (newFileBlob && typeof newFileBlob.setName === 'function') {
    newFileBlob.setName(finalName)
  }
  registerFolderFileNameAlias_(folder, fileName, finalName)
  return finalName
}

/**
 * Unzips a canonical .zip archive into a dedicated subfolder within targetFolder.
 * Filters out OS artifacts, checks document eligibility, skips duplicates, and tags files.
 *
 * @param {Folder} targetFolder - Parent Google Drive folder
 * @param {Blob|File} zipBlobOrFile - The zip file or blob to extract
 * @param {Object} [services] - Utilities, DriveApp, getFileHash
 * @param {Object} [metadata] - { canonicalDomain, subfolderName, tagBlock, sourceFileName }
 * @returns {Array} Array of saved file summary objects
 */
function extractZipArchiveToSubfolder(
  targetFolder,
  zipBlobOrFile,
  services,
  metadata
) {
  if (!targetFolder) return []
  const utils =
    services?.Utilities || (typeof Utilities !== 'undefined' ? Utilities : null)
  if (!utils || typeof utils.unzip !== 'function') return []

  let zipBlob = zipBlobOrFile
  let fileName = metadata?.sourceFileName || ''
  if (zipBlobOrFile && typeof zipBlobOrFile.getBlob === 'function') {
    zipBlob = zipBlobOrFile.getBlob()
    if (!fileName && typeof zipBlobOrFile.getName === 'function') {
      fileName = zipBlobOrFile.getName()
    }
  } else if (
    !fileName &&
    zipBlobOrFile &&
    typeof zipBlobOrFile.getName === 'function'
  ) {
    fileName = zipBlobOrFile.getName()
  }
  if (!fileName) fileName = 'archive.zip'

  const zipStem = fileName.replace(/\.zip$/i, '')
  if (!zipStem) return []

  const extractedSummaries = []
  try {
    const unzippedBlobs = utils.unzip(zipBlob)
    if (!unzippedBlobs || unzippedBlobs.length === 0) return []

    const maxEntries = 25
    if (unzippedBlobs.length > maxEntries) {
      console.warn(
        '[extractZipArchiveToSubfolder] Archive "' +
          fileName +
          '" contains ' +
          unzippedBlobs.length +
          ' entries; truncating extraction to first ' +
          maxEntries +
          ' entries.'
      )
    }

    const archiveFolder = getOrCreateChildFolder_(targetFolder, zipStem)
    const extractLimit = Math.min(unzippedBlobs.length, maxEntries)
    const helperFns = {
      getFileHash: services?.getFileHash || getFileHash,
    }

    for (let z = 0; z < extractLimit; z++) {
      const entryBlob = unzippedBlobs[z]
      if (!entryBlob) continue
      const entryName =
        typeof entryBlob.getName === 'function'
          ? entryBlob.getName()
          : 'unnamed'

      const slashIdx = Math.max(
        entryName.lastIndexOf('/'),
        entryName.lastIndexOf('\\')
      )
      const baseEntryName =
        slashIdx !== -1 ? entryName.substring(slashIdx + 1) : entryName

      if (
        !baseEntryName ||
        baseEntryName.charAt(0) === '.' ||
        entryName.indexOf('__MACOSX') !== -1 ||
        baseEntryName.toLowerCase() === 'thumbs.db'
      ) {
        continue
      }

      if (
        typeof isEligibleAttachment === 'function' &&
        !isEligibleAttachment(entryBlob)
      ) {
        console.log(
          '[extractZipArchiveToSubfolder] Skipped ineligible file inside zip: ' +
            baseEntryName
        )
        continue
      }

      const existingCandidates = collectCandidateDriveFiles_(
        archiveFolder,
        baseEntryName
      )

      if (
        typeof isDuplicateAttachment === 'function' &&
        isDuplicateAttachment(existingCandidates, entryBlob, helperFns)
      ) {
        console.log(
          '[extractZipArchiveToSubfolder] Skipped exact duplicate inside zip: ' +
            baseEntryName
        )
        continue
      }

      const safeEntryName = resolveAttachmentName(
        archiveFolder,
        baseEntryName,
        entryBlob,
        services
      )
      if (entryBlob && typeof entryBlob.setName === 'function') {
        entryBlob.setName(safeEntryName)
      }
      const extractedFile = archiveFolder.createFile(entryBlob)
      const extractedId =
        typeof extractedFile.getId === 'function' ? extractedFile.getId() : ''
      const extractedUrl =
        typeof extractedFile.getUrl === 'function'
          ? extractedFile.getUrl()
          : 'https://drive.google.com/file/d/' + extractedId

      if (typeof extractedFile.setDescription === 'function') {
        try {
          const desc =
            (metadata?.tagBlock ? metadata.tagBlock + '\n' : '') +
            'Extracted-From: ' +
            fileName
          extractedFile.setDescription(desc)
        } catch {}
      }

      const cDomain = metadata?.canonicalDomain || ''
      const sFolder = metadata?.subfolderName || ''

      extractedSummaries.push({
        name:
          zipStem +
          '/' +
          (typeof extractedFile.getName === 'function'
            ? extractedFile.getName()
            : safeEntryName),
        url: extractedUrl,
        id: extractedId,
        domain: cDomain,
        subfolder: sFolder ? sFolder + '/' + zipStem : zipStem,
      })

      console.log(
        '[extractZipArchiveToSubfolder] Auto-unzipped: ' +
          (cDomain ? cDomain + '/' : '') +
          (sFolder ? sFolder + '/' : '') +
          zipStem +
          '/' +
          safeEntryName
      )
    }
  } catch (unzipErr) {
    console.warn(
      '[extractZipArchiveToSubfolder] Auto-unzip warning for ' +
        fileName +
        ': ' +
        unzipErr.message
    )
  }

  return extractedSummaries
}

/**
 * Unzips an existing .zip file in Google Drive into a subfolder named after the zip stem.
 *
 * @param {string} fileIdOrName - File ID or file name in targetFolder
 * @param {Folder} targetFolder - Drive folder containing the zip file
 * @param {Object} [services] - { DriveApp, Utilities }
 * @returns {Array} Array of extracted file summaries
 */
function unzipExistingDriveArchive(fileIdOrName, targetFolder, services) {
  const drive =
    services?.DriveApp || (typeof DriveApp !== 'undefined' ? DriveApp : null)
  if (!drive && !targetFolder) {
    console.error(
      '[unzipExistingDriveArchive] DriveApp or targetFolder required.'
    )
    return []
  }

  let zipFile = null
  let parentFolder = targetFolder

  if (targetFolder && typeof targetFolder.getFilesByName === 'function') {
    const files = targetFolder.getFilesByName(fileIdOrName)
    if (files && files.hasNext && files.hasNext()) {
      zipFile = files.next()
    }
  }

  if (!zipFile && drive && typeof drive.getFileById === 'function') {
    try {
      zipFile = drive.getFileById(fileIdOrName)
      if (!parentFolder && typeof zipFile.getParents === 'function') {
        const parents = zipFile.getParents()
        if (parents && parents.hasNext && parents.hasNext()) {
          parentFolder = parents.next()
        }
      }
    } catch {}
  }

  if (!zipFile || !parentFolder) {
    console.error(
      '[unzipExistingDriveArchive] Could not locate zip file: ' + fileIdOrName
    )
    return []
  }

  return extractZipArchiveToSubfolder(parentFolder, zipFile, services, {
    sourceFileName: zipFile.getName(),
  })
}

/**
 * Flags an attachment result array as incomplete (non-enumerable `hadErrors`)
 * so callers can durably queue the thread for retry instead of marking it Processed.
 *
 * @param {Object[]} arr - Saved attachment descriptors
 * @returns {Object[]} Same array, flagged
 */
function markAttachmentPersistenceFailed_(arr) {
  Object.defineProperty(arr, 'hadErrors', {
    value: true,
    enumerable: false,
    configurable: true,
  })
  return arr
}

/**
 * Persists attached documents from a canonical email thread to Google Drive along
 * the label's taxonomy path, skipping duplicates and strictly ignoring non-canonical emails.
 *
 * @param {Object} thread - Gmail thread object
 * @param {Object} classification - AI classification result
 * @param {Object} config - Classifier config
 * @param {Object} services - Injected GAS services ({ DriveApp, Utilities, Session })
 * @returns {Object[]} Array of saved file metadata ({ name, url, id, domain, subfolder })
 */
function persistCanonicalAttachmentsToDrive(
  thread,
  classification,
  config,
  services
) {
  // STRICT NON-CANONICAL GATE: If email has no canonical domain, ignore attachments completely!
  if (!isCanonicalClassification(classification, config)) {
    console.log(
      '[persistCanonicalAttachmentsToDrive] Non-canonical or null domain; skipping attachment persistence.'
    )
    return []
  }

  const messages =
    typeof thread.getMessages === 'function' ? thread.getMessages() : []
  // Nothing to persist → no Drive access needed and nothing can be lost.
  const hasEligibleAttachment = messages.some((msg) =>
    getMessageAttachments_(msg).some((att) => isEligibleAttachment(att))
  )
  if (!hasEligibleAttachment) {
    return []
  }

  // From here on, any failure means eligible attachments would be dropped, so the
  // result is flagged (hadErrors) and the caller queues the thread for retry.
  let driveApp = services?.DriveApp
  if (typeof driveApp === 'undefined') {
    driveApp = typeof DriveApp !== 'undefined' ? DriveApp : null
  }
  if (!driveApp) {
    console.error(
      '[persistCanonicalAttachmentsToDrive] DriveApp is unavailable; cannot persist attachments.'
    )
    return markAttachmentPersistenceFailed_([])
  }

  const canonicalDomain =
    classification.canonicalDomain || classification.canonical_label
  const subLabel = classification.subLabel || ''
  const subfolderName = resolveTaxonomySubfolderName(
    canonicalDomain,
    subLabel,
    config
  )

  let targetFolder
  try {
    targetFolder = ensureDriveTaxonomyFolder(
      canonicalDomain,
      subfolderName,
      driveApp,
      driveRootOptions_(config)
    )
  } catch (err) {
    console.error(
      '[persistCanonicalAttachmentsToDrive] Failed to ensure taxonomy folder ' +
        canonicalDomain +
        '/' +
        subfolderName +
        ': ' +
        err.message
    )
    return markAttachmentPersistenceFailed_([])
  }

  const savedFiles = []
  const existingSavedFiles = []
  const helperFns = {
    getFileHash: services?.getFileHash || getFileHash,
  }
  const subject =
    classification?.title ||
    (typeof thread.getFirstMessageSubject === 'function'
      ? thread.getFirstMessageSubject()
      : thread.subject || '')

  messages.forEach((msg) => {
    const attachments = getMessageAttachments_(msg)
    attachments.forEach((att) => {
      if (!isEligibleAttachment(att)) {
        console.log(
          '[persistCanonicalAttachmentsToDrive] Skipped ineligible attachment (signature/tracking pixel or empty): ' +
            (typeof att.getName === 'function' ? att.getName() : 'unnamed')
        )
        return
      }

      const fileName =
        typeof att.getName === 'function' ? att.getName() : att.name
      const targetName = computeMessageAttachmentName_(
        fileName,
        msg,
        subject,
        services
      )
      let finalName = targetName

      try {
        const newFileBlob =
          typeof att.copyBlob === 'function' ? att.copyBlob() : att
        const altNames = targetName !== fileName ? [fileName] : undefined
        const existingFiles = collectCandidateDriveFiles_(
          targetFolder,
          targetName,
          altNames
        )

        const duplicateFile = findMatchingDuplicateFile_(
          existingFiles,
          newFileBlob,
          helperFns
        )
        if (duplicateFile) {
          console.log(
            '[persistCanonicalAttachmentsToDrive] Skipped exact duplicate attachment: ' +
              fileName
          )
          const dupThreadId =
            typeof thread.getId === 'function'
              ? thread.getId()
              : thread.id || ''
          recordAndRepairDuplicateAttachment_(
            duplicateFile,
            dupThreadId,
            msg,
            canonicalDomain,
            subLabel,
            services
          )
          // Still report the already-saved file so retry completion can index every
          // attachment in the thread, not only newly uploaded ones.
          const dupId =
            typeof duplicateFile.getId === 'function'
              ? duplicateFile.getId()
              : ''
          existingSavedFiles.push({
            name:
              typeof duplicateFile.getName === 'function'
                ? duplicateFile.getName()
                : fileName,
            url:
              typeof duplicateFile.getUrl === 'function'
                ? duplicateFile.getUrl()
                : 'https://drive.google.com/file/d/' + dupId,
            id: dupId,
            domain: canonicalDomain,
            subfolder: subfolderName,
          })
          if (fileName.toLowerCase().endsWith('.zip')) {
            const dupName =
              typeof duplicateFile.getName === 'function'
                ? duplicateFile.getName()
                : fileName
            if (newFileBlob && typeof newFileBlob.setName === 'function') {
              newFileBlob.setName(dupName)
            }
            const dupExtracted = extractZipArchiveToSubfolder(
              targetFolder,
              newFileBlob,
              services,
              {
                canonicalDomain: canonicalDomain,
                subfolderName: subfolderName,
                sourceFileName: dupName,
              }
            )
            if (dupExtracted && dupExtracted.length > 0) {
              for (let de = 0; de < dupExtracted.length; de++) {
                savedFiles.push(dupExtracted[de])
              }
            }
          }
          return
        }

        if (
          targetName !== fileName &&
          newFileBlob &&
          typeof newFileBlob.setName === 'function'
        ) {
          newFileBlob.setName(targetName)
        }
        finalName = resolveAttachmentName(
          targetFolder,
          targetName,
          newFileBlob,
          services
        )
        console.log(
          '[persistCanonicalAttachmentsToDrive] Saving attachment to ' +
            canonicalDomain +
            '/' +
            subfolderName +
            ': ' +
            finalName
        )

        const file = targetFolder.createFile(newFileBlob)
        const fileId = typeof file.getId === 'function' ? file.getId() : ''
        const fileUrl =
          typeof file.getUrl === 'function'
            ? file.getUrl()
            : 'https://drive.google.com/file/d/' + fileId

        const tagDate =
          services?.Utilities &&
          typeof services.Utilities.formatDate === 'function'
            ? services.Utilities.formatDate(
                new Date(),
                'GMT',
                "yyyy-MM-dd'T'HH:mm:ss'Z'"
              )
            : new Date().toISOString()
        const threadId =
          typeof thread.getId === 'function' ? thread.getId() : thread.id || ''
        const fromHeader =
          typeof msg.getFrom === 'function' ? msg.getFrom() : ''
        const orgName = fromHeader ? extractSenderOrg_(fromHeader) : ''
        const msgDateObj =
          typeof msg.getDate === 'function' ? msg.getDate() : null
        const docDate =
          msgDateObj instanceof Date && !Number.isNaN(msgDateObj.getTime())
            ? formatMessageDocDate_(msgDateObj, services)
            : ''
        const tagBlock = formatAiDescriptionBlock_({
          indexedAt: tagDate,
          domain: canonicalDomain,
          subLabel: classification.subLabel || '',
          source: 'Gmail Attachment',
          org: orgName,
          docDate: docDate,
          threadId: threadId,
          subject: subject,
          originalName: targetName !== fileName ? fileName : '',
        })

        if (typeof file.setDescription === 'function') {
          try {
            file.setDescription(tagBlock)
          } catch {
            // Non-blocking metadata description tagging
          }
        }
        setDriveApiPropertiesSafe_(
          fileId,
          {
            ai_indexed: 'v2',
            ai_domain: canonicalDomain,
            ai_sublabel: classification.subLabel || '',
            ai_org: orgName,
            ai_doc_date: docDate,
            ai_thread_id: threadId,
          },
          services
        )

        savedFiles.push({
          name: typeof file.getName === 'function' ? file.getName() : finalName,
          url: fileUrl,
          id: fileId,
          domain: canonicalDomain,
          subfolder: subfolderName,
        })

        // Auto-Unzip Enhancement for .zip archives
        if (fileName.toLowerCase().endsWith('.zip')) {
          const extractedFiles = extractZipArchiveToSubfolder(
            targetFolder,
            newFileBlob,
            services,
            {
              canonicalDomain: canonicalDomain,
              subfolderName: subfolderName,
              tagBlock: tagBlock,
              sourceFileName: finalName,
            }
          )
          if (extractedFiles && extractedFiles.length > 0) {
            for (let ef = 0; ef < extractedFiles.length; ef++) {
              savedFiles.push(extractedFiles[ef])
            }
          }
        }
      } catch (saveErr) {
        console.error(
          '[persistCanonicalAttachmentsToDrive] Error saving file ' +
            finalName +
            ': ' +
            saveErr.message
        )
        markAttachmentPersistenceFailed_(savedFiles)
      }
    })
  })

  // Previously saved duplicates are exposed (non-enumerable) so retry completion
  // can index every attachment without changing the "newly saved" result.
  Object.defineProperty(savedFiles, 'existingFiles', {
    value: existingSavedFiles,
    enumerable: false,
    configurable: true,
  })
  return savedFiles
}

/**
 * Resolves the canonical domain (e.g. "01_Household") from thread labels.
 * Inspects both root domain identifiers and canonical sub-label prefixes.
 *
 * @param {string[]} rawLabels - Array of label names on the thread
 * @param {string[]} [canonicalDomains] - Optional list of canonical domain keys
 * @returns {string|null} Canonical domain key or null if non-canonical
 */
function resolveCanonicalDomainFromLabels(rawLabels, canonicalDomains) {
  if (!rawLabels || !Array.isArray(rawLabels)) return null
  const allowed = canonicalDomains || [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]
  // 1. Direct match on root domain codes (e.g. "01_Household")
  for (let i = 0; i < rawLabels.length; i++) {
    const l = rawLabels[i]
    // Compound labels like "02_Finance_Legal/Bills" resolve to their root segment
    const root = String(l || '').split('/')[0]
    if (allowed.includes(root) || /^0[1-7]_/.test(root)) {
      return root
    }
  }
  // 2. Canonical sub-label prefix mapping
  for (let j = 0; j < rawLabels.length; j++) {
    const lName = (rawLabels[j] || '').toLowerCase()
    if (lName.startsWith('household/')) return '01_Household'
    if (lName.startsWith('finance/') || lName.startsWith('legal/'))
      return '02_Finance_Legal'
    if (lName.startsWith('vehicles/')) return '03_Vehicles'
    if (lName.startsWith('family/')) return '04_Family_Health'
    if (lName.startsWith('tech/')) return '05_Tech_Infrastructure'
    if (lName.startsWith('work/') || lName.startsWith('career/'))
      return '06_Work_Career'
    if (
      lName.startsWith('community/') ||
      lName.startsWith('projects/') ||
      lName.startsWith('nonprofit/')
    )
      return '07_Community_NonProfit'
  }
  return null
}

/**
 * True when a taxonomy sub-label (e.g. "Finance/Bills") belongs to the given
 * canonical domain, so unrelated labels like "Personal/Follow-Up" are never
 * used to resolve a Drive subfolder.
 *
 * @param {string} label - Gmail label name
 * @param {string} domain - Canonical domain code
 * @returns {boolean}
 */
function isSubLabelOfDomain_(label, domain) {
  return (
    String(label || '').startsWith(domain + '/') ||
    resolveCanonicalDomainFromLabels([label]) === domain
  )
}

/**
 * Scans historical Gmail threads for attachments across the 7 Canonical Domains,
 * verifies whether each attachment exists in Google Drive under the correct taxonomy path,
 * checks/applies native [AI_INDEXED] description tags, and optionally backfills missing files.
 *
 * @param {Object} [options] - Execution options
 * @param {boolean} [options.dryRun=true] - If true, only reports discrepancies; if false, uploads missing attachments and tags them.
 * @param {string} [options.query] - Custom search query (defaults to searching canonical domain labels with attachments).
 * @param {number} [options.maxThreads=50] - Maximum threads to inspect in this batch.
 * @param {Object} [config] - Classifier configuration (defaults to getAiClassifierConfig()).
 * @param {Object} [services] - Service injection for testing ({ GmailApp, DriveApp, Utilities }).
 * @returns {Object} report
 */
function auditAndBackfillCanonicalAttachments(options, config, services) {
  const opts = options || {}
  const isDryRun = opts.dryRun !== false
  const maxThreads = opts.maxThreads || 50

  const cfg = resolveEffectiveConfig_(config)
  const canonicalDomains = cfg.canonicalDomains || [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]

  const gmail =
    services?.GmailApp || (typeof GmailApp !== 'undefined' ? GmailApp : null)
  const drive =
    services?.DriveApp || (typeof DriveApp !== 'undefined' ? DriveApp : null)
  const utils =
    services?.Utilities || (typeof Utilities !== 'undefined' ? Utilities : null)

  if (!gmail || !drive) {
    throw new Error(
      'GmailApp and DriveApp services are required for attachment audit/backfill.'
    )
  }

  const defaultCanonicalQuery =
    'has:attachment (label:01_Household OR label:02_Finance_Legal OR label:03_Vehicles OR label:04_Family_Health OR label:05_Tech_Infrastructure OR label:06_Work_Career OR label:07_Community_NonProfit OR label:Household OR label:Finance OR label:Vehicles OR label:Family OR label:Tech OR label:Work OR label:Community OR label:Projects OR label:NonProfit)'
  // Nested labels are searched by full path; parent labels do not match children
  // reliably, so include every existing canonical sub-label by name.
  let canonicalSubLabelTerms = []
  if (typeof gmail.getUserLabels === 'function') {
    try {
      canonicalSubLabelTerms = (gmail.getUserLabels() || [])
        .map((lb) =>
          lb && typeof lb.getName === 'function' ? lb.getName() : ''
        )
        .filter(
          (n) =>
            n &&
            n.indexOf('/') !== -1 &&
            !/^(ai|retention)\//i.test(n) &&
            resolveCanonicalDomainFromLabels([n], canonicalDomains)
        )
        .map((n) => 'label:"' + n.replace(/"/g, '') + '"')
    } catch {
      canonicalSubLabelTerms = []
    }
  }
  const defaultQuery =
    canonicalSubLabelTerms.length > 0
      ? defaultCanonicalQuery.replace(
          /\)$/,
          ' OR ' + canonicalSubLabelTerms.join(' OR ') + ')'
        )
      : defaultCanonicalQuery
  const searchQuery = opts.query || defaultQuery

  let threads = []
  if (typeof gmail.search === 'function') {
    threads = sortThreadsByLastMessageDate_(
      gmail.search(searchQuery, 0, maxThreads) || []
    )
  }

  const report = {
    scannedThreads: threads.length,
    threadsWithEligibleAttachments: 0,
    totalAttachmentsInspected: 0,
    totalEligibleAttachments: 0,
    filteredGarbageCount: 0,
    eligibleByType: {},
    filteredByReason: {},
    alreadyStoredAndTagged: 0,
    alreadyStoredUntagged: 0,
    missingFromDrive: 0,
    backfilledCount: 0,
    taggedCount: 0,
    propertiesRepaired: 0,
    dryRun: isDryRun,
    items: [],
  }

  const startTime = Date.now()
  const timeBudgetMs = opts.timeBudgetMs || 270000
  const folderCache = {}

  for (let i = 0; i < threads.length; i++) {
    if (Date.now() - startTime > timeBudgetMs) {
      console.warn(
        '[auditAndBackfillCanonicalAttachments] Execution reached time budget safety ceiling; concluding batch cleanly.'
      )
      report.timeBudgetReached = true
      break
    }

    const thread = threads[i]
    if (!thread) continue
    const threadId =
      typeof thread.getId === 'function' ? thread.getId() : thread.id || ''
    const subject =
      typeof thread.getFirstMessageSubject === 'function'
        ? thread.getFirstMessageSubject()
        : thread.subject || ''

    let rawLabels = []
    if (typeof thread.getLabels === 'function') {
      const labelObjs = thread.getLabels() || []
      rawLabels = labelObjs.map((l) =>
        typeof l.getName === 'function' ? l.getName() : String(l)
      )
    } else if (Array.isArray(thread.labels)) {
      rawLabels = thread.labels
    }

    const canonicalDomain = resolveCanonicalDomainFromLabels(
      rawLabels,
      canonicalDomains
    )
    if (!canonicalDomain) continue

    const isTaxonomySubLabel = (l) =>
      Boolean(
        l &&
        l.includes('/') &&
        !l.toLowerCase().startsWith('ai/') &&
        !l.startsWith('Retention/') &&
        !l.includes('Archives')
      )
    const isDomainSubLabel = (l) =>
      isTaxonomySubLabel(l) && isSubLabelOfDomain_(l, canonicalDomain)
    const subLabel =
      rawLabels.find(
        (l) => isDomainSubLabel(l) && !l.includes(canonicalDomain)
      ) ||
      rawLabels.find((l) => isDomainSubLabel(l)) ||
      ''
    const subfolderName = resolveTaxonomySubfolderName(
      canonicalDomain,
      subLabel,
      cfg
    )

    const msgs =
      typeof thread.getMessages === 'function'
        ? thread.getMessages()
        : thread.messages || []
    const eligibleAtts = []

    msgs.forEach((msg) => {
      const atts = getMessageAttachments_(msg)
      atts.forEach((att) => {
        report.totalAttachmentsInspected++
        const evalResult = evaluateAttachmentEligibility(att)
        if (!evalResult.eligible) {
          report.filteredGarbageCount++
          const reasonKey = evalResult.reason.split(':')[0]
          report.filteredByReason[reasonKey] =
            (report.filteredByReason[reasonKey] || 0) + 1
          return
        }
        eligibleAtts.push({ att: att, msg: msg })
      })
    })

    if (eligibleAtts.length === 0) {
      continue
    }

    const folderKey = `${canonicalDomain}::${subfolderName}`
    let targetFolder = folderCache[folderKey]
    if (targetFolder === undefined) {
      try {
        targetFolder = isDryRun
          ? findDriveTaxonomyFolder_(
              canonicalDomain,
              subfolderName,
              drive,
              driveRootOptions_(cfg)
            )
          : ensureDriveTaxonomyFolder(
              canonicalDomain,
              subfolderName,
              drive,
              driveRootOptions_(cfg)
            )
        folderCache[folderKey] = targetFolder
      } catch (err) {
        console.error(
          '[auditAndBackfillCanonicalAttachments] Error accessing folder ' +
            canonicalDomain +
            '/' +
            subfolderName +
            ': ' +
            err.message
        )
        continue
      }
    }

    let legacyFolders = []
    try {
      legacyFolders = resolveBackfillLegacyFolders_(
        canonicalDomain,
        subLabel,
        subfolderName,
        drive,
        cfg,
        folderCache
      )
    } catch (legacyErr) {
      console.warn(
        '[auditAndBackfillCanonicalAttachments] Legacy folder lookup failed for ' +
          canonicalDomain +
          '/' +
          subfolderName +
          ': ' +
          legacyErr.message
      )
      recordThreadLookupErrorItems_(
        report,
        eligibleAtts,
        {
          threadId: threadId,
          subject: subject,
          canonicalDomain: canonicalDomain,
          subfolderName: subfolderName,
        },
        services,
        legacyErr.message
      )
      continue
    }

    report.threadsWithEligibleAttachments++

    eligibleAtts.forEach((item) => {
      const msg = item.msg
      report.totalEligibleAttachments++
      const metrics = extractBackfillAttachmentMetrics_(
        item.att,
        msg,
        subject,
        services
      )
      report.eligibleByType[metrics.ext] =
        (report.eligibleByType[metrics.ext] || 0) + 1

      const lookupSpec = {
        targetName: metrics.targetName,
        fileName: metrics.fileName,
        altNames: metrics.altNames,
        newFileBlob: metrics.newFileBlob,
        helperFns: {
          getFileHash: getFileHash,
          Utilities: utils,
        },
        threadId: threadId,
        isDryRun: isDryRun,
      }

      let foundFile = null
      let itemSubfolder = subfolderName
      try {
        const lookupMatch = findBackfillAttachmentAcrossFolders_(
          targetFolder,
          legacyFolders,
          lookupSpec,
          services
        )
        foundFile = lookupMatch.file
        if (lookupMatch.effectiveSubfolder) {
          itemSubfolder = lookupMatch.effectiveSubfolder
        }
      } catch (lookupErr) {
        pushBackfillReportItem_(
          report,
          {
            threadId: threadId,
            subject: subject,
            fileName: metrics.fileName,
            fileSizeKb: metrics.fileSizeKb,
            mimeType: metrics.mimeType,
            ext: metrics.ext,
            canonicalDomain: canonicalDomain,
            subfolder: subfolderName,
          },
          'LOOKUP_ERROR',
          { error: lookupErr.message }
        )
        return
      }

      const tagDate =
        utils && typeof utils.formatDate === 'function'
          ? utils.formatDate(new Date(), 'GMT', "yyyy-MM-dd'T'HH:mm:ss'Z'")
          : new Date().toISOString()
      const fromHeader =
        msg && typeof msg.getFrom === 'function' ? msg.getFrom() : ''
      const orgName = fromHeader ? extractSenderOrg_(fromHeader) : ''
      const msgDateObj =
        msg && typeof msg.getDate === 'function' ? msg.getDate() : null
      const docDate =
        msgDateObj instanceof Date && !Number.isNaN(msgDateObj.getTime())
          ? formatMessageDocDate_(msgDateObj, services)
          : ''
      const tagBlock = formatAiDescriptionBlock_({
        indexedAt: tagDate,
        domain: canonicalDomain,
        subLabel: subLabel,
        source: 'Gmail Attachment Backfill',
        org: orgName,
        docDate: docDate,
        threadId: threadId,
        subject: subject,
        originalName:
          metrics.targetName !== metrics.fileName ? metrics.fileName : '',
      })
      const driveProps = {
        ai_indexed: 'v2',
        ai_domain: canonicalDomain,
        ai_sublabel: subLabel,
        ai_org: orgName,
        ai_doc_date: docDate,
        ai_thread_id: threadId,
      }
      const itemCtx = {
        threadId: threadId,
        subject: subject,
        fileName: metrics.fileName,
        targetName: metrics.targetName,
        fileSizeKb: metrics.fileSizeKb,
        mimeType: metrics.mimeType,
        ext: metrics.ext,
        canonicalDomain: canonicalDomain,
        subfolder: itemSubfolder,
        tagBlock: tagBlock,
        driveProps: driveProps,
      }

      if (foundFile && isDryRun) {
        const desc =
          typeof foundFile.getDescription === 'function'
            ? foundFile.getDescription()
            : ''
        if (desc && desc.includes('[AI_INDEXED]')) {
          report.alreadyStoredAndTagged++
          pushBackfillReportItem_(report, itemCtx, 'ALREADY_STORED_AND_TAGGED')
        } else {
          report.alreadyStoredUntagged++
          pushBackfillReportItem_(report, itemCtx, 'STORED_BUT_UNTAGGED')
        }
        return
      }
      if (foundFile) {
        reconcileFoundBackfillFileLive_(foundFile, itemCtx, report, services)
        return
      }
      if (!isDryRun && targetFolder) {
        createOrReconcileMissingBackfillFileLive_(
          targetFolder,
          legacyFolders,
          lookupSpec,
          itemCtx,
          report,
          services
        )
        return
      }
      report.missingFromDrive++
      pushBackfillReportItem_(report, itemCtx, 'MISSING_FROM_DRIVE')
    })
  }

  return report
}

/**
 * Convenience runner for dry-run historical attachment audit.
 */
function runDryRunAttachmentAudit(options, config, services) {
  const opts = Object.assign({ dryRun: true, maxThreads: 50 }, options || {})
  const report = auditAndBackfillCanonicalAttachments(opts, config, services)

  console.log('===============================================================')
  console.log(' CANONICAL ATTACHMENT AUDIT MANIFEST (DRY RUN)')
  console.log('===============================================================')
  console.log(
    'Scanned Threads: ' +
      report.scannedThreads +
      ' | Total Attachments Inspected: ' +
      report.totalAttachmentsInspected +
      ' | Eligible: ' +
      report.totalEligibleAttachments +
      ' | Filtered Garbage: ' +
      report.filteredGarbageCount
  )
  console.log('---------------------------------------------------------------')
  console.log('ELIGIBLE ATTACHMENTS BY TYPE:')
  Object.keys(report.eligibleByType || {}).forEach(function (type) {
    console.log('  .' + type + ': ' + report.eligibleByType[type])
  })
  console.log('FILTERED GARBAGE BY REASON:')
  Object.keys(report.filteredByReason || {}).forEach(function (reason) {
    console.log('  ' + reason + ': ' + report.filteredByReason[reason])
  })
  console.log('---------------------------------------------------------------')
  console.log('CURATED FILES SCHEDULED FOR DRIVE STORAGE:')
  if (!report.items || report.items.length === 0) {
    console.log('  (None - zero files qualify for Drive storage)')
  } else {
    report.items.forEach(function (item, idx) {
      console.log(
        '  [' +
          (idx + 1) +
          '] [' +
          item.domain +
          '/' +
          item.subfolder +
          '] ' +
          item.fileName +
          ' (' +
          item.fileSizeKb +
          ' KB) - Subject: "' +
          item.subject +
          '"'
      )
    })
  }
  console.log('===============================================================')

  return report
}

/**
 * Convenience runner for live historical attachment backfill.
 */
function runLiveAttachmentBackfill(options, config, services) {
  const opts = Object.assign({ dryRun: false, maxThreads: 50 }, options || {})
  return auditAndBackfillCanonicalAttachments(opts, config, services)
}

/**
 * Detects whether a first argument passed to a trigger handler is a Google Apps Script
 * time-driven event object rather than a classifier configuration object.
 *
 * @param {*} obj - Candidate argument
 * @returns {boolean} True if obj is a GAS trigger event payload
 */
function isTriggerEventObject_(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false
  }
  const hasClassifierConfigKey =
    'geminiApiKey' in obj ||
    'canonicalDomains' in obj ||
    'unprocessedQuery' in obj ||
    'processedLabel' in obj ||
    'auditLookbackDays' in obj ||
    'auditDigestEmail' in obj ||
    'userAccountEmail' in obj ||
    'driveApp' in obj
  if (hasClassifierConfigKey) {
    return false
  }
  return (
    'triggerUid' in obj ||
    'authMode' in obj ||
    ('year' in obj && 'month' in obj && 'hour' in obj)
  )
}

/**
 * Resolves the effective classifier configuration, ignoring GAS time-driven
 * trigger event objects when functions are invoked directly by ScriptApp triggers.
 *
 * @param {Object} [customConfig] - Optional custom config or trigger event object
 * @returns {Object} Effective configuration
 */
function resolveEffectiveConfig_(customConfig) {
  if (
    customConfig &&
    typeof customConfig === 'object' &&
    !isTriggerEventObject_(customConfig)
  ) {
    return customConfig
  }
  return typeof getAiClassifierConfig === 'function'
    ? getAiClassifierConfig()
    : {}
}

/**
 * Extracts a numeric timestamp (ms) from a Gmail thread for deterministic sorting.
 *
 * @param {Object} thread - GmailThread or mock object
 * @returns {number} Epoch milliseconds or 0 if unavailable
 */
function getThreadLastMessageTimestamp_(thread) {
  if (!thread || typeof thread !== 'object') return 0
  try {
    const d =
      typeof thread.getLastMessageDate === 'function'
        ? thread.getLastMessageDate()
        : thread.lastMessageDate
    if (d instanceof Date && !Number.isNaN(d.getTime())) return d.getTime()
    if (typeof d === 'number' && Number.isFinite(d)) return d
    if (typeof d === 'string') {
      const parsed = Date.parse(d)
      if (!Number.isNaN(parsed)) return parsed
    }
  } catch {
    // Non-blocking fallback
  }
  return 0
}

/**
 * Sorts an array of Gmail threads by last-message date (newest first),
 * preserving original order when timestamps are equal or absent.
 *
 * @param {Array} threads - Array of GmailThread objects
 * @returns {Array} Sorted shallow copy of threads
 */
function sortThreadsByLastMessageDate_(threads) {
  if (!Array.isArray(threads) || threads.length <= 1) {
    return Array.isArray(threads) ? threads.slice() : []
  }
  return threads
    .map(function (thread, index) {
      return {
        thread: thread,
        index: index,
        ts: getThreadLastMessageTimestamp_(thread),
      }
    })
    .sort(function (a, b) {
      if (b.ts !== a.ts) {
        return b.ts - a.ts
      }
      return a.index - b.index
    })
    .map(function (entry) {
      return entry.thread
    })
}

/**
 * Appends a `Thread-ID:` line to a deduplicated Drive file's description so a
 * later realignment can tell the file is shared across threads. Best effort.
 *
 * @param {Object} file - Drive file
 * @param {string} threadId - Thread that deduplicated against the file
 */
function recordDriveFileCoOwner_(file, threadId) {
  if (!file || !threadId || typeof file.setDescription !== 'function') return
  try {
    const desc =
      (typeof file.getDescription === 'function' && file.getDescription()) || ''
    if (desc.indexOf('Thread-ID: ' + threadId) !== -1) return
    file.setDescription(desc + '\nThread-ID: ' + threadId)
  } catch (e) {
    console.warn(
      '[recordDriveFileCoOwner_] Could not record co-owner: ' + e.message
    )
  }
}

/**
 * True when the file's description names a thread other than `threadId`, i.e.
 * it was deduplicated across threads and is not exclusively owned.
 *
 * @param {Object} file - Drive file
 * @param {string} threadId - Thread being realigned
 * @returns {boolean}
 */
function isDescriptionSharedWithOtherThreads_(desc, threadId) {
  const ids = String(desc || '').match(/Thread-ID: *(\S+)/g) || []
  return ids.some(function (m) {
    return m.replace(/Thread-ID: */, '') !== threadId
  })
}

function isDriveFileSharedWithOtherThreads_(file, threadId) {
  const desc =
    typeof file.getDescription === 'function'
      ? file.getDescription() || ''
      : file.description || ''
  return isDescriptionSharedWithOtherThreads_(desc, threadId)
}

/**
 * Verifies that a candidate Drive file in `oldFolder` actually belongs to the
 * thread attachment being relocated (`Thread-ID` description match or size/hash match),
 * preventing unrelated files that share a generic filename (e.g. `invoice.pdf`) from being moved.
 *
 * @param {Object} fileCandidate - Drive file object
 * @param {Object} att - Gmail attachment object
 * @param {string} threadId - Current Gmail thread ID
 * @param {Object} [helperFns] - Optional helper functions ({ getFileHash })
 * @returns {boolean} True if fileCandidate matches the thread attachment
 */
function doesDriveFileMatchThreadAttachment_(
  fileCandidate,
  att,
  threadId,
  helperFns
) {
  if (!fileCandidate || !att) return false
  const desc =
    typeof fileCandidate.getDescription === 'function'
      ? fileCandidate.getDescription() || ''
      : fileCandidate.description || ''
  if (desc && desc.indexOf('Thread-ID:') !== -1) {
    // Thread metadata is provenance, not proof: a thread can hold several
    // same-named attachments, so a matching Thread-ID still requires a content
    // match below. Ingestion dedupes identical content across threads, so audits
    // may also accept a content match from another thread.
    const sameThread =
      Boolean(threadId) && desc.indexOf('Thread-ID: ' + threadId) !== -1
    if (!sameThread && !(helperFns && helperFns.allowCrossThreadContentMatch)) {
      return false
    }
  }

  const candidateSize = extractFileSize_(fileCandidate)
  const attSize = extractFileSize_(att) || extractBlobBytes_(att).length
  if (candidateSize > 0 && attSize > 0 && candidateSize !== attSize) {
    return false
  }

  const hashFn = (helperFns && helperFns.getFileHash) || getFileHash
  const candidateBlob =
    typeof fileCandidate.getBlob === 'function'
      ? fileCandidate.getBlob()
      : fileCandidate
  const attBlob = typeof att.copyBlob === 'function' ? att.copyBlob() : att
  const candidateHash = hashFn(candidateBlob)
  const attHash = hashFn(attBlob)
  if (candidateHash && attHash) {
    return candidateHash === attHash
  }

  // Content could not be verified (a digest is unavailable): never assume a match.
  return false
}

function renameDriveEntityForRelocation_(entity, newName) {
  if (typeof entity.setName === 'function') entity.setName(newName)
  if (typeof entity.getName === 'function' && entity.getName() !== newName) {
    entity.name = newName
    entity.getName = function () {
      return newName
    }
  }
}

function relocateZipExtractedFolder_(
  oldFolder,
  newFolder,
  oldZipStem,
  destZipStem,
  isShared
) {
  if (!oldZipStem || typeof oldFolder.getFoldersByName !== 'function') return
  const oldSubIter = oldFolder.getFoldersByName(oldZipStem)
  if (
    !oldSubIter ||
    typeof oldSubIter.hasNext !== 'function' ||
    !oldSubIter.hasNext()
  ) {
    return
  }
  const oldExtractedFolder = oldSubIter.next()
  if (!isShared && typeof oldExtractedFolder.moveTo === 'function') {
    if (destZipStem !== oldZipStem) {
      renameDriveEntityForRelocation_(oldExtractedFolder, destZipStem)
    }
    oldExtractedFolder.moveTo(newFolder)
  } else if (typeof oldExtractedFolder.getFiles === 'function') {
    const destExtractedFolder = getOrCreateChildFolder_(newFolder, destZipStem)
    const extFiles = oldExtractedFolder.getFiles()
    if (extFiles && typeof extFiles.hasNext === 'function') {
      while (extFiles.hasNext()) {
        const ef = extFiles.next()
        if (isShared && typeof ef.makeCopy === 'function') {
          ef.makeCopy(
            typeof ef.getName === 'function' ? ef.getName() : '',
            destExtractedFolder
          )
        } else if (typeof ef.moveTo === 'function') {
          ef.moveTo(destExtractedFolder)
        }
      }
    }
  }
}

/**
 * Reclassifies historical threads matching a custom Gmail search query.
 * Useful for retroactive alignment of misclassified or misattributed threads.
 *
 * @param {string} searchQuery - Gmail search query
 * @param {Object} [options] - Options: { maxThreads: 20, dryRun: false }
 * @param {Object} [config] - Classifier config
 * @param {Object} [services] - Dependency injection for testing { GmailApp, Utilities, classifyFn }
 * @returns {Object} Report of reclassified threads
 */
function refreshRelocatedFileClassification_(
  destFile,
  newDomain,
  newSubLabel,
  services
) {
  if (!destFile) return
  if (
    typeof destFile.getDescription === 'function' &&
    typeof destFile.setDescription === 'function'
  ) {
    try {
      const desc = destFile.getDescription() || ''
      if (desc) {
        let nextDesc = desc
        if (newDomain && /^Domain:.*$/m.test(nextDesc)) {
          nextDesc = nextDesc.replace(/^Domain:.*$/m, 'Domain: ' + newDomain)
        }
        if (newSubLabel !== undefined && /^Sub-label:.*$/m.test(nextDesc)) {
          nextDesc = nextDesc.replace(
            /^Sub-label:.*$/m,
            'Sub-label: ' + (newSubLabel || '')
          )
        }
        if (nextDesc !== desc) {
          destFile.setDescription(nextDesc)
        }
      }
    } catch {
      // Non-blocking metadata description refresh
    }
  }
  const destId = typeof destFile.getId === 'function' ? destFile.getId() : ''
  if (destId) {
    setDriveApiPropertiesSafe_(
      destId,
      {
        ai_domain: newDomain || '',
        ai_sublabel: newSubLabel ? newSubLabel : null,
      },
      services
    )
  }
}

function refreshSameFolderAttachmentsClassification_(
  msgs,
  threadId,
  newDomain,
  newSubLabel,
  newSubfolder,
  title,
  drive,
  cfg,
  relocServices,
  relocatedAtts
) {
  const sameFolder = findDriveTaxonomyFolder_(
    newDomain,
    newSubfolder,
    drive,
    driveRootOptions_(cfg)
  )
  if (!sameFolder) return
  const helperFns = {
    getFileHash: relocServices?.getFileHash || getFileHash,
  }
  msgs.forEach(function (msg) {
    const atts = getMessageAttachments_(msg)
    atts.forEach(function (att) {
      if (
        (relocatedAtts && relocatedAtts.has(att)) ||
        !isEligibleAttachment(att)
      ) {
        return
      }
      const attName = typeof att.getName === 'function' ? att.getName() : ''
      if (!attName) return
      const canonicalAttName = computeMessageAttachmentName_(
        attName,
        msg,
        title || '',
        relocServices
      )
      const altNames = canonicalAttName !== attName ? [attName] : undefined
      const existingFiles = collectCandidateDriveFiles_(
        sameFolder,
        canonicalAttName,
        altNames
      )
      while (
        existingFiles &&
        typeof existingFiles.hasNext === 'function' &&
        existingFiles.hasNext()
      ) {
        const cand = existingFiles.next()
        if (
          doesDriveFileMatchThreadAttachment_(cand, att, threadId, helperFns)
        ) {
          withDriveAttachmentLock_(relocServices, function () {
            if (!isDriveFileSharedWithOtherThreads_(cand, threadId)) {
              refreshRelocatedFileClassification_(
                cand,
                newDomain,
                newSubLabel,
                relocServices
              )
            }
          })
          break
        }
      }
    })
  })
}

function reclassifyThreadsByQuery(searchQuery, options, config, services) {
  const opts = Object.assign(
    { maxThreads: 20, dryRun: false, timeBudgetMs: 240000 },
    options || {}
  )
  const cfg = resolveEffectiveConfig_(config)
  const gmail =
    (services && services.GmailApp) ||
    (typeof GmailApp !== 'undefined' ? GmailApp : null)
  const classifyFn =
    (services && services.classifyFn) ||
    function (s, sub, sn, c) {
      return classifyWithGemini(s, sub, sn, c, services)
    }

  if (!gmail) {
    throw new Error('GmailApp service is required for reclassifying threads.')
  }

  console.log(
    '[reclassifyThreadsByQuery] Query: ' +
      searchQuery +
      ' (dryRun: ' +
      opts.dryRun +
      ', maxThreads: ' +
      opts.maxThreads +
      ')'
  )

  const rawThreads = gmail.search(searchQuery, 0, opts.maxThreads) || []
  const threads = sortThreadsByLastMessageDate_(rawThreads)
  console.log(
    '[reclassifyThreadsByQuery] Found ' +
      threads.length +
      ' thread(s) matching query.'
  )

  const results = []
  const startTime = Date.now()
  const timeBudgetMs = opts.timeBudgetMs || 240000

  for (let i = 0; i < threads.length; i++) {
    if (Date.now() - startTime > timeBudgetMs) {
      console.warn(
        '[reclassifyThreadsByQuery] Execution safety ceiling reached (' +
          Math.round((Date.now() - startTime) / 1000) +
          's); completing batch cleanly.'
      )
      break
    }

    const thread = threads[i]
    const threadId =
      typeof thread.getId === 'function'
        ? thread.getId()
        : thread.id || String(i)
    const msgs =
      typeof thread.getMessages === 'function' ? thread.getMessages() : []
    if (!msgs || msgs.length === 0) continue
    const firstMessage = msgs[0]
    const sender =
      typeof firstMessage.getFrom === 'function' ? firstMessage.getFrom() : ''
    const subject =
      typeof firstMessage.getSubject === 'function'
        ? firstMessage.getSubject()
        : ''
    let snippet =
      typeof firstMessage.getPlainBody === 'function'
        ? firstMessage.getPlainBody().substring(0, 500)
        : ''
    snippet = enrichSnippetWithAttachments_(snippet, firstMessage)

    let rawLabels = []
    if (typeof thread.getLabels === 'function') {
      const labelObjs = thread.getLabels() || []
      rawLabels = labelObjs.map(function (l) {
        return typeof l.getName === 'function' ? l.getName() : String(l)
      })
    }

    let classification = null
    try {
      classification =
        deterministicRuleClassify_(sender, subject, snippet, thread, cfg) ||
        classifyFn(sender, subject, snippet, cfg)
    } catch (e) {
      console.warn(
        '[reclassifyThreadsByQuery] Classifier exception: ' + e.message
      )
    }
    if (!classification) continue
    let oldDomain = resolveCanonicalDomainFromLabels(
      rawLabels,
      cfg.canonicalDomains
    )
    if (!oldDomain) {
      const oldCanonical = rawLabels.filter(function (l) {
        return (
          (cfg.canonicalDomains || []).indexOf(l) !== -1 || /^0[1-7]_/.test(l)
        )
      })
      oldDomain = oldCanonical.length > 0 ? oldCanonical[0] : null
    }
    const oldSubLabel =
      rawLabels.find(function (l) {
        return (
          l.indexOf('/') !== -1 &&
          l !== oldDomain &&
          (!oldDomain || isSubLabelOfDomain_(l, oldDomain)) &&
          l.toLowerCase().indexOf('ai/') !== 0 &&
          l.indexOf('Archives') === -1 &&
          l.indexOf('Retention/') === -1
        )
      }) || ''

    const newDomain =
      classification.canonicalDomain || classification.canonical_label
    let newSubLabel = classification.subLabel || ''
    const tldChanged = oldDomain && newDomain && oldDomain !== newDomain

    const attachmentsMoved = []
    let attachmentsSaved = []

    if (!opts.dryRun) {
      let primaryTag = classification.subLabel
      if (!primaryTag || isRootDomainLabel(primaryTag)) {
        const domainKey =
          classification.canonicalDomain || classification.canonical_label
        primaryTag =
          (domainKey && DEFAULT_DOMAIN_SUBLABEL_MAP[domainKey]) ||
          domainKey ||
          null
      }
      let targetLabel = null
      if (primaryTag && typeof thread.addLabel === 'function') {
        targetLabel = ensureGmailLabel(
          primaryTag,
          gmail,
          services && services.Gmail
        )
        if (!targetLabel) {
          const retryObj = ensureGmailLabel(
            cfg.retryLabel || 'AI/Needs-Retry',
            gmail,
            services && services.Gmail
          )
          if (retryObj) {
            thread.addLabel(retryObj)
          }
          continue
        }
      }
      cleanConflictingLabels(
        thread,
        classification.canonicalDomain,
        primaryTag || classification.subLabel,
        cfg
      )
      if (targetLabel) {
        thread.addLabel(targetLabel)
      }
      // Use the label that was actually applied for Drive paths and summaries
      classification = withEffectiveSubLabel_(classification, primaryTag)
      newSubLabel = classification.subLabel || ''
      const userSent = isThreadSentOrRepliedByUser(thread, cfg.userAccountEmail)
      if (userSent) {
        classification.category = 'Primary'
        classification.action = 'keep'
      }
      if (
        classification.category &&
        classification.category !== 'Primary' &&
        classification.action !== 'trash'
      ) {
        classification.action = 'archive'
      }
      if (classification.category && classification.action !== 'trash') {
        setGmailCategoryTab(thread, classification.category)
      }

      const requestedDestructive =
        classification.action === 'archive' || classification.action === 'trash'
      const destructiveOk = isDestructiveActionAllowed_(classification)

      if (requestedDestructive && destructiveOk) {
        if (
          classification.action === 'trash' &&
          typeof thread.moveToTrash === 'function'
        ) {
          thread.moveToTrash()
        } else if (
          classification.action === 'archive' &&
          typeof thread.moveToArchive === 'function'
        ) {
          thread.moveToArchive()
        }
      }

      // Recovered actionable threads must return to the inbox
      if (
        classification.category === 'Primary' &&
        classification.action === 'keep' &&
        !userSent &&
        typeof thread.isInInbox === 'function' &&
        !thread.isInInbox() &&
        typeof thread.moveToInbox === 'function'
      ) {
        thread.moveToInbox()
      }

      if (cfg.processedLabel && typeof thread.addLabel === 'function') {
        const processedLabel = ensureGmailLabel(cfg.processedLabel, gmail)
        thread.addLabel(processedLabel)
      }

      // Drive attachment relocation & backfill
      const drive =
        (services && services.DriveApp) ||
        (typeof DriveApp !== 'undefined' ? DriveApp : null)
      if (drive && isCanonicalClassification(classification, cfg)) {
        const newSubfolder = resolveTaxonomySubfolderName(
          newDomain,
          newSubLabel,
          cfg
        )
        const candidateOldSubfolders = resolveLegacySubfolderCandidates_(
          oldDomain,
          oldSubLabel,
          oldDomain === newDomain ? newSubfolder : '',
          cfg
        )

        const relocServices = Object.assign({}, services || {}, {
          DriveApp: drive,
          Utilities:
            services && services.Utilities
              ? services.Utilities
              : typeof Utilities !== 'undefined'
                ? Utilities
                : null,
          Session:
            services && services.Session
              ? services.Session
              : typeof Session !== 'undefined'
                ? Session
                : null,
        })

        // Relocate existing attachments if folder path changed (including legacy dynamic folders)
        const relocatedAtts = new Set()
        if (oldDomain && candidateOldSubfolders.length > 0) {
          try {
            const oldFolderEntries = []
            for (
              let sfIdx = 0;
              sfIdx < candidateOldSubfolders.length;
              sfIdx++
            ) {
              const candSub = candidateOldSubfolders[sfIdx]
              const foundOld = findDriveTaxonomyFolder_(
                oldDomain,
                candSub,
                drive,
                driveRootOptions_(cfg)
              )
              if (foundOld) {
                oldFolderEntries.push({ subfolder: candSub, folder: foundOld })
              }
            }
            if (oldFolderEntries.length > 0) {
              const newFolder = ensureDriveTaxonomyFolder(
                newDomain,
                newSubfolder,
                drive,
                driveRootOptions_(cfg)
              )
              const helperFns = {
                getFileHash: services?.getFileHash || getFileHash,
              }

              msgs.forEach(function (msg) {
                const atts = getMessageAttachments_(msg)
                atts.forEach(function (att) {
                  if (!isEligibleAttachment(att)) return
                  const attName =
                    typeof att.getName === 'function' ? att.getName() : ''
                  if (!attName) return

                  const canonicalAttName = computeMessageAttachmentName_(
                    attName,
                    msg,
                    classification?.title || '',
                    relocServices
                  )
                  const altNames =
                    canonicalAttName !== attName ? [attName] : undefined
                  let relocated = false
                  for (
                    let ofIdx = 0;
                    ofIdx < oldFolderEntries.length && !relocated;
                    ofIdx++
                  ) {
                    const oldEntry = oldFolderEntries[ofIdx]
                    const oldFolder = oldEntry.folder
                    const oldSubfolder = oldEntry.subfolder
                    const existingFiles = collectCandidateDriveFiles_(
                      oldFolder,
                      canonicalAttName,
                      altNames
                    )
                    while (
                      existingFiles &&
                      typeof existingFiles.hasNext === 'function' &&
                      existingFiles.hasNext()
                    ) {
                      const fileToMove = existingFiles.next()
                      if (
                        typeof fileToMove.moveTo === 'function' &&
                        doesDriveFileMatchThreadAttachment_(
                          fileToMove,
                          att,
                          threadId,
                          helperFns
                        )
                      ) {
                        const relocatedMeta = relocateMatchedAttachmentFile_(
                          fileToMove,
                          attName,
                          newFolder,
                          newDomain,
                          newSubLabel,
                          threadId,
                          relocServices
                        )
                        const oldFileName = relocatedMeta.oldFileName
                        const destFileName = relocatedMeta.destFileName
                        const isShared = relocatedMeta.isShared
                        if (attName.toLowerCase().endsWith('.zip')) {
                          const oldZipStem = oldFileName.replace(/\.zip$/i, '')
                          const destZipStem = destFileName.replace(
                            /\.zip$/i,
                            ''
                          )
                          relocateZipExtractedFolder_(
                            oldFolder,
                            newFolder,
                            oldZipStem,
                            destZipStem,
                            isShared
                          )
                        }
                        attachmentsMoved.push({
                          name: destFileName,
                          from: oldDomain + '/' + oldSubfolder,
                          to: newDomain + '/' + newSubfolder,
                        })
                        console.log(
                          '[reclassifyThreadsByQuery] Relocated attachment "' +
                            destFileName +
                            '" from ' +
                            oldDomain +
                            '/' +
                            oldSubfolder +
                            ' to ' +
                            newDomain +
                            '/' +
                            newSubfolder
                        )
                        relocatedAtts.add(att)
                        relocated = true
                        break
                      }
                    }
                  }
                })
              })
            }
          } catch (e) {
            console.warn(
              '[reclassifyThreadsByQuery] Drive relocation warning: ' +
                e.message
            )
          }
        }

        if (
          oldDomain &&
          oldDomain === newDomain &&
          String(oldSubLabel || '').toLowerCase() !==
            String(newSubLabel || '').toLowerCase()
        ) {
          try {
            refreshSameFolderAttachmentsClassification_(
              msgs,
              threadId,
              newDomain,
              newSubLabel,
              newSubfolder,
              classification?.title || '',
              drive,
              cfg,
              relocServices,
              relocatedAtts
            )
          } catch (sameErr) {
            console.warn(
              '[reclassifyThreadsByQuery] Same-folder refresh warning: ' +
                sameErr.message
            )
          }
        }

        // Persist any eligible attachments not yet preserved
        const saved = persistCanonicalAttachmentsToDrive(
          thread,
          classification,
          cfg,
          relocServices
        )
        if (saved && saved.length > 0) {
          attachmentsSaved = saved
        }
        if (saved && saved.hadErrors) {
          // Persistence failed: undo successful completion and queue a durable retry
          const processedName = cfg.processedLabel || 'Processed'
          try {
            const processedObj = ensureGmailLabel(processedName, gmail)
            if (processedObj && typeof thread.removeLabel === 'function') {
              thread.removeLabel(processedObj)
            }
            const retryObj = ensureGmailLabel(
              cfg.retryLabel || 'AI/Needs-Retry',
              gmail
            )
            if (retryObj && typeof thread.addLabel === 'function') {
              thread.addLabel(retryObj)
            }
          } catch (retryErr) {
            console.warn(
              '[reclassifyThreadsByQuery] Failed to queue attachment retry: ' +
                retryErr.message
            )
          }
          console.warn(
            '[reclassifyThreadsByQuery] Attachment persistence failed; queued thread ' +
              threadId +
              ' for retry.'
          )
        }
      }
    }

    const labelChanged = oldDomain !== newDomain || oldSubLabel !== newSubLabel
    const summary = {
      threadId: threadId,
      subject: subject,
      sender: sender,
      oldDomain: oldDomain,
      oldSubLabel: oldSubLabel,
      newDomain: newDomain,
      newSubLabel: newSubLabel,
      labelChanged: labelChanged,
      tldChanged: !!tldChanged,
      action: classification.action,
      category: classification.category,
      attachmentsMoved: attachmentsMoved,
      attachmentsSaved: attachmentsSaved,
    }

    results.push(summary)
  }

  if (opts.dryRun) {
    console.log(
      '==============================================================='
    )
    console.log(
      '             HISTORICAL REALIGNMENT AUDIT (DRY RUN)            '
    )
    console.log(
      '==============================================================='
    )
    console.log('Query: ' + searchQuery)
    console.log('Scanned: ' + threads.length + ' thread(s)')
    console.log('Audited: ' + results.length)
    results.forEach(function (item, idx) {
      console.log(
        '  [' +
          (idx + 1) +
          '] Thread: ' +
          item.threadId +
          ' | Subject: "' +
          item.subject +
          '"'
      )
      console.log(
        '      Old: ' +
          (item.oldSubLabel || item.oldDomain || '(none)') +
          ' -> New: ' +
          (item.newSubLabel || item.newDomain) +
          (item.labelChanged ? ' [CHANGES]' : ' [MATCHES]')
      )
      console.log(
        '      TLD Changed: ' +
          item.tldChanged +
          ' | Action: ' +
          item.action +
          ' | Category: ' +
          item.category
      )
      if (item.attachmentsMoved && item.attachmentsMoved.length > 0) {
        console.log(
          '      Attachments to move: ' + JSON.stringify(item.attachmentsMoved)
        )
      }
    })
    console.log(
      '==============================================================='
    )
  }

  return {
    query: searchQuery,
    scanned: threads.length,
    reclassified: results.length,
    dryRun: opts.dryRun,
    items: results,
  }
}

/**
 * Automatically identifies career/employment emails from the past 14 days that were
 * missed or prematurely labeled 'Processed' without receiving a canonical career tag.
 * Reverts 'Processed' and applies 'AI/Needs-Retry' to durably queue them for classification.
 */
function revertAndQueueMissedCareerEmails(gmailApp, config) {
  const gmail = gmailApp || (typeof GmailApp !== 'undefined' ? GmailApp : null)
  if (!gmail || typeof gmail.search !== 'function') return []

  const cfg = resolveEffectiveConfig_(config)
  const retryLabelName = cfg.retryLabel || 'AI/Needs-Retry'
  const processedLabelName = cfg.processedLabel || 'Processed'

  const retryLabel = ensureGmailLabel(retryLabelName, gmail)
  const processedLabel = ensureGmailLabel(processedLabelName, gmail)

  const recoverySearch =
    'newer_than:14d -category:promotions -category:social -category:forums (subject:"Employment Agreement" OR subject:"Employment Contract" OR subject:"Offer Letter" OR subject:"Job Offer")'

  const modifiedThreadIds = []
  try {
    const rawThreads = gmail.search(recoverySearch, 0, 20) || []
    const threads = sortThreadsByLastMessageDate_(rawThreads)
    for (let i = 0; i < threads.length; i++) {
      const thread = threads[i]
      if (isThreadSentOrRepliedByUser(thread, cfg.userAccountEmail)) {
        continue
      }
      let labels = []
      if (typeof thread.getLabels === 'function') {
        const lObjs = thread.getLabels() || []
        labels = lObjs.map(function (l) {
          return typeof l.getName === 'function' ? l.getName() : String(l)
        })
      }
      // Threads escalated to manual review must not be re-queued for retry
      if (labels.indexOf(cfg.manualReviewLabel || 'AI/Manual-Review') !== -1) {
        continue
      }
      const hasCareerTag = labels.some(function (l) {
        const lower = String(l || '').toLowerCase()
        return (
          l === '06_Work_Career' ||
          l === 'Career_Interviews' ||
          lower.indexOf('work/') === 0 ||
          lower.indexOf('career/') === 0
        )
      })

      if (!hasCareerTag) {
        let changed = false
        if (processedLabel && labels.indexOf(processedLabelName) !== -1) {
          try {
            thread.removeLabel(processedLabel)
            changed = true
          } catch {}
        }
        if (retryLabel && labels.indexOf(retryLabelName) === -1) {
          try {
            thread.addLabel(retryLabel)
            changed = true
          } catch {}
        }
        if (changed) {
          const tId =
            typeof thread.getId === 'function' ? thread.getId() : String(i)
          modifiedThreadIds.push(tId)
          console.log(
            '[revertAndQueueMissedCareerEmails] Reverted Processed and queued thread: ' +
              tId
          )
        }
      }
    }
  } catch (err) {
    console.warn(
      '[revertAndQueueMissedCareerEmails] Search or labeling error:',
      err.message
    )
  }
  return modifiedThreadIds
}

/**
 * Convenience runner for re-evaluating recent emails from the past 14 days
 * or emails tagged with AI/Needs-Retry that may have been missed.
 */
function gmailLabelSearchTerm_(name) {
  const clean = String(name).replace(/"/g, '')
  return /^[A-Za-z0-9_/-]+$/.test(clean) ? clean : '"' + clean + '"'
}

function runMissedEmailsSweep(config, services) {
  const gmail =
    (services && services.GmailApp) ||
    (typeof GmailApp !== 'undefined' ? GmailApp : null)
  const cfg = resolveEffectiveConfig_(config)
  if (typeof revertAndQueueMissedCareerEmails === 'function') {
    revertAndQueueMissedCareerEmails(gmail, cfg)
  }

  // 1. Direct Priority Recovery: First sweep and reclassify career & employment contract emails
  const careerQuery =
    'newer_than:14d -category:promotions -category:social -category:forums (subject:"Employment Agreement" OR subject:"Employment Contract" OR subject:"Offer Letter" OR subject:"Job Offer")'
  console.log('[runMissedEmailsSweep] Priority career sweep: ' + careerQuery)
  reclassifyThreadsByQuery(
    careerQuery,
    { maxThreads: 20, dryRun: false },
    cfg,
    services
  )

  // 2. Secondary General Recovery: Sweep other unclassified threads
  const query =
    'label:' +
    gmailLabelSearchTerm_(cfg.retryLabel || 'AI/Needs-Retry') +
    ' OR (newer_than:14d -label:' +
    gmailLabelSearchTerm_(cfg.processedLabel || 'Processed') +
    ' -label:AI/Manual-Review)'
  console.log('[runMissedEmailsSweep] Sweeping query: ' + query)
  return reclassifyThreadsByQuery(
    query,
    { maxThreads: 30, dryRun: false },
    cfg,
    services
  )
}

/**
 * Convenience runner to audit historical threads matching a query in dry-run mode.
 */
function runRealignmentAudit(query, options, config, services) {
  const gmail =
    (services && services.GmailApp) ||
    (typeof GmailApp !== 'undefined' ? GmailApp : null)
  let searchQuery = query

  if (!searchQuery && gmail && typeof gmail.getUserLabels === 'function') {
    try {
      const allLabels = gmail.getUserLabels() || []
      const matchedLabels = allLabels
        .filter(function (l) {
          const name = typeof l.getName === 'function' ? l.getName() : String(l)
          return /sister/i.test(name)
        })
        .map(function (l) {
          const name = typeof l.getName === 'function' ? l.getName() : String(l)
          return 'label:"' + name + '"'
        })

      console.log(
        '[runRealignmentAudit] Discovered sister labels in Gmail: ' +
          JSON.stringify(matchedLabels)
      )

      const queryParts = matchedLabels.slice()
      queryParts.push('"name change"')
      searchQuery = queryParts.join(' OR ')
    } catch (e) {
      console.warn(
        '[runRealignmentAudit] Error discovering user labels: ' + e.message
      )
    }
  }

  if (!searchQuery) {
    searchQuery = 'label:"Family/Sisters" OR "name change"'
  }

  return reclassifyThreadsByQuery(
    searchQuery,
    Object.assign({ maxThreads: 25, dryRun: true }, options || {}),
    config,
    services
  )
}

/**
 * Sweeps and reclassifies current unread items in the inbox against the
 * Category-Driven Retention Invariant, archiving all non-Primary streams.
 *
 * @param {Object} [options] - Reclassification options (maxThreads, dryRun, timeBudgetMs)
 * @param {Object} [customConfig] - Optional override config
 * @param {Object} [customServices] - Optional injected services
 * @returns {Object} Realignment summary report
 */
function sweepAllUnreadInboxEmails(options, customConfig, customServices) {
  const opts = Object.assign({ maxThreads: 50, dryRun: false }, options || {})
  return reclassifyThreadsByQuery(
    'in:inbox is:unread -is:starred -from:me',
    opts,
    customConfig,
    customServices
  )
}

/**
 * Checks if a thread contains any messages sent or replied by the account owner.
 */
function isThreadSentOrRepliedByUser(thread, userEmail) {
  try {
    const primaryEmail = (userEmail || '').toLowerCase()
    if (!primaryEmail || !thread || typeof thread.getMessages !== 'function') {
      return false
    }
    const messages = thread.getMessages() || []
    for (let m = 0; m < messages.length; m++) {
      const msg = messages[m]
      if (!msg || typeof msg.getFrom !== 'function') continue
      const fromAddr = extractSenderAddress_(msg.getFrom())
      if (fromAddr === primaryEmail.trim()) {
        return true
      }
    }
  } catch (e) {
    console.warn(
      '[isThreadSentOrRepliedByUser] Error checking message senders:',
      e.message
    )
  }
  return false
}

/**
 * Verifies that every message in a thread satisfies the retention age and star
 * exclusions (the search query only guarantees that at least one message does).
 */
function isWholeThreadRetentionEligible_(thread, services) {
  try {
    if (typeof thread.getLastMessageDate === 'function') {
      const lastDate = thread.getLastMessageDate()
      const lastMs = lastDate instanceof Date ? lastDate.getTime() : Number.NaN
      const cutoffMs = Date.now() - 2 * 365 * 24 * 60 * 60 * 1000
      if (!Number.isNaN(lastMs) && lastMs > cutoffMs) return false
    }
    if (
      typeof thread.hasStarredMessages === 'function' &&
      thread.hasStarredMessages()
    ) {
      return false
    }
    if (typeof thread.getMessages === 'function') {
      const msgs = thread.getMessages() || []
      for (let m = 0; m < msgs.length; m++) {
        if (
          msgs[m] &&
          typeof msgs[m].isStarred === 'function' &&
          msgs[m].isStarred()
        ) {
          return false
        }
      }
    }
    // Retention only covers Promotions/Social/Forums: a conversation that also
    // holds a Primary/Updates/Personal message is exempt as a whole.
    const gmailAdv =
      services?.Gmail || (typeof Gmail !== 'undefined' ? Gmail : null)
    const threadId = typeof thread.getId === 'function' ? thread.getId() : ''
    if (threadId && typeof gmailAdv?.Users?.Threads?.get === 'function') {
      const meta = gmailAdv.Users.Threads.get('me', threadId)
      const msgMeta = Array.isArray(meta?.messages) ? meta.messages : []
      for (let k = 0; k < msgMeta.length; k++) {
        const ids = Array.isArray(msgMeta[k]?.labelIds)
          ? msgMeta[k].labelIds
          : []
        if (
          ids.some(function (id) {
            return /^CATEGORY_(PERSONAL|UPDATES)$/i.test(String(id || ''))
          })
        ) {
          return false
        }
      }
    }
  } catch {
    // Unable to verify eligibility: fail closed and keep the thread
    return false
  }
  return true
}

/**
 * Automatically purges emails older than their category retention policy (2 years for Promotions/Social/Forums).
 * Core household domains (01_Household - 07_Community_NonProfit), Primary, Updates, Starred, and User Replied/Sent threads are 100% EXEMPT.
 */
function purgeExpiredEmailsByRetentionPolicy(customConfig, customServices) {
  console.log(
    '[purgeExpiredEmailsByRetentionPolicy] Starting weekly category retention cleanup...'
  )
  const services = customServices || {}
  const config = resolveEffectiveConfig_(customConfig)

  const gmail =
    services.GmailApp || (typeof GmailApp !== 'undefined' ? GmailApp : null)
  if (!gmail) {
    console.error(
      '[purgeExpiredEmailsByRetentionPolicy] GmailApp service is missing.'
    )
    return { trashedCount: 0, exemptedCount: 0 }
  }

  // Explicitly exclude threads sent by user or containing user replies
  const retentionQuery =
    '(category:promotions OR category:social OR category:forums) older_than:2y -is:starred -from:me'

  const coreDomainLabels = config.canonicalDomains || [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]
  const pageSize = 50
  const maxPages = 5
  let trashedCount = 0
  let exemptedCount = 0
  let totalFound = 0
  // Exempt threads stay searchable, so persist how many lead the result list;
  // otherwise every run rescans the same exempt prefix and never reaches the rest.
  const cursorState = bindScriptOffsetCursor_(
    services,
    'RETENTION_PURGE_OFFSET'
  )
  let offset = cursorState.offset
  const saveCursor = cursorState.saveCursor

  for (let page = 0; page < maxPages; page++) {
    let rawPage = gmail.search(retentionQuery, offset, pageSize) || []
    if (page === 0 && rawPage.length === 0 && offset > 0) {
      // Stored cursor is past the end of the results: restart from the top.
      offset = 0
      rawPage = gmail.search(retentionQuery, offset, pageSize) || []
    }
    const threads = sortThreadsByLastMessageDate_(rawPage)
    if (page === 0) {
      console.log(
        '[purgeExpiredEmailsByRetentionPolicy] Found ' +
          threads.length +
          ' expired thread(s) matching 2-year retention query.'
      )
      if (threads.length === 0) {
        return { trashedCount: 0, exemptedCount: 0 }
      }
    } else if (threads.length === 0) {
      break
    }

    totalFound += threads.length
    let pageRemainingCount = 0

    for (let i = 0; i < threads.length; i++) {
      try {
        const thread = threads[i]
        if (!thread) continue
        const labels =
          typeof thread.getLabels === 'function' ? thread.getLabels() || [] : []
        let isExempt = false

        // Safety Shield 1: Check if thread contains any Core Household Domain label
        // OR any classifier sub-label.
        for (let l = 0; l < labels.length; l++) {
          const labelName =
            typeof labels[l].getName === 'function'
              ? labels[l].getName()
              : String(labels[l])
          for (let cd = 0; cd < coreDomainLabels.length; cd++) {
            if (labelName.indexOf(coreDomainLabels[cd]) !== -1) {
              isExempt = true
              break
            }
          }
          if (isExempt) break
          // Exempt only canonical taxonomy sub-labels (e.g. Finance/Banking);
          // operational (AI/*, Retention/*) and arbitrary user nested labels do not exempt.
          if (
            labelName.indexOf('/') !== -1 &&
            resolveCanonicalDomainFromLabels([labelName], coreDomainLabels)
          ) {
            isExempt = true
            break
          }
        }

        // Safety Shield 2: Check if user sent a message or replied in this thread
        if (!isExempt) {
          if (isThreadSentOrRepliedByUser(thread, config.userAccountEmail)) {
            isExempt = true
          }
        }

        // Safety Shield 3: Gmail returns a thread when ANY message matches the query,
        // so verify the whole conversation is old and unstarred before trashing it.
        if (!isExempt && !isWholeThreadRetentionEligible_(thread, services)) {
          isExempt = true
        }

        if (!isExempt) {
          if (typeof thread.moveToTrash === 'function') {
            thread.moveToTrash()
          }
          trashedCount++
        } else {
          exemptedCount++
          pageRemainingCount++
          const subj =
            typeof thread.getFirstMessageSubject === 'function'
              ? thread.getFirstMessageSubject()
              : thread.getId()
          console.log(
            '[purgeExpiredEmailsByRetentionPolicy] Exempted thread from trash (contains core domain label or user reply): ' +
              subj
          )
        }
      } catch (err) {
        pageRemainingCount++
        console.warn(
          '[purgeExpiredEmailsByRetentionPolicy] Error processing thread: ' +
            err.message
        )
      }
    }

    offset += pageRemainingCount
    if (rawPage.length < pageSize) {
      offset = 0
      break
    }
  }
  saveCursor(offset)

  console.log(
    '[purgeExpiredEmailsByRetentionPolicy] Retention cleanup complete. Scanned ' +
      totalFound +
      ' thread(s); moved ' +
      trashedCount +
      ' expired thread(s) to Trash.'
  )
  return { trashedCount: trashedCount, exemptedCount: exemptedCount }
}

const DESTRUCTIVE_CONFIDENCE_MIN = 0.85

/**
 * Returns a copy of the classification whose subLabel is the effective Gmail
 * label actually applied, so Drive paths agree with label-based audits.
 */
function withEffectiveSubLabel_(classification, effectiveLabel) {
  if (
    !classification ||
    !effectiveLabel ||
    isRootDomainLabel(effectiveLabel) ||
    classification.canonicalDomain === effectiveLabel ||
    classification.canonical_label === effectiveLabel ||
    classification.subLabel === effectiveLabel
  ) {
    return classification
  }
  return Object.assign({}, classification, { subLabel: effectiveLabel })
}
const SECONDARY_SWEEP_OFFSET_KEY_ = 'SECONDARY_SWEEP_OFFSET'

function isDestructiveActionAllowed_(classification) {
  if (!classification || typeof classification !== 'object') {
    return false
  }
  if (
    classification.action !== 'trash' &&
    classification.action !== 'archive'
  ) {
    return false
  }
  const confidence = classification.confidence
  if (!Number.isFinite(confidence)) {
    return false
  }
  return confidence >= DESTRUCTIVE_CONFIDENCE_MIN
}

const GMAIL_AI_CLASSIFIER_VERSION = 'v1.8.0-drive-taxonomy-attachments'

/**
 * Main entry point for Gemini AI-Powered Semantic Email Classification and Auto-Filter Engine.
 * Supports injected config and services for testing and headless execution.
 *
 * @param {Object} [customConfig] - Optional override config
 * @param {Object} [customServices] - Optional injected services
 */
function processEmailsWithAiClassifier(customConfig, customServices) {
  const services = customServices || {}
  const lockService =
    services.LockService ||
    (typeof LockService !== 'undefined' ? LockService : null)
  let lock = null
  if (lockService && typeof lockService.getScriptLock === 'function') {
    lock = lockService.getScriptLock()
    let hasLock = false
    try {
      hasLock = lock.tryLock(10000)
    } catch (e) {
      console.warn(
        '[processEmailsWithAiClassifier] Error attempting script lock:',
        e.message
      )
    }
    if (!hasLock) {
      console.warn(
        '[processEmailsWithAiClassifier] Could not obtain script lock after 10s. Another execution is in progress. Exiting.'
      )
      return
    }
    scriptLockDepth_++
  }

  try {
    console.log(
      '[processEmailsWithAiClassifier] Engine Version: ' +
        GMAIL_AI_CLASSIFIER_VERSION
    )
    console.log(
      '[processEmailsWithAiClassifier] Starting AI semantic email processing...'
    )
    const config = resolveEffectiveConfig_(customConfig)

    if (!config.geminiApiKey) {
      console.error(
        '[processEmailsWithAiClassifier] GEMINI_API_KEY ScriptProperty is missing.'
      )
      return
    }

    const gmail =
      services.GmailApp || (typeof GmailApp !== 'undefined' ? GmailApp : null)
    if (!gmail) {
      console.error(
        '[processEmailsWithAiClassifier] GmailApp service is missing.'
      )
      return
    }

    // revertAndQueueMissedCareerEmails is a recovery sweep, not part of the
    // 5-minute path: run every trigger, it stripped Processed from correctly
    // filed job-board promos titled "Job Offer" and re-queued them each cycle
    // for 14 days. It now runs only from runMissedEmailsSweep.

    const rawPrimaryThreads = gmail.search(config.unprocessedQuery, 0, 10) || []
    let threads = sortThreadsByLastMessageDate_(rawPrimaryThreads)
    console.log(
      '[processEmailsWithAiClassifier] Found ' +
        threads.length +
        ' unprocessed thread(s).'
    )

    const retryLabelName = config.retryLabel || 'AI/Needs-Retry'
    const manualReviewLabelName = config.manualReviewLabel || 'AI/Manual-Review'

    let isSecondarySweep = false
    let sweepOffset = 0
    let sweepPropsRef = null
    let sweepRetainedCount = 0
    if (threads.length === 0) {
      // Secondary sweep: Look for unread unstarred inbox threads to realign non-Primary items
      const sweepQuery =
        'in:inbox is:unread -is:starred -from:me -label:' +
        manualReviewLabelName
      const sweepProps =
        (services.PropertiesService &&
        typeof services.PropertiesService.getScriptProperties === 'function'
          ? services.PropertiesService.getScriptProperties()
          : null) ||
        services.properties ||
        (typeof PropertiesService !== 'undefined' &&
        typeof PropertiesService.getScriptProperties === 'function'
          ? PropertiesService.getScriptProperties()
          : null)
      sweepPropsRef = sweepProps
      if (sweepProps && typeof sweepProps.getProperty === 'function') {
        const storedOffset = Number.parseInt(
          sweepProps.getProperty(SECONDARY_SWEEP_OFFSET_KEY_),
          10
        )
        sweepOffset =
          Number.isFinite(storedOffset) && storedOffset > 0 ? storedOffset : 0
      }
      let rawSweepThreads = gmail.search(sweepQuery, sweepOffset, 15) || []
      if (rawSweepThreads.length === 0 && sweepOffset > 0) {
        // Cursor ran past the end of the matches; wrap around to the start
        sweepOffset = 0
        rawSweepThreads = gmail.search(sweepQuery, 0, 15) || []
      }
      threads = sortThreadsByLastMessageDate_(rawSweepThreads)
      isSecondarySweep = true
      console.log(
        '[processEmailsWithAiClassifier] Secondary sweep found ' +
          threads.length +
          ' unread inbox thread(s) for realignment.'
      )
      if (threads.length === 0) {
        return
      }
    }

    const processedLabel = ensureGmailLabel(
      config.processedLabel,
      gmail,
      services.Gmail
    )
    const retryLabel = ensureGmailLabel(retryLabelName, gmail, services.Gmail)
    const manualReviewLabel = ensureGmailLabel(
      manualReviewLabelName,
      gmail,
      services.Gmail
    )

    const props =
      (services.PropertiesService &&
      typeof services.PropertiesService.getScriptProperties === 'function'
        ? services.PropertiesService.getScriptProperties()
        : null) ||
      services.properties ||
      (typeof PropertiesService !== 'undefined' &&
      typeof PropertiesService.getScriptProperties === 'function'
        ? PropertiesService.getScriptProperties()
        : null)

    const cache =
      (services.CacheService &&
      typeof services.CacheService.getScriptCache === 'function'
        ? services.CacheService.getScriptCache()
        : null) ||
      services.cache ||
      (typeof CacheService !== 'undefined' &&
      typeof CacheService.getScriptCache === 'function'
        ? CacheService.getScriptCache()
        : null)

    const startTime = Date.now()
    let consecutiveRemoteFailures = 0
    let remoteQuotaExhausted = false
    let githubTokenMissingRecorded = false

    if (isCircuitBreakerOpen(props)) {
      const untilMs = Number.parseInt(
        props.getProperty('GEMINI_BACKOFF_UNTIL'),
        10
      )
      console.warn(
        '[processEmailsWithAiClassifier] Circuit breaker is OPEN until ' +
          (Number.isNaN(untilMs)
            ? 'unknown'
            : new Date(untilMs).toISOString()) +
          '; skipping remote AI calls for this execution.'
      )
      remoteQuotaExhausted = true
    }

    for (let i = 0; i < threads.length; i++) {
      if (Date.now() - startTime > 270000) {
        console.warn(
          '[processEmailsWithAiClassifier] Safety time budget reached (270s); stopping batch gracefully.'
        )
        break
      }
      const thread = threads[i]
      const messages =
        typeof thread.getMessages === 'function' ? thread.getMessages() : []
      if (!messages || messages.length === 0) continue
      const firstMessage = messages[0]
      const sender =
        typeof firstMessage.getFrom === 'function'
          ? firstMessage.getFrom()
          : firstMessage.from || ''
      const subject =
        typeof firstMessage.getSubject === 'function'
          ? firstMessage.getSubject()
          : firstMessage.subject || ''
      let snippet =
        typeof firstMessage.getPlainBody === 'function'
          ? firstMessage.getPlainBody().substring(0, 500)
          : firstMessage.snippet || ''
      snippet = enrichSnippetWithAttachments_(snippet, firstMessage)

      console.log(
        '[processEmailsWithAiClassifier] Processing (' +
          (i + 1) +
          '/' +
          threads.length +
          '): ' +
          subject +
          ' from ' +
          sender
      )

      let threadLabels = []
      if (typeof thread.getLabels === 'function') {
        try {
          const lList = thread.getLabels() || []
          threadLabels = lList.map(function (l) {
            return typeof l.getName === 'function' ? l.getName() : String(l)
          })
        } catch {}
      }
      const isAlreadyProcessed =
        config.processedLabel &&
        threadLabels.indexOf(config.processedLabel) !== -1
      const isManualReview = threadLabels.indexOf(manualReviewLabelName) !== -1
      let leftSweepResults = false
      const markLeftSweep = function () {
        if (!leftSweepResults) {
          leftSweepResults = true
          sweepRetainedCount--
        }
      }
      sweepRetainedCount++

      let classification = deterministicRuleClassify_(
        sender,
        subject,
        snippet,
        thread,
        config
      )
      let usedRemoteApi = false
      // classifyWithGemini may have opened the breaker on a previous thread; skipped
      // calls must not count as failed attempts for this thread.
      if (
        !classification &&
        !remoteQuotaExhausted &&
        isCircuitBreakerOpen(props)
      ) {
        remoteQuotaExhausted = true
      }
      if (
        !classification &&
        !remoteQuotaExhausted &&
        !isManualReview &&
        (!isSecondarySweep || !isAlreadyProcessed)
      ) {
        const classifyFn =
          services.classifyFn ||
          function (s, sub, sn, cfg) {
            return classifyWithGemini(s, sub, sn, cfg, services)
          }
        classification = classifyFn(sender, subject, snippet, config)
        usedRemoteApi = true
        if (!classification) {
          consecutiveRemoteFailures++
          // classifyWithGemini already records its own failure; only record for
          // injected classifiers so each failed classification counts once.
          if (services.classifyFn) recordCircuitBreakerFailure(props)
          if (consecutiveRemoteFailures >= 2) {
            console.warn(
              '[processEmailsWithAiClassifier] Multiple consecutive remote API failures detected; disabling remote API for remainder of batch to preserve execution budget.'
            )
            remoteQuotaExhausted = true
          }
        } else {
          consecutiveRemoteFailures = 0
          recordCircuitBreakerSuccess(props)
        }
      }
      if (classification) {
        let primaryTag = classification.subLabel
        if (!primaryTag || isRootDomainLabel(primaryTag)) {
          const domainKey =
            classification.canonicalDomain || classification.canonical_label
          primaryTag =
            (domainKey && DEFAULT_DOMAIN_SUBLABEL_MAP[domainKey]) ||
            domainKey ||
            null
        }
        if (primaryTag) {
          const targetLabel = ensureGmailLabel(
            primaryTag,
            gmail,
            services.Gmail
          )
          if (!targetLabel) {
            const labelRetryCount = incrementThreadRetryCount_(thread, cache)
            if (labelRetryCount >= 5 && manualReviewLabel) {
              thread.addLabel(manualReviewLabel)
              if (retryLabel) {
                try {
                  thread.removeLabel(retryLabel)
                } catch {}
              }
            } else if (retryLabel) {
              thread.addLabel(retryLabel)
            }
            console.warn(
              '[processEmailsWithAiClassifier] Taxonomy label "' +
                primaryTag +
                '" is unavailable; queued thread for retry without marking Processed.'
            )
            continue
          }
          cleanConflictingLabels(
            thread,
            classification.canonicalDomain,
            primaryTag,
            config
          )
          thread.addLabel(targetLabel)
          classification = withEffectiveSubLabel_(classification, primaryTag)

          const savedAttachments = persistCanonicalAttachmentsToDrive(
            thread,
            classification,
            config,
            services
          )
          if (savedAttachments && savedAttachments.hadErrors) {
            const attRetryCount = incrementThreadRetryCount_(thread, cache)
            if (attRetryCount >= 5 && manualReviewLabel) {
              thread.addLabel(manualReviewLabel)
              if (retryLabel) {
                try {
                  thread.removeLabel(retryLabel)
                } catch {}
              }
            } else if (retryLabel) {
              thread.addLabel(retryLabel)
            }
            console.warn(
              '[processEmailsWithAiClassifier] Attachment persistence failed; queued thread for retry without marking Processed.'
            )
            continue
          }

          const excludedFromNotes = isSubLabelExcludedFromNotes_(
            classification.subLabel,
            config
          )
          if (config.githubToken && !excludedFromNotes) {
            try {
              const utils =
                services.Utilities ||
                (typeof Utilities !== 'undefined' ? Utilities : null)
              const msgDate =
                typeof firstMessage.getDate === 'function'
                  ? firstMessage.getDate()
                  : new Date()
              const dateStr =
                utils && typeof utils.formatDate === 'function'
                  ? utils.formatDate(msgDate, 'GMT', 'yyyy-MM-dd')
                  : ''
              const notePath = getNotePathForDomain(
                classification.canonicalDomain,
                classification.subLabel,
                dateStr || msgDate
              )
              if (notePath && utils) {
                const threadRef =
                  typeof thread.getId === 'function' ? thread.getId() : ''
                const msgRef =
                  typeof firstMessage.getId === 'function'
                    ? firstMessage.getId()
                    : ''
                const entryMd = formatProgressiveDisclosureEntry(
                  dateStr,
                  classification.title || subject,
                  sender,
                  subject,
                  classification.summary,
                  config.userAccountEmail,
                  savedAttachments.concat(savedAttachments.existingFiles || []),
                  threadRef
                    ? 'gmail thread=' +
                        threadRef +
                        (msgRef ? ' msg=' + msgRef : '')
                    : ''
                )
                assertNoAsciiReplacement_(
                  (subject || '') + (classification.summary || ''),
                  entryMd
                )
                assertClean_(entryMd, 'new entry for ' + notePath)
                appendMarkdownEntryToGitHubRepo(
                  notePath,
                  entryMd,
                  'feat(ingestion): ' + subject,
                  services
                )
              }
            } catch (ghErr) {
              console.warn(
                '[processEmailsWithAiClassifier] Non-blocking GitHub sync error for ' +
                  subject +
                  ': ' +
                  ghErr.message
              )
            }
          } else if (!config.githubToken && !githubTokenMissingRecorded) {
            // Surface a silent ingestion outage once per run.
            githubTokenMissingRecorded = true
            recordGitHubSyncStatus_(services, 'NO_TOKEN', '')
          }
        } else {
          cleanConflictingLabels(
            thread,
            classification.canonicalDomain,
            classification.subLabel,
            config
          )
        }

        const userSent = isThreadSentOrRepliedByUser(
          thread,
          config.userAccountEmail
        )
        const wantsMarkRead =
          !userSent &&
          (classification.action === 'mark_read' || classification.markRead)
        if (userSent) {
          classification.category = 'Primary'
          classification.action = 'keep'
        }
        if (
          classification.category &&
          classification.category !== 'Primary' &&
          classification.action !== 'trash'
        ) {
          classification.action = 'archive'
        }

        const requestedDestructive =
          classification.action === 'trash' ||
          classification.action === 'archive'
        const destructiveOk = isDestructiveActionAllowed_(classification)
        if (requestedDestructive && !destructiveOk) {
          console.warn(
            '[processEmailsWithAiClassifier] Shield: Skipped destructive action "' +
              classification.action +
              '" (low/invalid confidence ' +
              classification.confidence +
              '); preserved thread in INBOX.'
          )
        } else if (requestedDestructive) {
          if (classification.action === 'trash') {
            thread.moveToTrash()
            markLeftSweep()
            console.log(
              '[processEmailsWithAiClassifier] Action: Moved spam/unwanted thread to TRASH.'
            )
          } else {
            thread.moveToArchive()
            markLeftSweep()
            console.log(
              '[processEmailsWithAiClassifier] Action: Archived thread out of INBOX.'
            )
          }
        }

        if (
          classification.category === 'Primary' &&
          classification.action === 'keep' &&
          !userSent &&
          threadLabels.indexOf(retryLabelName) !== -1 &&
          typeof thread.isInInbox === 'function' &&
          !thread.isInInbox() &&
          typeof thread.moveToInbox === 'function'
        ) {
          // Recovered actionable threads must return to the inbox
          thread.moveToInbox()
          console.log(
            '[processEmailsWithAiClassifier] Action: Restored recovered Primary thread to INBOX.'
          )
        }

        if (wantsMarkRead) {
          thread.markRead()
          markLeftSweep()
          console.log(
            '[processEmailsWithAiClassifier] Action: Marked thread as READ.'
          )
        }

        if (classification.category && classification.action !== 'trash') {
          setGmailCategoryTab(thread, classification.category, services.Gmail)
        }

        // Remove retryLabel if present
        if (retryLabel && threadLabels.indexOf(retryLabelName) !== -1) {
          try {
            thread.removeLabel(retryLabel)
            console.log(
              '[processEmailsWithAiClassifier] Removed retry label from successfully classified thread.'
            )
          } catch (rErr) {
            console.warn(
              '[processEmailsWithAiClassifier] Failed to remove retry label:',
              rErr.message
            )
          }
        }
        clearThreadRetryCount_(thread, cache)

        if (processedLabel) {
          thread.addLabel(processedLabel)
        }
      } else {
        if (usedRemoteApi) {
          const retryCount = incrementThreadRetryCount_(thread, cache)
          if (retryCount >= 5) {
            if (retryLabel && threadLabels.indexOf(retryLabelName) !== -1) {
              try {
                thread.removeLabel(retryLabel)
              } catch {}
            }
            if (manualReviewLabel) {
              thread.addLabel(manualReviewLabel)
            }
            console.warn(
              '[processEmailsWithAiClassifier] Classification failed after ' +
                retryCount +
                ' attempts; escalated to ' +
                manualReviewLabelName +
                ' for manual review.'
            )
          } else {
            if (retryLabel) {
              thread.addLabel(retryLabel)
            }
            console.warn(
              '[processEmailsWithAiClassifier] Classification failed or returned null; tagged with ' +
                retryLabelName +
                ' (attempt ' +
                retryCount +
                '/5) to ensure durable retry.'
            )
          }
        } else {
          console.warn(
            '[processEmailsWithAiClassifier] Remote classification skipped for thread; preserving untouched for next execution.'
          )
        }
      }

      if (usedRemoteApi) {
        const utilsService =
          services.Utilities ||
          (typeof Utilities !== 'undefined' ? Utilities : null)
        if (utilsService && typeof utilsService.sleep === 'function') {
          utilsService.sleep(2000)
        }
      }
    }

    if (
      isSecondarySweep &&
      sweepPropsRef &&
      typeof sweepPropsRef.setProperty === 'function'
    ) {
      // Advance past threads that stayed in the sweep results so retained Primary
      // conversations cannot permanently block realignment of the rest.
      const nextOffset =
        threads.length < 15 ? 0 : sweepOffset + sweepRetainedCount
      try {
        sweepPropsRef.setProperty(
          SECONDARY_SWEEP_OFFSET_KEY_,
          String(nextOffset)
        )
      } catch (e) {
        console.warn(
          '[processEmailsWithAiClassifier] Failed to persist sweep cursor:',
          e.message
        )
      }
    }

    console.log('[processEmailsWithAiClassifier] Batch processing complete.')
  } finally {
    if (lock) {
      scriptLockDepth_ = Math.max(0, scriptLockDepth_ - 1)
      try {
        lock.releaseLock()
      } catch {
        // ignore lock release error
      }
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getAiClassifierConfig:
      typeof getAiClassifierConfig !== 'undefined'
        ? getAiClassifierConfig
        : undefined,
    getClassifierConfig:
      typeof getClassifierConfig !== 'undefined'
        ? getClassifierConfig
        : undefined,
    processEmailsWithAiClassifier,
    purgeExpiredEmailsByRetentionPolicy,
    isThreadSentOrRepliedByUser,
    isDestructiveActionAllowed_,
    validateClassification,
    validateOntologicalClassification,
    classifyEmailWithGemini,
    buildOntologicalPrompt,
    ensureGmailLabel,
    ensureUserLabel: ensureGmailLabel,
    createPermanentGmailFilter,
    createGmailFilterRule,
    processThreadBatch,
    RULE6_PATTERNS,
    assertClean_,
    assertNoAsciiReplacement_,
    extractTopicTitleFromPath,
    insertEntryIntoLogSection,
    formatProgressiveDisclosureEntry,
    getNotePathForDomain,
    appendMarkdownEntryToGitHubRepo,
    executeGitHubCommit,
    getSearchDateRange_,
    auditClassifications,
    formatAuditDigest,
    auditEmailClassifications,
    setupWeeklyRetentionTrigger,
    setupDailyAuditTrigger,
    setupFourHourAuditTrigger,
    setupFiveMinuteTrigger,
    stopAllTriggers,
    isCanonicalClassification,
    resolveTaxonomySubfolderName,
    sanitizeDriveSegment,
    extractSenderOrg_,
    formatCanonicalAttachmentName,
    formatMessageDocDate_,
    computeMessageAttachmentName_,
    formatAiDescriptionBlock_,
    setDriveApiPropertiesSafe_,
    refreshRelocatedFileClassification_,
    withDriveAttachmentLock_,
    repairIndexedFileProperties_,
    evaluateAttachmentEligibility,
    isEligibleAttachment,
    getMessageAttachments_,
    ensureDriveTaxonomyFolder,
    findDriveTaxonomyFolder_,
    isDuplicateAttachment,
    resolveAttachmentName,
    collectCandidateDriveFiles_,
    extractZipArchiveToSubfolder,
    unzipExistingDriveArchive,
    persistCanonicalAttachmentsToDrive,
    auditAndBackfillCanonicalAttachments,
    runDryRunAttachmentAudit,
    runLiveAttachmentBackfill,
    setGmailCategoryTab,
    cleanConflictingLabels,
    reclassifyThreadsByQuery,
    runRealignmentAudit,
    runMissedEmailsSweep,
    revertAndQueueMissedCareerEmails,
    sweepAllUnreadInboxEmails,
    CANONICAL_TAXONOMY_SUBFOLDERS,
    SUBLABEL_TO_FOLDER_MAP,
    DEFAULT_DOMAIN_SUBLABEL_MAP,
    isRootDomainLabel,
    resolveCanonicalDomainFromLabels,
    deterministicRuleClassify_,
    enrichSnippetWithAttachments_,
    getFileHash,
    classifyWithGemini,
    extractJsonSubstring,
    parseRetryDelayMs,
    computeStringHash,
    listAvailableGeminiModels,
    isCircuitBreakerOpen,
    recordCircuitBreakerFailure,
    doesDriveFileMatchThreadAttachment_,
    recordDriveFileCoOwner_,
    isDriveFileSharedWithOtherThreads_,
    isSubLabelOfDomain_,
    recordCircuitBreakerSuccess,
    getThreadRetryCount_,
    incrementThreadRetryCount_,
    clearThreadRetryCount_,
    isTriggerEventObject_,
    resolveEffectiveConfig_,
    sortThreadsByLastMessageDate_,
    extractSenderAddress_,
    containsAnyWord_,
    noteLogShardSuffix_,
    signatureDocumentFiling_,
    recordGitHubSyncStatus_,
    isSubLabelExcludedFromNotes_,
    bindScriptOffsetCursor_,
  }
}
