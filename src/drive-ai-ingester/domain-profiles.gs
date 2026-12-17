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
  // Issue #733: business Drive sorted by function. Domains and descriptions
  // from discussion #726; prefixes and `General` defaults from epic #727
  // resolved question 4. `subLabels` is the fixed per-bucket list: off-list
  // sub-labels are normalized to the bucket's `defaultSubLabel`. See
  // docs/drive-ai-ingester-small-business-profile.md.
  'small-business': {
    name: 'small-business',
    domains: [
      {
        folder: '01_Admin_Legal',
        description:
          'Licenses, permits, tax registration and exemption certificates, insurance, trademarks and signed agreements.',
        compatibleSubLabelPrefixes: [
          'admin/',
          'legal/',
          'license/',
          'permit/',
          'insurance/',
        ],
        subLabels: [
          'Admin/General',
          'Admin/Licenses-Permits',
          'Admin/Tax-Registration',
          'Admin/Insurance',
          'Legal/Agreements',
          'Legal/Trademarks',
        ],
        defaultSubLabel: 'Admin/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '02_Finance',
        description:
          'Sales and payout statements, invoices issued, supply receipts, sales-tax returns and cost/pricing workbooks.',
        compatibleSubLabelPrefixes: ['finance/', 'tax/', 'accounting/'],
        subLabels: [
          'Finance/General',
          'Finance/Sales-Payouts',
          'Finance/Invoices-Issued',
          'Finance/Supply-Receipts',
          'Finance/Sales-Tax',
          'Finance/Pricing',
        ],
        defaultSubLabel: 'Finance/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '03_Sales_Channels',
        description:
          'Retail partners, markets and events, custom orders and online sales.',
        compatibleSubLabelPrefixes: [
          'sales/',
          'retail/',
          'market/',
          'order/',
          'online/',
        ],
        subLabels: [
          'Sales/General',
          'Sales/Retail-Partners',
          'Sales/Markets-Events',
          'Sales/Custom-Orders',
          'Sales/Online',
        ],
        defaultSubLabel: 'Sales/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '04_Products_Operations',
        description:
          'Product/SKU list, recipes and production logs, specs, labels, supplier quotes and inventory counts.',
        compatibleSubLabelPrefixes: [
          'product/',
          'operations/',
          'production/',
          'inventory/',
          'supplier/',
        ],
        subLabels: [
          'Operations/General',
          'Operations/Products',
          'Operations/Production-Logs',
          'Operations/Specs-Labels',
          'Operations/Supplier-Quotes',
          'Operations/Inventory',
        ],
        defaultSubLabel: 'Operations/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '05_Marketing_Brand',
        description:
          'Brand assets, print media, press, website, product photos and video.',
        compatibleSubLabelPrefixes: [
          'marketing/',
          'brand/',
          'media/',
          'press/',
          'web/',
        ],
        subLabels: [
          'Marketing/General',
          'Marketing/Brand-Assets',
          'Marketing/Print',
          'Marketing/Press',
          'Marketing/Website',
          'Marketing/Photo-Video',
        ],
        defaultSubLabel: 'Marketing/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '06_People',
        description: 'Hours, pay and contractor records.',
        compatibleSubLabelPrefixes: [
          'people/',
          'payroll/',
          'hr/',
          'contractor/',
        ],
        subLabels: [
          'People/General',
          'People/Hours',
          'People/Payroll',
          'People/Contractors',
        ],
        defaultSubLabel: 'People/General',
        defaultSubfolder: 'General',
      },
      {
        folder: '07_Archive',
        description: 'Closed partners, past seasons and superseded drafts.',
        compatibleSubLabelPrefixes: ['archive/'],
        subLabels: [
          'Archive/General',
          'Archive/Closed-Partners',
          'Archive/Past-Seasons',
          'Archive/Superseded',
        ],
        defaultSubLabel: 'Archive/General',
        defaultSubfolder: 'General',
      },
    ],
    // Default sub-labels (`<Bucket>/General`) are deliberately absent: they
    // resolve through `defaultSubfolder` so every default use is counted.
    subLabelFolderMap: {
      'admin/licenses-permits': 'General',
      'admin/tax-registration': 'General',
      'admin/insurance': 'General',
      'legal/agreements': 'General',
      'legal/trademarks': 'General',
      'finance/sales-payouts': 'General',
      'finance/invoices-issued': 'General',
      'finance/supply-receipts': 'General',
      'finance/sales-tax': 'General',
      'finance/pricing': 'General',
      'sales/retail-partners': 'Retail_Partners',
      'sales/markets-events': 'Markets_Events',
      'sales/custom-orders': 'Custom_Orders',
      'sales/online': 'Online',
      'operations/products': 'General',
      'operations/production-logs': 'General',
      'operations/specs-labels': 'General',
      'operations/supplier-quotes': 'General',
      'operations/inventory': 'General',
      'marketing/brand-assets': 'General',
      'marketing/print': 'General',
      'marketing/press': 'General',
      'marketing/website': 'General',
      'marketing/photo-video': 'General',
      'people/hours': 'General',
      'people/payroll': 'General',
      'people/contractors': 'General',
      'archive/closed-partners': 'General',
      'archive/past-seasons': 'General',
      'archive/superseded': 'General',
    },
    promptGuidance: {
      rules: [
        {
          id: 'B1',
          title: 'INVOICES ISSUED VS. RECEIVED',
          text: "Invoices the business issued to its customers or partners go under '02_Finance' (sub-label 'Finance/Invoices-Issued'). Receipts and invoices received from suppliers for materials and supplies go under '02_Finance' (sub-label 'Finance/Supply-Receipts'). A supplier quote that has not been paid goes under '04_Products_Operations' (sub-label 'Operations/Supplier-Quotes').",
        },
        {
          id: 'B2',
          title: 'PARTNER STATEMENTS, PAYOUTS & SALES CHANNELS',
          text: "Sales statements and payout reports from retail partners, markets or online platforms go under '02_Finance' (sub-label 'Finance/Sales-Payouts'). Other working documents for a sales channel go under '03_Sales_Channels': retail partner line sheets, wholesale orders and consignment lists ('Sales/Retail-Partners'), market and event applications and booth details ('Sales/Markets-Events'), custom or commissioned orders ('Sales/Custom-Orders') and online shop listings and settings ('Sales/Online').",
        },
        {
          id: 'B3',
          title: 'PERMITS, LICENSES, REGISTRATIONS & AGREEMENTS',
          text: "Business licenses, permits, tax registrations, resale or exemption certificates, business insurance, trademarks and signed agreements (including partner and consignment agreements) go under '01_Admin_Legal'. Filed sales-tax returns go under '02_Finance' (sub-label 'Finance/Sales-Tax').",
        },
        {
          id: 'B4',
          title: 'PEOPLE & ARCHIVE',
          text: "Labor hours, pay records and contractor paperwork go under '06_People'. Records for closed partners, past seasons and superseded drafts or guides go under '07_Archive'.",
        },
        {
          id: 'B5',
          title: 'FIXED SUB-LABELS',
          text: "Choose subLabel only from the sub-labels listed for the chosen domain, spelled exactly as listed. If none fits, use that domain's '<Bucket>/General' sub-label. Never return null or invent a new sub-label.",
        },
        {
          id: 'B6',
          title: 'NOT A BUSINESS DOCUMENT',
          text: 'If the document is clearly personal and not a business document, do not file it into any domain (and not into the archive): set canonicalDomain to "" and subLabel to "". It is then left in place unfiled.',
        },
      ],
      example: {
        canonicalDomain: '02_Finance',
        subLabel: 'Finance/Invoices-Issued',
      },
    },
    notePathPrefix: 'small-business/',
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
 * Fixed sub-label lists for domains that enumerate them (`subLabels`).
 * Domains without a list (e.g. every household domain) are omitted, so an
 * empty object means "free-text sub-labels".
 * @param {object|string} profile - Profile object or name
 * @returns {Object<string, string[]>} Fresh folder -> allowed sub-labels
 */
function getDomainProfileSubLabels(profile) {
  var table = {}
  domainProfileEntries_(profile).forEach(function (domain) {
    if (Array.isArray(domain.subLabels)) {
      table[domain.folder] = domain.subLabels.slice()
    }
  })
  return table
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
  getDomainProfileSubLabels: getDomainProfileSubLabels,
  getDomainProfileFallbackSubfolder: getDomainProfileFallbackSubfolder,
  getDomainProfileSubLabelFolderMap: getDomainProfileSubLabelFolderMap,
  getDomainProfileNotePathBase: getDomainProfileNotePathBase,
})

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Object.assign({}, DomainProfileRegistry, {
    DomainProfileRegistry: DomainProfileRegistry,
  })
}
