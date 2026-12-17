/**
 * Configuration schema for Google Drive AI Ingestion Engine
 * Monitors the active domain profile's canonical folders (domain-profiles.gs;
 * `DOMAIN_PROFILE` Script Property, default `household`),
 * applies Dual-Layer Hybrid Tags, and syncs to GitHub.
 */

function getDriveIngesterConfig() {
  var props =
    typeof PropertiesService !== 'undefined' &&
    PropertiesService &&
    typeof PropertiesService.getScriptProperties === 'function'
      ? PropertiesService.getScriptProperties()
      : null
  var getProp = function (key) {
    return props && typeof props.getProperty === 'function'
      ? props.getProperty(key)
      : null
  }
  var userEmail = null
  try {
    userEmail =
      Session.getEffectiveUser().getEmail() ||
      getProp('USER_ACCOUNT_EMAIL') ||
      null
  } catch (e) {
    userEmail = getProp('USER_ACCOUNT_EMAIL') || null
  }

  var rawModels = getProp('GEMINI_MODELS')
  var geminiModels = rawModels
    ? rawModels
        .split(',')
        .map(function (m) {
          return m.trim()
        })
        .filter(Boolean)
    : ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemma-4-31b-it']

  var customSublabelFolderMap = {}
  var rawSublabelMap = getProp('CUSTOM_SUBLABEL_FOLDER_MAP')
  if (rawSublabelMap) {
    try {
      var parsedMap = JSON.parse(rawSublabelMap)
      if (
        parsedMap &&
        typeof parsedMap === 'object' &&
        !Array.isArray(parsedMap)
      ) {
        customSublabelFolderMap = parsedMap
      }
    } catch {
      console.warn(
        '[getDriveIngesterConfig] Invalid CUSTOM_SUBLABEL_FOLDER_MAP JSON; ignoring.'
      )
    }
  }

  var parseCsvList = function (raw) {
    return raw
      ? String(raw)
          .split(',')
          .map(function (f) {
            return f.trim()
          })
          .filter(Boolean)
      : []
  }
  // Exact Gemini model IDs that honor `responseSchema` (#736). Empty by
  // default; support is never inferred from the model name.
  var schemaEnforcedModels = parseCsvList(getProp('SCHEMA_ENFORCED_MODELS'))
  var parsedExcluded = parseCsvList(getProp('EXCLUDED_DRIVE_FOLDERS'))
  var excludedFolders =
    parsedExcluded.length > 0
      ? parsedExcluded
      : [
          'Device_Backups',
          'Device-Backups',
          'System_Archives',
          'Hardware_Licenses',
          'Historical_Archives',
        ]
  var protectedExcluded = parseCsvList(getProp('PROTECTED_DRIVE_FOLDERS'))
  var seenExcluded = {}
  excludedFolders.forEach(function (name) {
    seenExcluded[String(name).trim().toLowerCase()] = true
  })
  protectedExcluded.forEach(function (name) {
    if (!seenExcluded[name.toLowerCase()]) {
      excludedFolders.push(name)
      seenExcluded[name.toLowerCase()] = true
    }
  })

  var parseBoundedNumber = function (raw, fallback, minVal, maxVal, floorInt) {
    var text = raw === null || raw === undefined ? '' : String(raw).trim()
    if (!text) return fallback
    var parsed = Number(text)
    if (!isFinite(parsed)) return fallback
    var normalized = floorInt ? Math.floor(parsed) : parsed
    var bounded = Math.max(minVal, normalized)
    return maxVal === null ? bounded : Math.min(maxVal, bounded)
  }

  // DRIVE_INGESTER_CLEANUP_DRY_RUN. code.gs also forces this on for the first
  // run after a DOMAIN_PROFILE switch (#734), using the same dry-run path.
  var cleanupDryRun =
    String(getProp('DRIVE_INGESTER_CLEANUP_DRY_RUN') || '')
      .trim()
      .toLowerCase() === 'true'
  var maxCleanupTrashPerRun = parseBoundedNumber(
    getProp('MAX_CLEANUP_TRASH_PER_RUN'),
    10,
    1,
    50,
    true
  )
  var cleanupMinAgeMinutes = parseBoundedNumber(
    getProp('CLEANUP_MIN_AGE_MINUTES'),
    2,
    0,
    null,
    false
  )
  var ingestTabularContent =
    String(getProp('INGEST_TABULAR_CONTENT') || '')
      .trim()
      .toLowerCase() === 'true'

  // GAS shares one global scope across .gs files; Node needs an explicit require.
  var profiles =
    typeof module !== 'undefined' && typeof require === 'function'
      ? require('./domain-profiles.gs')
      : DomainProfileRegistry

  // Active domain profile: the DOMAIN_PROFILE Script Property, else the
  // registry default (household). One root per install (epic #727), so there
  // is no per-root setting. An unknown name fails closed: no canonical
  // domains, and the entry points refuse to file anything.
  var rawProfile = getProp('DOMAIN_PROFILE')
  var domainProfileName =
    String(rawProfile || '').trim() || profiles.DEFAULT_DOMAIN_PROFILE
  var activeProfile = profiles.getDomainProfile(domainProfileName)
  if (!activeProfile) {
    console.error(
      '[invalid-profile] [getDriveIngesterConfig] Unknown DOMAIN_PROFILE "' +
        domainProfileName +
        '"; nothing will be filed.'
    )
  }

  return {
    geminiApiKey: getProp('GEMINI_API_KEY') || '',
    geminiModels: geminiModels,
    schemaEnforcedModels: schemaEnforcedModels,
    githubToken: getProp('GITHUB_PAT') || '',
    githubRepoOwner: getProp('GITHUB_REPO_OWNER') || '',
    githubRepoName: getProp('GITHUB_REPO_NAME') || '',
    userAccountEmail: userEmail,
    inboxFolderName: getProp('DRIVE_INBOX_FOLDER_NAME') || '00_Inbox',
    noteLogSharding: getProp('NOTE_LOG_SHARDING') || 'quarterly',
    driveRootFolderName: getProp('DRIVE_ROOT_FOLDER_NAME') || '',
    driveRootFolderId: getProp('DRIVE_ROOT_FOLDER_ID') || '',
    customSublabelFolderMap: customSublabelFolderMap,
    excludedFolders: excludedFolders,
    protectedExcludedFolders: protectedExcluded,
    cleanupDryRun: cleanupDryRun,
    maxCleanupTrashPerRun: maxCleanupTrashPerRun,
    cleanupMinAgeMinutes: cleanupMinAgeMinutes,
    ingestTabularContent: ingestTabularContent,

    domainProfile: domainProfileName,
    domainProfileInvalid: !activeProfile,
    // Canonical domain folders come from the active domain profile
    // (domain-profiles.gs); household users need no configuration for this.
    canonicalDomains: activeProfile
      ? profiles.getDomainProfileFolders(activeProfile)
      : [],
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getDriveIngesterConfig: getDriveIngesterConfig }
}
