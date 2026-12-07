/**
 * Configuration schema for Google Drive AI Ingestion Engine
 * Monitors 7 Canonical Folders, applies Dual-Layer Hybrid Tags, and syncs to GitHub.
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

  var rawExcluded = getProp('EXCLUDED_DRIVE_FOLDERS')
  var excludedFolders = rawExcluded
    ? rawExcluded
        .split(',')
        .map(function (f) {
          return f.trim()
        })
        .filter(Boolean)
    : [
        'Device_Backups',
        'Device-Backups',
        'NAS_Backups',
        'System_Archives',
        'Hardware_Licenses',
        'Tasker',
        'Historical_Archives',
        'Weekly_Dashboards',
        'skill-source-md',
      ]
  var protectedExcluded = ['Weekly_Dashboards', 'skill-source-md']
  var seenExcluded = {}
  excludedFolders.forEach(function (name) {
    seenExcluded[String(name).trim().toLowerCase()] = true
  })
  protectedExcluded.forEach(function (name) {
    if (!seenExcluded[name.toLowerCase()]) {
      excludedFolders.push(name)
    }
  })

  return {
    geminiApiKey: getProp('GEMINI_API_KEY') || '',
    geminiModels: geminiModels,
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

    // 7 Canonical Domain Folders & Label Tree
    canonicalDomains: [
      '01_Household',
      '02_Finance_Legal',
      '03_Vehicles',
      '04_Family_Health',
      '05_Tech_Infrastructure',
      '06_Work_Career',
      '07_Community_NonProfit',
    ],
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getDriveIngesterConfig: getDriveIngesterConfig }
}
