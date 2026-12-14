/**
 * Domain-profile registry for drive-ai-ingester (ADR 0001, issue #731).
 *
 * Pure data plus pure derivation functions: no Apps Script services, no Script
 * Properties, no logging and no dependencies, so this file runs unchanged in
 * Google Apps Script (shared global scope) and in Node (`require`). Callers
 * choose the profile; reading `DOMAIN_PROFILE` or per-root settings is their
 * job, never this file's.
 *
 * Every field describes the taxonomy only (no ingester-only fields), so other
 * scripts such as gmail-ai-classifier can load this file unchanged later.
 */

var DEFAULT_DOMAIN_PROFILE = 'household'

function deepFreezeDomainProfile_(obj) {
  if (obj === null || typeof obj !== 'object') return obj
  Object.freeze(obj)
  Object.keys(obj).forEach(function (key) {
    deepFreezeDomainProfile_(obj[key])
  })
  return obj
}

var DOMAIN_PROFILES = deepFreezeDomainProfile_({
  household: {
    name: 'household',
    domains: [
      {
        folder: '01_Household',
        description:
          'Home, property, maintenance, utilities, shop projects and travel.',
        compatibleSubLabelPrefixes: ['household/', 'home/'],
        defaultSubLabel: 'Household/General',
        defaultSubfolder: 'Primary_House',
      },
      {
        folder: '02_Finance_Legal',
        description:
          'Banking, bills, taxes, insurance, purchases, legal and estate planning.',
        compatibleSubLabelPrefixes: ['finance/', 'legal/', 'tax/'],
        defaultSubLabel: 'Finance/Banking',
        defaultSubfolder: 'Banking',
      },
      {
        folder: '03_Vehicles',
        description:
          'Vehicle maintenance, insurance, fleet records and car shopping.',
        compatibleSubLabelPrefixes: ['vehicles/', 'vehicle/', 'auto/'],
        defaultSubLabel: 'Vehicles/Maintenance',
        defaultSubfolder: 'Maintenance',
      },
      {
        folder: '04_Family_Health',
        description:
          'Family records, medical records, school and kids activities.',
        compatibleSubLabelPrefixes: [
          'family/',
          'health/',
          'medical/',
          'kids/',
          'school/',
        ],
        defaultSubLabel: 'Family/Medical',
        defaultSubfolder: 'Medical_Records',
      },
      {
        folder: '05_Tech_Infrastructure',
        description: 'System alerts, cloud services, backups and hardware.',
        compatibleSubLabelPrefixes: ['tech/', 'infra/', 'system/'],
        defaultSubLabel: 'Tech/Systems',
        defaultSubfolder: 'System_Archives',
      },
      {
        folder: '06_Work_Career',
        description: 'Job search, interviews, employer records and expenses.',
        compatibleSubLabelPrefixes: ['work/', 'career/'],
        defaultSubLabel: 'Work/Career',
        defaultSubfolder: 'Career_Search',
      },
      {
        folder: '07_Community_NonProfit',
        description:
          'Non-profit boards, volunteering and small business projects.',
        compatibleSubLabelPrefixes: [
          'community/',
          'nonprofit/',
          'charity/',
          'projects/business',
        ],
        defaultSubLabel: 'Community/General',
        defaultSubfolder: 'Community_BOD',
      },
    ],
    subLabelFolderMap: {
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
    },
    promptGuidance: {
      rules: [
        {
          id: '15',
          title: 'SMALL BUSINESS, ARTISANAL CRAFT & HOBBY SALES',
          text: "Classify small business and artisanal craft vendor inventories, wholesale price lists, invoices, and sales receipts under '07_Community_NonProfit' (sub-label 'Projects/Business') or '02_Finance_Legal' (sub-label 'Finance/Purchases' if pure purchase receipt/invoice).",
        },
        {
          id: '16',
          title: 'TAX FORMS, CHARITABLE DONATIONS & COURT ORDERS',
          text: "Classify tax forms (1095-C, 1098, W2, tax returns), charitable donation receipts, court orders, and legal work orders under '02_Finance_Legal' (sub-labels 'Finance/Taxes', 'Finance/Charitable-Donations', or 'Finance/Legal').",
        },
        {
          id: '18',
          title: 'CAR RENTALS & TRAVEL RESERVATION CONFIRMATIONS',
          text: "Classify car rental agreements, Hertz/Avis/Enterprise check-ins, airline tickets, hotel reservations, and travel itineraries under '01_Household' (sub-label 'Household/Travel') or '03_Vehicles' (sub-label 'Vehicles/General').",
        },
      ],
      example: {
        canonicalDomain: '01_Household',
        subLabel: 'Household/Travel',
      },
    },
    notePathPrefix: '',
  },
})

/**
 * Looks up a profile by name.
 * @param {string} name - Profile name, e.g. 'household'
 * @returns {object|null} The frozen profile, or null when the name is unknown
 */
