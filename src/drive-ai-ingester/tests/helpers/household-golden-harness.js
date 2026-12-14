/**
 * Harness for the household golden-snapshot regression oracle (issue #730).
 *
 * `captureHouseholdGolden(mod, inputs)` drives the public surface of either
 * `code.gs` or `src/index.js` with the frozen fixture inputs and returns the
 * observed prompt, derived tables, note paths and resolved destinations. The
 * test compares the result with the committed fixture JSON; it never rewrites
 * the fixture (no `toMatchSnapshot()`), so `jest -u` cannot move the oracle.
 *
 * All inputs are synthetic. No network access: `UrlFetchApp` is a mock that
 * records the request and returns a canned Gemini response.
 */

function capturePrompt(mod, inputs) {
  const calls = []
  const UrlFetchApp = {
    fetch: (url, options) => {
      calls.push({ url, options })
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
  const Utilities = {
    sleep: () => {
      throw new Error('Utilities.sleep must not be called by the harness')
    },
  }
  const config = {
    canonicalDomains: inputs.canonicalDomains,
    geminiModels: ['fixture-model'],
    geminiApiKey: 'FIXTURE_KEY',
  }
  const result = mod.analyzeDocumentWithAi(
    inputs.prompt.fileName,
    inputs.prompt.fileText,
    config,
    { UrlFetchApp, Utilities, folderPath: inputs.prompt.folderPath }
  )
  if (calls.length !== 1) {
    throw new Error('Expected exactly one UrlFetchApp.fetch call')
  }
  if (!result || result.ok !== true) {
    throw new Error('Mock Gemini response was not parsed')
  }
  const payload = JSON.parse(calls[0].options.payload)
  const parts = payload.contents[0].parts
  if (parts.length !== 1) {
    throw new Error('Expected a text-only prompt payload')
  }
  return parts[0].text
}

function makeFakeDrive() {
  const folder = (path) => ({
    getId: () => path,
    getFoldersByName: (name) => {
      let consumed = false
      return {
        hasNext: () => !consumed,
        next: () => {
          consumed = true
          return folder(path + '/' + name)
        },
      }
    },
  })
  return { getRootFolder: () => folder('ROOT') }
}

function resolveDestination(mod, canonicalDomains, domain, subLabel) {
  const config = { canonicalDomains, customSublabelFolderMap: {} }
  const metadata = { canonicalDomain: domain, subLabel }
  const targetDomain = mod.resolveTargetDomainForFiling_(metadata, config, '')
  return {
    domain,
    subLabel,
    targetDomain,
    subfolder: mod.resolveIngesterSubfolderName(domain, subLabel, config),
    destinationId: mod.findAutoFileDestinationId_(
      metadata,
      '',
      config,
      makeFakeDrive()
    ),
  }
}

function captureHouseholdGolden(mod, inputs) {
  const { canonicalDomains } = inputs
  const config = { canonicalDomains, customSublabelFolderMap: {} }

  const subfolderDefaults = {}
  for (const domain of inputs.subfolderDefaultDomains) {
    subfolderDefaults[domain] = mod.resolveIngesterSubfolderName(
      domain,
      '',
      config
    )
  }

  const notePaths = {}
  for (const domain of canonicalDomains) {
    notePaths[domain] = {}
    for (const mode of inputs.noteModes) {
      notePaths[domain][mode] = mod.getNotePathForDomain(
        domain,
        '',
        inputs.noteDate,
        mode
      )
    }
  }

  return {
    prompt: capturePrompt(mod, inputs),
    tables: {
      INGESTER_SUBLABEL_FOLDER_MAP: mod.INGESTER_SUBLABEL_FOLDER_MAP,
      DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_:
        mod.DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_,
      DOMAIN_DEFAULT_SUBLABEL_: mod.DOMAIN_DEFAULT_SUBLABEL_,
    },
    subfolderDefaults,
    notePaths,
    destinations: inputs.destinationPairs.map(([domain, subLabel]) =>
      resolveDestination(mod, canonicalDomains, domain, subLabel)
    ),
  }
}

module.exports = { captureHouseholdGolden }
