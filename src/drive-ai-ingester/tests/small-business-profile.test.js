/**
 * `small-business` domain profile (issue #733, epic #727).
 *
 * Covers the registry data, the profile-specific classifier prompt, sub-label
 * normalization, sub-folder resolution (no `Primary_House` fall-through) and
 * the `[subfolder-fallback]` log line, against both `code.gs` and
 * `src/index.js`. All fixtures are synthetic.
 */
const registry = require('../domain-profiles.gs')

const SB = 'small-business'
const SB_FOLDERS = [
  '01_Admin_Legal',
  '02_Finance',
  '03_Sales_Channels',
  '04_Products_Operations',
  '05_Marketing_Brand',
  '06_People',
  '07_Archive',
]
const HOUSEHOLD_FOLDERS = registry.getDomainProfileFolders('household')
const SALES_SUBFOLDERS = {
  'Sales/Retail-Partners': 'Retail_Partners',
  'Sales/Markets-Events': 'Markets_Events',
  'Sales/Custom-Orders': 'Custom_Orders',
  'Sales/Online': 'Online',
}

const TARGETS = [
  ['code.gs', () => require('../code.gs')],
  ['src/index.js', () => require('../src/index')],
]

function sbConfig(extra) {
  return Object.assign(
    {
      domainProfile: SB,
      domainProfileInvalid: false,
      canonicalDomains: registry.getDomainProfileFolders(SB),
      customSublabelFolderMap: {},
      geminiModels: ['fixture-model'],
      geminiApiKey: 'FIXTURE_KEY',
    },
    extra || {}
  )
}

function capturePrompt(mod, config) {
  let payload
  const UrlFetchApp = {
    fetch: (_url, options) => {
      payload = JSON.parse(options.payload)
      return {
        getResponseCode: () => 200,
        getContentText: () =>
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          }),
        getHeaders: () => ({}),
      }
    },
  }
  const log = jest.spyOn(console, 'log').mockImplementation(() => {})
  try {
    mod.analyzeDocumentWithAi('fixture.txt', 'fixture text', config, {
      UrlFetchApp,
      Utilities: { sleep: () => {} },
    })
  } finally {
    log.mockRestore()
  }
  return payload.contents[0].parts[0].text
}