function getDomainProfile(name) {
  if (typeof name !== 'string') return null
  return Object.prototype.hasOwnProperty.call(DOMAIN_PROFILES, name)
    ? DOMAIN_PROFILES[name]
    : null
}

function resolveDomainProfileArg_(profileOrName) {
  if (typeof profileOrName === 'string') return getDomainProfile(profileOrName)
  return profileOrName && typeof profileOrName === 'object'
    ? profileOrName
    : null
}

function domainProfileEntries_(profileOrName) {
  var profile = resolveDomainProfileArg_(profileOrName)
  return profile && Array.isArray(profile.domains) ? profile.domains : []
}

function domainProfileTable_(profileOrName, pick) {
  var table = {}
  domainProfileEntries_(profileOrName).forEach(function (domain) {
    table[domain.folder] = pick(domain)
  })
  return table
}

/**
 * @param {object|string} profile - Profile object or name
 * @returns {string[]} Fresh, ordered list of domain folder names
 */
function getDomainProfileFolders(profile) {
  return domainProfileEntries_(profile).map(function (domain) {
    return domain.folder
  })
}

/**
 * Domain enum for an opt-in Gemini `responseSchema` (ADR decision 5).
 * @param {object|string} profile - Profile object or name
 * @returns {string[]} Fresh, ordered list of domain folder names
 */
function getDomainProfileDomainEnum(profile) {
  return getDomainProfileFolders(profile)
}

/**
 * @param {object|string} profile - Profile object or name
 * @returns {Object<string, string[]>} Fresh folder -> compatible sub-label prefixes
 */
function getDomainProfileCompatiblePrefixes(profile) {
  return domainProfileTable_(profile, function (domain) {
    return (domain.compatibleSubLabelPrefixes || []).slice()
  })
}

/**
 * @param {object|string} profile - Profile object or name
 * @returns {Object<string, string>} Fresh folder -> default sub-label
 */
function getDomainProfileDefaultSubLabels(profile) {
  return domainProfileTable_(profile, function (domain) {
    return domain.defaultSubLabel
  })
}

/**
 * @param {object|string} profile - Profile object or name
 * @returns {Object<string, string>} Fresh folder -> default sub-folder
 */
function getDomainProfileDefaultSubfolders(profile) {
  return domainProfileTable_(profile, function (domain) {
    return domain.defaultSubfolder
  })
}

/**
 * Final sub-folder fallback: the first domain's `defaultSubfolder`.
 * @param {object|string} profile - Profile object or name
 * @returns {string} Sub-folder name, or '' when the profile has no domains
 */
function getDomainProfileFallbackSubfolder(profile) {
  var domains = domainProfileEntries_(profile)
  return domains.length > 0 ? domains[0].defaultSubfolder : ''
}

/**
 * @param {object|string} profile - Profile object or name
 * @returns {Object<string, string>} Fresh lowercase sub-label -> sub-folder map
 */
function getDomainProfileSubLabelFolderMap(profile) {
  var resolved = resolveDomainProfileArg_(profile)
  var map = (resolved && resolved.subLabelFolderMap) || {}
  var copy = {}
  Object.keys(map).forEach(function (key) {
    copy[key] = map[key]
  })
  return copy
}

/**
 * Note-path base for a domain (ADR decision 4).
 * @param {object|string} profile - Profile object or name
 * @param {string} folder - Domain folder name
 * @returns {string|null} `<notePathPrefix><folder>/index.md`, or null when the
 *   folder is not in the profile
 */
function getDomainProfileNotePathBase(profile, folder) {
  var resolved = resolveDomainProfileArg_(profile)
  if (getDomainProfileFolders(resolved).indexOf(folder) === -1) return null
  return (resolved.notePathPrefix || '') + folder + '/index.md'
}

// Single namespace global so GAS callers can mirror the Node `require` result.
var DomainProfileRegistry = Object.freeze({
  DOMAIN_PROFILES: DOMAIN_PROFILES,
  DEFAULT_DOMAIN_PROFILE: DEFAULT_DOMAIN_PROFILE,
  getDomainProfile: getDomainProfile,
  getDomainProfileFolders: getDomainProfileFolders,
  getDomainProfileDomainEnum: getDomainProfileDomainEnum,
  getDomainProfileCompatiblePrefixes: getDomainProfileCompatiblePrefixes,
  getDomainProfileDefaultSubLabels: getDomainProfileDefaultSubLabels,
  getDomainProfileDefaultSubfolders: getDomainProfileDefaultSubfolders,
  getDomainProfileFallbackSubfolder: getDomainProfileFallbackSubfolder,
  getDomainProfileSubLabelFolderMap: getDomainProfileSubLabelFolderMap,
  getDomainProfileNotePathBase: getDomainProfileNotePathBase,
})

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Object.assign({}, DomainProfileRegistry, {
    DomainProfileRegistry: DomainProfileRegistry,
  })
}
