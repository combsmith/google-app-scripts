/**
 * Household golden-snapshot regression oracle (issue #730, epic #727).
 *
 * The expected values in `fixtures/household-golden-snapshot.json` were
 * captured from post-Phase-1 `main` (after #728 stopped the silent off-list
 * domain fallback). They are FROZEN: later stories (e.g. the registry
 * refactor) must keep these assertions passing byte-for-byte for household
 * users and must NOT regenerate the fixture to make a diff pass.
 *
 * Explicit fixture + `toBe`/`toStrictEqual` is used instead of
 * `toMatchSnapshot()` so an accidental `jest -u` cannot rewrite the oracle.
 */
const fixture = require('./fixtures/household-golden-snapshot.json')
const { captureHouseholdGolden } = require('./helpers/household-golden-harness')

const { inputs, expected } = fixture

const TARGETS = [
  ['code.gs', () => require('../code.gs')],
  ['src/index.js', () => require('../src/index')],
]

describe('household golden snapshot fixture integrity', () => {
  test('fixture canonicalDomains match the household config.gs default', () => {
    const { getDriveIngesterConfig } = require('../config.gs')
    expect(getDriveIngesterConfig().canonicalDomains).toStrictEqual(
      inputs.canonicalDomains
    )
    expect(inputs.canonicalDomains).toHaveLength(7)
  })

  test('note paths cover all seven domains in index, quarterly and monthly modes', () => {
    expect(inputs.noteModes).toStrictEqual(['index', 'quarterly', 'monthly'])
    expect(Object.keys(expected.notePaths).sort()).toStrictEqual(
      [...inputs.canonicalDomains].sort()
    )
  })

  test('subfolder defaults cover every domain plus an off-list domain', () => {
    for (const domain of inputs.canonicalDomains) {
      expect(inputs.subfolderDefaultDomains).toContain(domain)
    }
    const offList = inputs.subfolderDefaultDomains.filter(
      (d) => !inputs.canonicalDomains.includes(d)
    )
    expect(offList.length).toBeGreaterThan(0)
    for (const domain of offList) {
      expect(expected.subfolderDefaults[domain]).toBe('Primary_House')
    }
  })

  test('destination pairs cover every built-in sub-label map entry', () => {
    const mappedSubLabels = new Set(
      expected.destinations
        .filter((row) => inputs.canonicalDomains.includes(row.domain))
        .map((row) => row.subLabel.trim().toLowerCase())
    )
    for (const key of Object.keys(
      expected.tables.INGESTER_SUBLABEL_FOLDER_MAP
    )) {
      expect(mappedSubLabels).toContain(key)
    }
  })

  test('destination pairs include an unknown sub-label for each domain', () => {
    const map = expected.tables.INGESTER_SUBLABEL_FOLDER_MAP
    for (const domain of inputs.canonicalDomains) {
      const unknownRows = expected.destinations.filter(
        (row) =>
          row.domain === domain && !map[row.subLabel.trim().toLowerCase()]
      )
      expect(unknownRows.length).toBeGreaterThan(0)
      for (const row of unknownRows) {
        expect(row.subfolder).toBe(expected.subfolderDefaults[domain])
        expect(row.destinationId).toBe(
          'ROOT/' + domain + '/' + expected.subfolderDefaults[domain]
        )
      }
    }
  })

  test('destination pairs include the final Primary_House fallback', () => {
    const fallbackRows = expected.destinations.filter(
      (row) => !inputs.canonicalDomains.includes(row.domain)
    )
    expect(fallbackRows.length).toBeGreaterThan(0)
    for (const row of fallbackRows) {
      expect(row.subfolder).toBe('Primary_House')
      // Post-Phase-1: off-list domains are left unfiled in 00_Inbox.
      expect(row.targetDomain).toBe('')
      expect(row.destinationId).toBe('')
    }
  })

  test('fixture inputs are synthetic placeholders', () => {
    expect(inputs.prompt.fileName).toMatch(/fixture/i)
    expect(inputs.prompt.fileText).toMatch(/fixture/i)
  })
})

describe.each(TARGETS)('household golden snapshot against %s', (_, load) => {
  let actual

  beforeAll(() => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    try {
      actual = captureHouseholdGolden(load(), inputs)
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })

  test('analyzeDocumentWithAi prompt is byte-identical', () => {
    expect(actual.prompt).toBe(expected.prompt)
  })

  test('INGESTER_SUBLABEL_FOLDER_MAP is identical', () => {
    expect(actual.tables.INGESTER_SUBLABEL_FOLDER_MAP).toStrictEqual(
      expected.tables.INGESTER_SUBLABEL_FOLDER_MAP
    )
  })

  test('DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_ is identical', () => {
    expect(actual.tables.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_).toStrictEqual(
      expected.tables.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_
    )
  })

  test('DOMAIN_DEFAULT_SUBLABEL_ is identical', () => {
    expect(actual.tables.DOMAIN_DEFAULT_SUBLABEL_).toStrictEqual(
      expected.tables.DOMAIN_DEFAULT_SUBLABEL_
    )
  })

  test('resolveIngesterSubfolderName defaults are identical', () => {
    expect(actual.subfolderDefaults).toStrictEqual(expected.subfolderDefaults)
  })

  test('getNotePathForDomain output is identical for all modes', () => {
    expect(actual.notePaths).toStrictEqual(expected.notePaths)
  })

  test('resolved destinations are identical for every fixture pair', () => {
    expect(actual.destinations).toStrictEqual(expected.destinations)
  })

  test('exported tables are read-only copies', () => {
    const mod = load()
    expect(Object.isFrozen(mod.INGESTER_SUBLABEL_FOLDER_MAP)).toBe(true)
    expect(Object.isFrozen(mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_)).toBe(true)
    Object.keys(mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_).forEach((key) => {
      expect(
        Object.isFrozen(mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_[key])
      ).toBe(true)
    })
    expect(Object.isFrozen(mod.DOMAIN_DEFAULT_SUBLABEL_)).toBe(true)
  })
})