describe('small-business registry data', () => {
  const profile = registry.getDomainProfile(SB)

  test('is registered with the seven ordered #726 buckets', () => {
    expect(profile).not.toBeNull()
    expect(profile.name).toBe(SB)
    expect(registry.getDomainProfileFolders(SB)).toEqual(SB_FOLDERS)
    expect(profile.notePathPrefix).toBe('small-business/')
    expect(Object.isFrozen(profile.domains[0].subLabels)).toBe(true)
  })

  test('descriptions come from the #726 Contents column', () => {
    const descriptions = Object.fromEntries(
      profile.domains.map((d) => [d.folder, d.description])
    )
    expect(descriptions['01_Admin_Legal']).toMatch(/permits/i)
    expect(descriptions['02_Finance']).toMatch(/invoices issued/i)
    expect(descriptions['03_Sales_Channels']).toMatch(/retail partners/i)
    expect(descriptions['04_Products_Operations']).toMatch(/inventory/i)
    expect(descriptions['05_Marketing_Brand']).toMatch(/brand assets/i)
    expect(descriptions['06_People']).toMatch(/contractor/i)
    expect(descriptions['07_Archive']).toMatch(/superseded/i)
    for (const d of profile.domains) {
      expect(d.description).not.toMatch(/\n/)
    }
  })

  test('prefixes and General defaults follow epic #727 resolved question 4', () => {
    expect(registry.getDomainProfileCompatiblePrefixes(SB)).toEqual({
      '01_Admin_Legal': [
        'admin/',
        'legal/',
        'license/',
        'permit/',
        'insurance/',
      ],
      '02_Finance': ['finance/', 'tax/', 'accounting/'],
      '03_Sales_Channels': [
        'sales/',
        'retail/',
        'market/',
        'order/',
        'online/',
      ],
      '04_Products_Operations': [
        'product/',
        'operations/',
        'production/',
        'inventory/',
        'supplier/',
      ],
      '05_Marketing_Brand': [
        'marketing/',
        'brand/',
        'media/',
        'press/',
        'web/',
      ],
      '06_People': ['people/', 'payroll/', 'hr/', 'contractor/'],
      '07_Archive': ['archive/'],
    })
    expect(registry.getDomainProfileDefaultSubLabels(SB)).toEqual({
      '01_Admin_Legal': 'Admin/General',
      '02_Finance': 'Finance/General',
      '03_Sales_Channels': 'Sales/General',
      '04_Products_Operations': 'Operations/General',
      '05_Marketing_Brand': 'Marketing/General',
      '06_People': 'People/General',
      '07_Archive': 'Archive/General',
    })
    const subfolders = registry.getDomainProfileDefaultSubfolders(SB)
    for (const folder of SB_FOLDERS) expect(subfolders[folder]).toBe('General')
    expect(registry.getDomainProfileFallbackSubfolder(SB)).toBe('General')
  })

  test('every bucket enumerates a fixed sub-label list that includes its default', () => {
    const lists = registry.getDomainProfileSubLabels(SB)
    expect(Object.keys(lists)).toEqual(SB_FOLDERS)
    const prefixes = registry.getDomainProfileCompatiblePrefixes(SB)
    const defaults = registry.getDomainProfileDefaultSubLabels(SB)
    for (const folder of SB_FOLDERS) {
      expect(lists[folder]).toContain(defaults[folder])
      for (const label of lists[folder]) {
        const lower = label.toLowerCase()
        expect(prefixes[folder].some((p) => lower.startsWith(p))).toBe(true)
      }
    }
    // Fresh copies.
    lists['02_Finance'].push('X')
    expect(registry.getDomainProfileSubLabels(SB)['02_Finance']).not.toContain(
      'X'
    )
  })

  test('the sub-label folder map routes exactly the enumerated non-default sub-labels', () => {
    const lists = registry.getDomainProfileSubLabels(SB)
    const defaults = registry.getDomainProfileDefaultSubLabels(SB)
    const map = registry.getDomainProfileSubLabelFolderMap(SB)
    const expectedKeys = []
    for (const folder of SB_FOLDERS) {
      for (const label of lists[folder]) {
        if (label !== defaults[folder]) expectedKeys.push(label.toLowerCase())
      }
    }
    expect(Object.keys(map).sort()).toEqual(expectedKeys.sort())
    for (const [label, sub] of Object.entries(SALES_SUBFOLDERS)) {
      expect(lists['03_Sales_Channels']).toContain(label)
      expect(map[label.toLowerCase()]).toBe(sub)
    }
    for (const [key, sub] of Object.entries(map)) {
      if (!key.startsWith('sales/')) expect(sub).toBe('General')
    }
  })

  test('business prompt guidance replaces household rules 15/16/18', () => {
    const ids = profile.promptGuidance.rules.map((r) => r.id)
    expect(ids).not.toContain('15')
    expect(ids).not.toContain('16')
    expect(ids).not.toContain('18')
    const text = profile.promptGuidance.rules
      .map((r) => r.title + ' ' + r.text)
      .join('\n')
    expect(text).toMatch(/issued/i)
    expect(text).toMatch(/received/i)
    expect(text).toMatch(/partner/i)
    expect(text).toMatch(/permit/i)
    expect(text).toMatch(/not a business/i)
    expect(text).not.toMatch(/confidence/i)
    for (const folder of HOUSEHOLD_FOLDERS) expect(text).not.toContain(folder)
    expect(profile.promptGuidance.example).toEqual({
      canonicalDomain: '02_Finance',
      subLabel: 'Finance/Invoices-Issued',
    })
  })

  test('household enumerates no sub-labels (unchanged behaviour)', () => {
    expect(registry.getDomainProfileSubLabels('household')).toEqual({})
    expect(registry.getDomainProfileSubLabels('nope')).toEqual({})
  })
})

