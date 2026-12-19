/**
 * Domain-profile registry contract (ADR 0001, issue #731).
 *
 * Covers the registry data shape, the pure derivation functions, and the
 * parity guarantee that `config.gs`, `code.gs` and `src/index.js` derive their
 * taxonomy tables from `domain-profiles.gs` rather than from local copies.
 */
const fs = require('fs')
const path = require('path')

const registry = require('../domain-profiles.gs')

const INGESTER_DIR = path.join(__dirname, '..')
const HOUSEHOLD_FOLDERS = [
  '01_Household',
  '02_Finance_Legal',
  '03_Vehicles',
  '04_Family_Health',
  '05_Tech_Infrastructure',
  '06_Work_Career',
  '07_Community_NonProfit',
]

function household() {
  return registry.getDomainProfile('household')
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
}

describe('domain-profiles.gs registry data', () => {
  test('exports DEFAULT_DOMAIN_PROFILE = household and the built-in profiles', () => {
    expect(registry.DEFAULT_DOMAIN_PROFILE).toBe('household')
    expect(Object.keys(registry.DOMAIN_PROFILES)).toEqual([
      'household',
      'small-business',
    ])
    expect(registry.DOMAIN_PROFILES.household.name).toBe('household')
  })

  test('every profile follows the ADR shape and is plain JSON', () => {
    for (const [key, profile] of Object.entries(registry.DOMAIN_PROFILES)) {
      expect(profile.name).toBe(key)
      expect(profile.name).toMatch(/^[a-z]+(-[a-z]+)*$/)
      expect(JSON.parse(JSON.stringify(profile))).toStrictEqual(profile)
      expect(Array.isArray(profile.domains)).toBe(true)
      expect(profile.domains.length).toBeGreaterThan(0)
      const folders = profile.domains.map((d) => d.folder)
      expect(new Set(folders).size).toBe(folders.length)
      for (const d of profile.domains) {
        expect(typeof d.folder).toBe('string')
        expect(d.folder).not.toBe('00_Inbox')
        expect(typeof d.description).toBe('string')
        expect(d.description.length).toBeGreaterThan(0)
        expect(Array.isArray(d.compatibleSubLabelPrefixes)).toBe(true)
        for (const p of d.compatibleSubLabelPrefixes) {
          expect(p).toBe(p.toLowerCase())
        }
        expect(typeof d.defaultSubLabel).toBe('string')
        expect(typeof d.defaultSubfolder).toBe('string')
        expect(d.defaultSubfolder).not.toMatch(/\//)
        if (d.subLabels !== undefined) {
          expect(Array.isArray(d.subLabels)).toBe(true)
          expect(d.subLabels).toContain(d.defaultSubLabel)
        }
      }
      for (const [k, v] of Object.entries(profile.subLabelFolderMap)) {
        expect(k).toBe(k.toLowerCase())
        expect(typeof v).toBe('string')
        expect(v).not.toMatch(/\//)
      }
      expect(Array.isArray(profile.promptGuidance.rules)).toBe(true)
      for (const rule of profile.promptGuidance.rules) {
        expect(Object.keys(rule).sort()).toEqual(['id', 'text', 'title'])
      }
      expect(folders).toContain(profile.promptGuidance.example.canonicalDomain)
      expect(typeof profile.promptGuidance.example.subLabel).toBe('string')
      expect(typeof profile.notePathPrefix).toBe('string')
    }
  })

  test('household keeps the seven ordered domains, rules 15/16/18 and bare note paths', () => {
    const profile = household()
    expect(profile.domains.map((d) => d.folder)).toEqual(HOUSEHOLD_FOLDERS)
    expect(profile.promptGuidance.rules.map((r) => r.id)).toEqual([
      '15',
      '16',
      '18',
    ])
    expect(profile.promptGuidance.example).toEqual({
      canonicalDomain: '01_Household',
      subLabel: 'Household/Travel',
    })
    expect(profile.notePathPrefix).toBe('')
  })

  test('registry is deeply immutable', () => {
    expect(Object.isFrozen(registry.DOMAIN_PROFILES)).toBe(true)
    const profile = household()
    expect(Object.isFrozen(profile)).toBe(true)
    expect(Object.isFrozen(profile.domains)).toBe(true)
    expect(Object.isFrozen(profile.domains[0])).toBe(true)
    expect(Object.isFrozen(profile.domains[0].compatibleSubLabelPrefixes)).toBe(
      true
    )
    expect(Object.isFrozen(profile.subLabelFolderMap)).toBe(true)
    expect(Object.isFrozen(profile.promptGuidance.rules[0])).toBe(true)
  })
})

describe('domain-profiles.gs derivations', () => {
  test('getDomainProfile returns null for unknown or non-string names', () => {
    expect(registry.getDomainProfile('household')).toBe(
      registry.DOMAIN_PROFILES.household
    )
    expect(registry.getDomainProfile('enterprise')).toBeNull()
    expect(registry.getDomainProfile('toString')).toBeNull()
    expect(registry.getDomainProfile('')).toBeNull()
    expect(registry.getDomainProfile(undefined)).toBeNull()
    expect(registry.getDomainProfile(42)).toBeNull()
  })

  test('domain names and enum are ordered fresh copies', () => {
    const a = registry.getDomainProfileFolders(household())
    a.push('X')
    expect(registry.getDomainProfileFolders(household())).toEqual(
      HOUSEHOLD_FOLDERS
    )
    expect(registry.getDomainProfileDomainEnum(household())).toEqual(
      HOUSEHOLD_FOLDERS
    )
    expect(registry.getDomainProfileDomainEnum(household())).not.toBe(
      registry.getDomainProfileDomainEnum(household())
    )
  })

  test('per-domain tables are keyed by folder', () => {
    const profile = household()
    const prefixes = registry.getDomainProfileCompatiblePrefixes(profile)
    const subLabels = registry.getDomainProfileDefaultSubLabels(profile)
    const subfolders = registry.getDomainProfileDefaultSubfolders(profile)
    expect(Object.keys(prefixes)).toEqual(HOUSEHOLD_FOLDERS)
    expect(prefixes['02_Finance_Legal']).toEqual(['finance/', 'legal/', 'tax/'])
    expect(subLabels['02_Finance_Legal']).toBe('Finance/Banking')
    expect(subfolders['02_Finance_Legal']).toBe('Banking')
    expect(subfolders['01_Household']).toBe('Primary_House')
  })

  test('derived tables are fresh copies that cannot mutate the registry', () => {
    const profile = household()
    const prefixes = registry.getDomainProfileCompatiblePrefixes(profile)
    prefixes['01_Household'].push('evil/')
    prefixes.extra = []
    const subLabels = registry.getDomainProfileDefaultSubLabels(profile)
    subLabels['01_Household'] = 'X'
    const subfolders = registry.getDomainProfileDefaultSubfolders(profile)
    subfolders['01_Household'] = 'X'
    const map = registry.getDomainProfileSubLabelFolderMap(profile)
    map['household/general'] = 'X'
    expect(
      registry.getDomainProfileCompatiblePrefixes(profile)['01_Household']
    ).toEqual(['household/', 'home/'])
    expect(
      registry.getDomainProfileDefaultSubLabels(profile)['01_Household']
    ).toBe('Household/General')
    expect(
      registry.getDomainProfileDefaultSubfolders(profile)['01_Household']
    ).toBe('Primary_House')
    expect(
      registry.getDomainProfileSubLabelFolderMap(profile)['household/general']
    ).toBe('Primary_House')
  })

  test('final sub-folder fallback is the first domain default sub-folder', () => {
    expect(registry.getDomainProfileFallbackSubfolder(household())).toBe(
      'Primary_House'
    )
    expect(
      registry.getDomainProfileFallbackSubfolder({
        domains: [{ folder: 'A', defaultSubfolder: 'First' }],
      })
    ).toBe('First')
  })

  test('note-path base uses notePathPrefix and rejects unknown folders', () => {
    expect(
      registry.getDomainProfileNotePathBase(household(), '03_Vehicles')
    ).toBe('03_Vehicles/index.md')
    expect(
      registry.getDomainProfileNotePathBase(household(), '08_Unknown')
    ).toBeNull()
    expect(
      registry.getDomainProfileNotePathBase(household(), 'toString')
    ).toBeNull()
    expect(
      registry.getDomainProfileNotePathBase(
        {
          notePathPrefix: 'other/',
          domains: [{ folder: 'Ops' }],
        },
        'Ops'
      )
    ).toBe('other/Ops/index.md')
  })

  test('derivations accept a profile name as well as a profile object', () => {
    expect(registry.getDomainProfileFolders('household')).toEqual(
      HOUSEHOLD_FOLDERS
    )
    expect(registry.getDomainProfileFolders('nope')).toEqual([])
    expect(registry.getDomainProfileFallbackSubfolder('nope')).toBe('')
    expect(registry.getDomainProfileSubLabelFolderMap(null)).toEqual({})
    expect(registry.getDomainProfileNotePathBase(null, '01_Household')).toBe(
      null
    )
  })

  test('the GAS namespace global mirrors the module exports', () => {
    expect(registry.DomainProfileRegistry).toBeDefined()
    for (const key of Object.keys(registry)) {
      if (key === 'DomainProfileRegistry') continue
      expect(registry.DomainProfileRegistry[key]).toBe(registry[key])
    }
  })
})

describe('domain-profiles.gs purity and packaging', () => {
  const source = fs.readFileSync(
    path.join(INGESTER_DIR, 'domain-profiles.gs'),
    'utf8'
  )
  const code = stripComments(source)

  test('uses no GAS globals, console, require or Script Properties', () => {
    for (const name of [
      'PropertiesService',
      'DriveApp',
      'UrlFetchApp',
      'Utilities',
      'Logger',
      'Session',
      'console',
      'require(',
      'getScriptProperties',
    ]) {
      expect(code).not.toContain(name)
    }
  })

  test('exports through the typeof module guard', () => {
    expect(source).toMatch(
      /if \(typeof module !== 'undefined' && module\.exports\) \{/
    )
  })

  test('is pushed by clasp (.claspignore does not exclude it)', () => {
    const ignore = fs
      .readFileSync(path.join(INGESTER_DIR, '.claspignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    expect(ignore.some((l) => l.includes('domain-profiles'))).toBe(false)
    // Mirror the existing patterns: only tests, src/index.js, node_modules.
    expect(ignore).toEqual([
      '**/*.test.js',
      '**/tests/**',
      '**/src/index.js',
      '**/node_modules/**',
    ])
  })

  test('install README lists domain-profiles.gs and needs no new config', () => {
    const readme = fs.readFileSync(path.join(INGESTER_DIR, 'README.md'), 'utf8')
    for (const file of [
      'code.gs',
      'config.gs',
      'gitHubSync.gs',
      'domain-profiles.gs',
    ]) {
      expect(readme).toContain(file)
    }
    expect(readme).toMatch(/no new (configuration|Script Propert)/i)
  })
})

describe('registry parity: config.gs, code.gs and src/index.js', () => {
  const TARGETS = [
    ['code.gs', '../code.gs'],
    ['src/index.js', '../src/index'],
  ]

  test('config.gs canonicalDomains come from the default profile', () => {
    const { getDriveIngesterConfig } = require('../config.gs')
    expect(getDriveIngesterConfig().canonicalDomains).toStrictEqual(
      registry.getDomainProfileFolders(registry.DEFAULT_DOMAIN_PROFILE)
    )
  })

  test.each(TARGETS)(
    '%s exported tables deep-equal the registry derivations',
    (_, modPath) => {
      const mod = require(modPath)
      const profile = household()
      expect(mod.INGESTER_SUBLABEL_FOLDER_MAP).toStrictEqual(
        registry.getDomainProfileSubLabelFolderMap(profile)
      )
      expect(mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_).toStrictEqual(
        registry.getDomainProfileCompatiblePrefixes(profile)
      )
      expect(mod.DOMAIN_DEFAULT_SUBLABEL_).toStrictEqual(
        registry.getDomainProfileDefaultSubLabels(profile)
      )
    }
  )

  test.each([
    ['code.gs', 'code.gs'],
    ['src/index.js', 'src/index.js'],
    ['config.gs', 'config.gs'],
  ])('%s keeps no literal copy of the household taxonomy', (_, file) => {
    const code = stripComments(
      fs.readFileSync(path.join(INGESTER_DIR, file), 'utf8')
    )
    for (const folder of HOUSEHOLD_FOLDERS) {
      expect(code).not.toContain(folder)
    }
    expect(code).not.toContain('Primary_House')
    expect(code).not.toContain('RULE 15')
    expect(code).not.toContain('Household/Travel')
  })

  describe.each(TARGETS)('%s reads a swapped registry', (_, modPath) => {
    let mod
    let swapped

    beforeAll(() => {
      const real = jest.requireActual('../domain-profiles.gs')
      const base = JSON.parse(JSON.stringify(real.DOMAIN_PROFILES.household))
      base.domains = [
        {
          folder: 'A_Ops',
          description: 'Synthetic fixture domain.',
          compatibleSubLabelPrefixes: ['ops/'],
          defaultSubLabel: 'Ops/General',
          defaultSubfolder: 'Ops_Default',
        },
        {
          folder: 'B_Sales',
          description: 'Synthetic fixture domain.',
          compatibleSubLabelPrefixes: ['sales/'],
          defaultSubLabel: 'Sales/General',
          defaultSubfolder: 'Sales_Default',
        },
      ]
      base.subLabelFolderMap = { 'ops/runbooks': 'Runbooks' }
      base.promptGuidance = {
        rules: [{ id: '90', title: 'FIXTURE RULE', text: 'Fixture text.' }],
        example: { canonicalDomain: 'B_Sales', subLabel: 'Sales/General' },
      }
      swapped = base
      jest.isolateModules(() => {
        jest.doMock('../domain-profiles.gs', () => {
          const profiles = { household: swapped }
          const api = {}
          for (const key of Object.keys(real)) {
            if (typeof real[key] === 'function') {
              api[key] = (p, ...rest) =>
                real[key](
                  typeof p === 'string' ? profiles[p] || null : p,
                  ...rest
                )
            }
          }
          api.getDomainProfile = (name) => profiles[name] || null
          api.DOMAIN_PROFILES = profiles
          api.DEFAULT_DOMAIN_PROFILE = 'household'
          return api
        })
        mod = require(modPath)
      })
    })

    afterAll(() => jest.dontMock('../domain-profiles.gs'))

    test('tables follow the swapped registry', () => {
      expect(mod.INGESTER_SUBLABEL_FOLDER_MAP).toStrictEqual({
        'ops/runbooks': 'Runbooks',
      })
      expect(mod.DOMAIN_DEFAULT_SUBLABEL_).toStrictEqual({
        A_Ops: 'Ops/General',
        B_Sales: 'Sales/General',
      })
      expect(mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_).toStrictEqual({
        A_Ops: ['ops/'],
        B_Sales: ['sales/'],
      })
    })

    test('subfolder resolution and fallback follow the swapped registry', () => {
      const config = { customSublabelFolderMap: {} }
      expect(
        mod.resolveIngesterSubfolderName('A_Ops', 'Ops/Runbooks', config)
      ).toBe('Runbooks')
      expect(mod.resolveIngesterSubfolderName('B_Sales', '', config)).toBe(
        'Sales_Default'
      )
      expect(mod.resolveIngesterSubfolderName('Z_Off', '', config)).toBe(
        'Ops_Default'
      )
    })

    test('note paths follow the swapped registry', () => {
      expect(mod.getNotePathForDomain('A_Ops', '', '2026-01-01', 'index')).toBe(
        'A_Ops/index.md'
      )
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
      expect(
        mod.getNotePathForDomain('01_Household', '', '2026-01-01', 'index')
      ).toBeNull()
      warn.mockRestore()
    })

    test('prompt rules and example follow the swapped registry', () => {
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
      mod.analyzeDocumentWithAi(
        'fixture.txt',
        'fixture text',
        {
          canonicalDomains: ['A_Ops', 'B_Sales'],
          geminiModels: ['fixture-model'],
          geminiApiKey: 'FIXTURE_KEY',
        },
        { UrlFetchApp, Utilities: { sleep: () => {} } }
      )
      const prompt = payload.contents[0].parts[0].text
      expect(prompt).toContain('RULE 90 - FIXTURE RULE:\nFixture text.\n\n')
      expect(prompt).not.toContain('RULE 15')
      expect(prompt).toContain('"canonicalDomain": "B_Sales"')
      expect(prompt).toContain('"subLabel": "Sales/General"')
    })
  })
})