describe.each(TARGETS)('small-business behaviour in %s', (_, load) => {
  let mod
  beforeAll(() => {
    mod = load()
  })

  describe('classifier prompt', () => {
    let prompt
    beforeAll(() => {
      prompt = capturePrompt(mod, sbConfig())
    })

    test('lists every domain with its description and sub-labels', () => {
      const profile = registry.getDomainProfile(SB)
      for (const d of profile.domains) {
        expect(prompt).toContain(
          '- ' +
            d.folder +
            ': ' +
            d.description +
            ' Sub-labels: ' +
            d.subLabels.join(', ') +
            '.\n'
        )
      }
      expect(prompt).not.toContain(JSON.stringify(SB_FOLDERS))
    })

    test('uses business rules and the business example', () => {
      for (const rule of registry.getDomainProfile(SB).promptGuidance.rules) {
        expect(prompt).toContain(
          'RULE ' + rule.id + ' - ' + rule.title + ':\n' + rule.text + '\n\n'
        )
      }
      expect(prompt).not.toMatch(/RULE 1[568] /)
      expect(prompt).toContain('"canonicalDomain": "02_Finance"')
      expect(prompt).toContain('"subLabel": "Finance/Invoices-Issued"')
    })

    test('does not mention household domains or household sub-labels', () => {
      for (const folder of HOUSEHOLD_FOLDERS) {
        expect(prompt).not.toContain(folder)
      }
      expect(prompt).not.toContain('Primary_House')
      expect(prompt).not.toContain('Household/')
    })
  })

  describe('sub-label normalization', () => {
    test.each([
      ['Licenses/Permits'],
      ['Licenses and Permits'],
      ['Permits'],
      ['null'],
      [''],
      ['Household/General'],
      ['Finance/Invoices-Issued'],
    ])('off-list sub-label %p becomes the bucket General default', (label) => {
      const out = mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '01_Admin_Legal', subLabel: label },
        '',
        sbConfig()
      )
      expect(out.canonicalDomain).toBe('01_Admin_Legal')
      expect(out.subLabel).toBe('Admin/General')
    })

    test('non-string sub-labels become the bucket General default', () => {
      const out = mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '06_People', subLabel: null },
        '',
        sbConfig()
      )
      expect(out.subLabel).toBe('People/General')
    })

    test('an enumerated sub-label keeps its canonical spelling', () => {
      const meta = {
        canonicalDomain: '03_Sales_Channels',
        subLabel: 'Sales/Online',
      }
      expect(mod.reconcileMetadataWithDirectDomain_(meta, '', sbConfig())).toBe(
        meta
      )
      expect(
        mod.reconcileMetadataWithDirectDomain_(
          { canonicalDomain: '03_Sales_Channels', subLabel: ' sales/online ' },
          '',
          sbConfig()
        ).subLabel
      ).toBe('Sales/Online')
    })

    test('a custom sub-label folder mapping is kept as-is', () => {
      const meta = { canonicalDomain: '02_Finance', subLabel: 'Finance/Grants' }
      const config = sbConfig({
        customSublabelFolderMap: { 'finance/grants': 'Grants' },
      })
      expect(mod.reconcileMetadataWithDirectDomain_(meta, '', config)).toBe(
        meta
      )
    })

    test('a direct domain parent normalizes against that bucket', () => {
      const out = mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '02_Finance', subLabel: 'Finance/Sales-Tax' },
        '01_Admin_Legal',
        sbConfig()
      )
      expect(out).toEqual({
        canonicalDomain: '01_Admin_Legal',
        subLabel: 'Admin/General',
      })
    })

    test('off-list or empty domains are left untouched (not-business path)', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
      for (const domain of ['', '01_Household', 'Not_Business']) {
        const meta = { canonicalDomain: domain, subLabel: 'whatever' }
        expect(
          mod.reconcileMetadataWithDirectDomain_(meta, '', sbConfig())
        ).toBe(meta)
        expect(mod.resolveTargetDomainForFiling_(meta, sbConfig(), '')).toBe('')
      }
      warn.mockRestore()
    })

    test('empty domain stays unfiled even with a direct domain parent', () => {
      const meta = { canonicalDomain: '', subLabel: '' }
      expect(
        mod.reconcileMetadataWithDirectDomain_(meta, '02_Finance', sbConfig())
      ).toBe(meta)
    })

    test('household still reconciles an empty domain to the direct parent', () => {
      const out = mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '', subLabel: '' },
        '02_Finance_Legal',
        { canonicalDomains: HOUSEHOLD_FOLDERS }
      )
      expect(out.canonicalDomain).toBe('02_Finance_Legal')
    })

    test('schema enum allows the empty sentinel only for small-business', () => {
      expect(
        mod.buildGeminiResponseSchema_(registry.getDomainProfile(SB)).properties
          .canonicalDomain.enum
      ).toEqual(SB_FOLDERS.concat(['']))
      expect(
        mod.buildGeminiResponseSchema_(registry.getDomainProfile('household'))
          .properties.canonicalDomain.enum
      ).toEqual(HOUSEHOLD_FOLDERS)
    })

    test('household sub-labels are never normalized', () => {
      const meta = { canonicalDomain: '02_Finance_Legal', subLabel: 'Anything' }
      expect(
        mod.reconcileMetadataWithDirectDomain_(meta, '', {
          canonicalDomains: HOUSEHOLD_FOLDERS,
        })
      ).toBe(meta)
    })
  })

  describe('sub-folder resolution', () => {
    test.each(Object.entries(SALES_SUBFOLDERS))(
      '%s routes to %s',
      (label, sub) => {
        expect(
          mod.resolveIngesterSubfolderName(
            '03_Sales_Channels',
            label,
            sbConfig()
          )
        ).toBe(sub)
      }
    )

    test('no small-business document can fall through to Primary_House', () => {
      const profile = registry.getDomainProfile(SB)
      const householdLabels = Object.keys(
        registry.getDomainProfileSubLabelFolderMap('household')
      )
      const labels = [
        '',
        'null',
        'Unknown/Thing',
        ...householdLabels,
        ...profile.domains.flatMap((d) => d.subLabels),
      ]
      const domains = [...SB_FOLDERS, '99_Off_List', '01_Household']
      for (const domain of domains) {
        for (const label of labels) {
          const meta = mod.reconcileMetadataWithDirectDomain_(
            { canonicalDomain: domain, subLabel: label },
            '',
            sbConfig()
          )
          const sub = mod.resolveIngesterSubfolderName(
            domain,
            meta.subLabel,
            sbConfig()
          )
          expect(sub).not.toBe('Primary_House')
          expect(sub).toBeTruthy()
        }
      }
    })
  })

  describe('[subfolder-fallback] log line', () => {
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }
    const makeDir = (name) => {
      const subs = new Map()
      const dir = {
        getName: () => name,
        getFoldersByName: (n) => mkIter(subs.has(n) ? [subs.get(n)] : []),
        createFolder: (n) => {
          const child = makeDir(n)
          subs.set(n, child)
          return child
        },
        getFilesByName: () => mkIter([]),
      }
      return dir
    }
    const fileIn = (name) => ({
      getName: () => name,
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName: jest.fn(),
      moveTo: jest.fn(),
    })
    const services = () => {
      const root = makeDir('Root')
      return { DriveApp: { getFolderById: () => root } }
    }
    const meta = (domain, subLabel) => ({
      canonicalDomain: domain,
      subLabel,
      docDate: '2026-10-10',
      organization: ['Fixture Org'],
      title: 'Fixture',
    })

    function fallbackLines(fn) {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const result = fn()
        const lines = log.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.startsWith('[subfolder-fallback]'))
        return { result, lines }
      } finally {
        log.mockRestore()
      }
    }

    test('logs the profile when a small-business file is normalized to a default sub-label', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-a.pdf'),
          meta('01_Admin_Legal', 'Licenses and Permits'),
          sbConfig({ driveRootFolderId: 'root-id' }),
          services()
        )
      )
      expect(result).toMatchObject({
        moved: true,
        domain: '01_Admin_Legal',
        subfolder: 'General',
      })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('profile=small-business')
      expect(lines[0]).toContain('domain=01_Admin_Legal')
      expect(lines[0]).toContain('subfolder=General')
      expect(lines[0]).toContain('via=default-sub-label')
    })

    test('dry-run preview logs no fallback line', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-dry.pdf'),
          meta('01_Admin_Legal', 'Licenses and Permits'),
          sbConfig({ driveRootFolderId: 'root-id', cleanupDryRun: true }),
          services()
        )
      )
      expect(result.moved).toBe(false)
      expect(lines).toEqual([])
    })

    test('does not log when an enumerated sub-label is routed', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-b.pdf'),
          meta('03_Sales_Channels', 'Sales/Markets-Events'),
          sbConfig({ driveRootFolderId: 'root-id' }),
          services()
        )
      )
      expect(result.subfolder).toBe('Markets_Events')
      expect(lines).toEqual([])
    })

    test('logs household default sub-folder use without changing the destination', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-c.pdf'),
          meta('03_Vehicles', 'Vehicles/Unlisted'),
          {
            canonicalDomains: HOUSEHOLD_FOLDERS,
            driveRootFolderId: 'root-id',
          },
          services()
        )
      )
      expect(result).toMatchObject({
        moved: true,
        domain: '03_Vehicles',
        subfolder: 'Maintenance',
      })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('profile=household')
      expect(lines[0]).toContain('via=default-subfolder')
    })

    test('logs household default sub-label use', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-d.pdf'),
          meta('02_Finance_Legal', 'Finance/Banking'),
          {
            canonicalDomains: HOUSEHOLD_FOLDERS,
            driveRootFolderId: 'root-id',
          },
          services()
        )
      )
      expect(result.subfolder).toBe('Banking')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('profile=household')
      expect(lines[0]).toContain('via=default-sub-label')
    })

    test('does not log a household sub-label routed by the map', () => {
      const { result, lines } = fallbackLines(() =>
        mod.autoFileInboxItem(
          fileIn('fixture-e.pdf'),
          meta('02_Finance_Legal', 'Finance/Taxes'),
          {
            canonicalDomains: HOUSEHOLD_FOLDERS,
            driveRootFolderId: 'root-id',
          },
          services()
        )
      )
      expect(result.subfolder).toBe('Taxes')
      expect(lines).toEqual([])
    })
  })
})
