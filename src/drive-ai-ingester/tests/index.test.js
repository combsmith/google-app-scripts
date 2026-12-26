const {
  sanitizeDriveSegment,
  setDriveApiPropertiesSafe_,
  getFolderPathForFile,
  isExcludedDriveFile,
  isFileDirectlyInConfiguredInbox_,
  extractFileContentText,
  buildGeminiInlinePart_,
  analyzeDocumentWithAi,
  applyDualLayerTagsToDriveFile,
  resolveIngesterSubfolderName,
  formatInboxCanonicalFilename,
  autoFileInboxItem,
  extractJsonSubstring,
  parseRetryDelayMs,
  getNotePathForDomain,
  formatDriveIngestionEntry,
  getReconciliationTables_,
} = require('../src/index')

const MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }

function makeResponse(code, text, headers) {
  return {
    getResponseCode: () => code,
    getContentText: () => text,
    getHeaders: () => headers || {},
  }
}

function geminiBody(text) {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  })
}

describe('extractFileContentText', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
  afterEach(() => jest.restoreAllMocks())

  test('reads Google Doc body truncated to 3000 chars', () => {
    const file = {
      getMimeType: () => 'gdoc',
      getId: () => 'id1',
      getName: () => 'n',
    }
    const DocumentApp = {
      openById: () => ({
        getBody: () => ({ getText: () => 'a'.repeat(5000) }),
      }),
    }
    expect(
      extractFileContentText(file, { DocumentApp, MimeType })
    ).toHaveLength(3000)
  })

  test('reads plain text blob', () => {
    const file = {
      getMimeType: () => 'text/plain',
      getBlob: () => ({ getDataAsString: () => 'hello' }),
      getName: () => 'n',
    }
    expect(extractFileContentText(file, { MimeType })).toBe('hello')
  })

  test('falls back to file name for other types', () => {
    const file = { getMimeType: () => 'pdf', getName: () => 'a.pdf' }
    expect(extractFileContentText(file, { MimeType })).toBe('a.pdf')
  })

  test('falls back to file name on error', () => {
    const file = {
      getMimeType: () => {
        throw new Error('boom')
      },
      getName: () => 'a.pdf',
    }
    expect(extractFileContentText(file, { MimeType })).toBe('a.pdf')
    expect(console.warn).toHaveBeenCalled()
  })
})

describe('analyzeDocumentWithAi', () => {
  const config = { canonicalDomains: ['01_Household'], geminiApiKey: 'k' }
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  test('returns parsed metadata on first success using gemini-2.5-flash', () => {
    const UrlFetchApp = {
      fetch: jest
        .fn()
        .mockReturnValue(
          makeResponse(200, geminiBody('```json\n{"title":"T"}\n```'))
        ),
    }
    const res = analyzeDocumentWithAi('f', 't', config, {
      UrlFetchApp,
      Utilities: { sleep: jest.fn() },
    })
    expect(res).toEqual({ title: 'T' })
    expect(UrlFetchApp.fetch).toHaveBeenCalledTimes(1)
    expect(UrlFetchApp.fetch).toHaveBeenCalledWith(
      expect.stringContaining('gemini-2.5-flash:generateContent'),
      expect.any(Object)
    )
  })

  test('falls back to secondary model if first model fails', () => {
    const fetch = jest
      .fn()
      .mockReturnValueOnce(makeResponse(500, 'Internal Server Error'))
      .mockReturnValueOnce(
        makeResponse(200, geminiBody('```json\n{"title":"Fallback"}\n```'))
      )
    const res = analyzeDocumentWithAi('f', 't', config, {
      UrlFetchApp: { fetch },
      Utilities: { sleep: jest.fn() },
    })
    expect(res).toEqual({ title: 'Fallback' })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('gemini-2.5-flash:generateContent'),
      expect.any(Object)
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('gemini-2.5-flash-lite:generateContent'),
      expect.any(Object)
    )
  })

  test('sleeps on 429, handles exceptions and bad bodies across all production models, then returns null', () => {
    const sleep = jest.fn()
    const fetch = jest
      .fn()
      .mockReturnValueOnce(makeResponse(429, '', { 'Retry-After': '2' }))
      .mockImplementationOnce(() => {
        throw new Error('net')
      })
    const res = analyzeDocumentWithAi('f', 't', config, {
      UrlFetchApp: { fetch },
      Utilities: { sleep },
    })
    expect(res).toBeNull()
    expect(sleep).toHaveBeenCalledWith(2000)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('gemini-2.5-flash:generateContent'),
      expect.any(Object)
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('gemini-2.5-flash-lite:generateContent'),
      expect.any(Object)
    )
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('gemma-4-31b-it:generateContent'),
      expect.any(Object)
    )
    // Retired models are never called.
    expect(JSON.stringify(fetch.mock.calls)).not.toMatch(/gemini-(1\.5|2\.0)/)
  })

  test('returns null when a model answers without JSON', () => {
    const fetch = jest
      .fn()
      .mockReturnValue(makeResponse(200, geminiBody('no json here')))
    expect(
      analyzeDocumentWithAi('f', 't', config, {
        UrlFetchApp: { fetch },
        Utilities: { sleep: jest.fn() },
      })
    ).toBeNull()
  })

  test('attaches inlineData for PDFs and images <= 15MB and passes folderPath in prompt', () => {
    const fetch = jest.fn(() =>
      makeResponse(200, geminiBody('{"canonicalDomain":"02_Finance_Legal"}'))
    )
    const pdfFile = {
      getName: () => 'scan.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 100,
      getBlob: () => ({ getBytes: () => [1, 2, 3] }),
    }
    const res = analyzeDocumentWithAi(
      'scan.pdf',
      'scan.pdf',
      {
        canonicalDomains: ['02_Finance_Legal'],
        geminiApiKey: 'k',
        geminiModels: ['gemini-2.5-flash'],
      },
      {
        UrlFetchApp: { fetch },
        Utilities: { sleep: jest.fn(), base64Encode: () => 'AQID' },
        file: pdfFile,
        folderPath: '00_Inbox',
      }
    )
    expect(res).toEqual({ canonicalDomain: '02_Finance_Legal' })
    const sentBody = JSON.parse(fetch.mock.calls[0][1].payload)
    expect(sentBody.contents[0].parts[0].text).toContain(
      'FOLDER PATH: 00_Inbox'
    )
    expect(sentBody.contents[0].parts[1]).toEqual({
      inlineData: { mimeType: 'application/pdf', data: 'AQID' },
    })
  })

  test('handles 200 response with missing candidates', () => {
    const fetch = jest
      .fn()
      .mockReturnValue(makeResponse(200, JSON.stringify({})))
    const res = analyzeDocumentWithAi('f', 't', config, {
      UrlFetchApp: { fetch },
      Utilities: { sleep: jest.fn() },
    })
    expect(res).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  test('returns null when config has invalid domain profile', () => {
    const errorSpy = jest.spyOn(console, 'error')
    const invalidConfig = {
      canonicalDomains: ['01_Household'],
      geminiApiKey: 'k',
      domainProfile: 'invalid-profile-name',
      domainProfileInvalid: true,
    }
    const res = analyzeDocumentWithAi('f', 't', invalidConfig, {
      UrlFetchApp: { fetch: jest.fn() },
      Utilities: { sleep: jest.fn() },
    })
    expect(res).toBeNull()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[analyzeDocumentWithAi]')
    )
  })

  test('returns null when config is null', () => {
    const errorSpy = jest.spyOn(console, 'error')
    const res = analyzeDocumentWithAi('f', 't', null, {
      UrlFetchApp: { fetch: jest.fn() },
      Utilities: { sleep: jest.fn() },
    })
    expect(res).toBeNull()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[analyzeDocumentWithAi]')
    )
  })
})

describe('applyDualLayerTagsToDriveFile', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  const Utilities = { formatDate: () => '2026-01-01T00:00:00Z' }
  const meta = {
    canonicalDomain: '01_Household',
    subLabel: 'Household/Property',
    docDate: '2026-01-01',
    tags: ['a', 'b'],
    people: ['P', 'Acme, Inc.'],
    organization: ['Org, LLC'],
  }

  function makeFile(over) {
    return Object.assign(
      {
        getDescription: () => 'old',
        setDescription: jest.fn(),
        getName: () => 'n',
        getMimeType: () => 'text/plain',
        getId: () => 'id',
        getLastUpdated: () => new Date(),
      },
      over
    )
  }

  test('sets AI_INDEXED:v2 description and Drive properties without mutating Google Doc body', () => {
    const body = { getText: () => 'text', insertParagraph: jest.fn() }
    const openById = jest.fn(() => ({ getBody: () => body }))
    const DocumentApp = { openById }
    const update = jest.fn()
    const metaWithOrig = Object.assign({}, meta, { originalName: 'raw.pdf' })
    const file = makeFile({ getMimeType: () => 'gdoc' })
    expect(
      applyDualLayerTagsToDriveFile(file, metaWithOrig, {
        DocumentApp,
        MimeType,
        Utilities,
        Drive: { Files: { update } },
      })
    ).toBe(true)
    expect(file.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('old\n\n[AI_INDEXED] [AI_INDEXED:v2]')
    )
    expect(file.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('Org: Org, LLC')
    )
    expect(update).toHaveBeenCalledWith(
      {
        properties: {
          ai_indexed: 'v2',
          ai_domain: '01_Household',
          ai_sublabel: 'Household/Property',
          ai_org: 'Org, LLC',
          ai_doc_date: '2026-01-01',
          ai_orig_name: 'raw.pdf',
        },
      },
      'id',
      null,
      { supportsAllDrives: true }
    )
    expect(openById).not.toHaveBeenCalled()
    expect(body.insertParagraph).not.toHaveBeenCalled()
  })

  test('uses empty description and skips existing [AI_INDEXED] marker', () => {
    const file = makeFile({
      getDescription: () => '[AI_INDEXED] already',
      getMimeType: () => 'gdoc',
    })
    expect(
      applyDualLayerTagsToDriveFile(file, {}, { MimeType, Utilities })
    ).toBe(true)
    expect(file.setDescription).not.toHaveBeenCalled()

    const f2 = makeFile({ getDescription: () => null })
    applyDualLayerTagsToDriveFile(f2, meta, { MimeType, Utilities: {} })
    expect(f2.setDescription).toHaveBeenCalledWith(
      expect.stringMatching(/^\[AI_INDEXED\] \[AI_INDEXED:v2\]/)
    )
  })

  test('handles non-array metadata tags, people, and organization gracefully', () => {
    const body = { getText: () => 'text', insertParagraph: jest.fn() }
    const openById = jest.fn(() => ({ getBody: () => body }))
    const file = makeFile({ getMimeType: () => 'gdoc', getId: undefined })
    const nonArrayMeta = {
      canonicalDomain: '01_Household',
      subLabel: 'x',
      tags: 'not-an-array',
      people: 'not-an-array',
      organization: 'not-an-array',
    }
    expect(
      applyDualLayerTagsToDriveFile(file, nonArrayMeta, {
        DocumentApp: { openById },
        MimeType,
        Utilities,
      })
    ).toBe(true)
    expect(file.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('Domain: 01_Household')
    )
    expect(openById).not.toHaveBeenCalled()
    expect(body.insertParagraph).not.toHaveBeenCalled()
  })

  test('returns false when layer 1 fails', () => {
    const file = makeFile({
      setDescription: () => {
        throw new Error('x')
      },
    })
    expect(
      applyDualLayerTagsToDriveFile(file, meta, { MimeType, Utilities })
    ).toBe(false)
  })

  test('does not depend on DocumentApp being available', () => {
    const DocumentApp = {
      openById: () => {
        throw new Error('x')
      },
    }
    const file = makeFile({ getMimeType: () => 'gdoc' })
    expect(
      applyDualLayerTagsToDriveFile(file, meta, {
        DocumentApp,
        MimeType,
        Utilities,
      })
    ).toBe(true)
  })
})

describe('extractJsonSubstring', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
  afterEach(() => jest.restoreAllMocks())

  test('handles empty, invalid, and valid input', () => {
    expect(extractJsonSubstring('')).toBeNull()
    expect(extractJsonSubstring('nothing')).toBeNull()
    expect(extractJsonSubstring('{bad}')).toBeNull()
    expect(extractJsonSubstring('x {"a":1} y')).toEqual({ a: 1 })
  })
})

describe('parseRetryDelayMs', () => {
  test('parses, caps, and defaults', () => {
    expect(
      parseRetryDelayMs(makeResponse(429, '', { 'Retry-After': '3' }))
    ).toBe(3000)
    expect(
      parseRetryDelayMs(makeResponse(429, '', { 'retry-after': '999' }))
    ).toBe(30000)
    expect(
      parseRetryDelayMs(makeResponse(429, '', { 'Retry-After': 'x' }))
    ).toBe(5000)
    expect(parseRetryDelayMs(makeResponse(429, ''))).toBe(5000)
    expect(parseRetryDelayMs(undefined)).toBe(5000)
  })
})

describe('getNotePathForDomain', () => {
  test('maps known and unknown domains and supports quarterly sharding', () => {
    expect(getNotePathForDomain('03_Vehicles')).toBe('03_Vehicles/index.md')
    expect(
      getNotePathForDomain(
        '02_Finance_Legal',
        'Finance/Taxes',
        '2026-10-15',
        'quarterly'
      )
    ).toBe('02_Finance_Legal/activity/2026-Q4.md')
    expect(
      getNotePathForDomain('02_Finance_Legal', '', 'bad-date', 'quarterly')
    ).toBe('02_Finance_Legal/index.md')
    expect(
      getNotePathForDomain('02_Finance_Legal', '', '2026-13-01', 'quarterly')
    ).toBe('02_Finance_Legal/index.md')
    expect(
      getNotePathForDomain('02_Finance_Legal', '', '2026-00-05', 'quarterly')
    ).toBe('02_Finance_Legal/index.md')
    expect(getNotePathForDomain('nope')).toBeNull()
  })
})

describe('formatDriveIngestionEntry', () => {
  test('formats full entry with account email', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      'T',
      'http://u',
      ' sum ',
      ['a', 'b'],
      ['P'],
      'me@x'
    )
    expect(out).toContain('[T](http://u)')
    expect(out).toContain('- **Account**: me@x')
    expect(out).toContain('**People**: P')
    expect(out).toContain('`a`, `b`')
    expect(out).toContain('> sum')
  })

  test('omits Account line when accountEmail is null or empty', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      'T',
      'http://u',
      ' sum ',
      ['a'],
      ['P'],
      null
    )
    expect(out).not.toContain('Account')
  })

  test('omits empty sections', () => {
    const out = formatDriveIngestionEntry('d', 'T', 'u', '', [], null, 'me')
    expect(out).not.toContain('People')
    expect(out).not.toContain('Tags')
    expect(out).not.toContain('Summary')
  })

  test('escapes square brackets and backslashes in document title', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      '[Draft\\Test] Spec [Q1]',
      'http://u',
      ' sum ',
      ['a'],
      ['P'],
      'me@x'
    )
    expect(out).toContain('\\[Draft\\\\Test\\] Spec \\[Q1\\]')
    expect(out).toContain('[\\[Draft\\\\Test\\] Spec \\[Q1\\]](http://u)')
  })

  test('handles non-array peopleList and tagsList gracefully', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      'T',
      'http://u',
      ' sum ',
      'not-an-array',
      'not-an-array',
      null
    )
    expect(out).not.toContain('People')
    expect(out).not.toContain('Tags')
    expect(out).toContain('[T](http://u)')
  })

  test('handles null or undefined title gracefully', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      null,
      'http://u',
      ' sum ',
      [],
      [],
      null
    )
    expect(out).toContain('[](http://u)')
  })

  test('formats multi-line summary with blockquote marker on every line', () => {
    const out = formatDriveIngestionEntry(
      '2026-01-01',
      'Doc Title',
      'http://u',
      'Line 1\nLine 2\r\nLine 3',
      [],
      [],
      null
    )
    expect(out).toContain(
      '- **Summary**:\n  > Line 1\n  > Line 2\n  > Line 3\n'
    )
  })
})

describe('config and gitHubSync validation', () => {
  const { getDriveIngesterConfig } = require('../config.gs')
  const {
    appendMarkdownEntryToGitHubRepo,
    executeGitHubCommit,
  } = require('../gitHubSync.gs')

  beforeEach(() => {
    global.getDriveIngesterConfig = getDriveIngesterConfig
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  test('getDriveIngesterConfig parses defaults, GEMINI_MODELS, CUSTOM_SUBLABEL_FOLDER_MAP, and EXCLUDED_DRIVE_FOLDERS', () => {
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (k === 'GEMINI_MODELS') return 'gemini-2.5-flash, gemma-4-31b-it'
          if (k === 'CUSTOM_SUBLABEL_FOLDER_MAP')
            return '{"Tech/Alerts":"System_Archives"}'
          if (k === 'EXCLUDED_DRIVE_FOLDERS') return 'Device_Backups, Tasker'
          return null
        },
      }),
    }
    const config = getDriveIngesterConfig()
    expect(config.githubRepoOwner).toBe('')
    expect(config.githubRepoName).toBe('')
    expect(config.githubToken).toBe('')
    expect(config.inboxFolderName).toBe('00_Inbox')
    expect(config.noteLogSharding).toBe('quarterly')
    expect(config.geminiModels).toEqual(['gemini-2.5-flash', 'gemma-4-31b-it'])
    expect(config.customSublabelFolderMap).toEqual({
      'Tech/Alerts': 'System_Archives',
    })
    expect(config.excludedFolders).toEqual(['Device_Backups', 'Tasker'])

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) =>
          k === 'CUSTOM_SUBLABEL_FOLDER_MAP' ? '{bad-json' : null,
      }),
    }
    const configDefaults = getDriveIngesterConfig()
    expect(configDefaults.customSublabelFolderMap).toEqual({})
    expect(console.warn).toHaveBeenCalled()
  })

  test('gitHubSync initializes 404 quarterly shards with 3-layer header and inserts into </details>', () => {
    const { insertEntryIntoLogSection } = require('../gitHubSync.gs')
    expect(insertEntryIntoLogSection('', '')).toBe('')
    expect(insertEntryIntoLogSection('', 'entry')).toBe('entry')
    expect(insertEntryIntoLogSection('body', '')).toBe('body')
    const merged = insertEntryIntoLogSection(
      '# Doc\n## 3. Ingested Activity Logs\n<details open><summary><b>Activity Logs</b></summary>\n</details>\n',
      '### 2026-10-01 — Item'
    )
    expect(merged).toContain('### 2026-10-01 — Item\n</details>')
    expect(
      insertEntryIntoLogSection('# Plain <details></details>', '### Entry')
    ).toBe('# Plain <details></details>\n### Entry')

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (k === 'GITHUB_PAT') return 'tok'
          if (k === 'GITHUB_REPO_OWNER') return 'owner'
          if (k === 'GITHUB_REPO_NAME') return 'repo'
          return null
        },
      }),
    }
    global.Utilities = {
      formatDate: () => '2026-10-01',
      base64Encode: (b) => Buffer.from(b).toString('base64'),
      base64Decode: (s) => Buffer.from(s, 'base64'),
      newBlob: (v) => ({
        getBytes: () => Buffer.from(String(v)),
        getDataAsString: () => Buffer.from(v).toString('utf8'),
      }),
    }
    global.UrlFetchApp = {
      fetch: jest
        .fn()
        .mockReturnValueOnce(makeResponse(404, 'Not found'))
        .mockReturnValueOnce(makeResponse(201, '{}')),
    }
    const ok = appendMarkdownEntryToGitHubRepo(
      '02_Finance_Legal/activity/2026-Q4.md',
      '### 2026-10-01 — [Test](http://u)',
      'feat: add test'
    )
    expect(ok).toBe(true)
    const putPayload = JSON.parse(
      global.UrlFetchApp.fetch.mock.calls[1][1].payload
    )
    const decoded = Buffer.from(putPayload.content, 'base64').toString('utf8')
    expect(decoded).toContain('02_Finance_Legal — 2026-Q4')
    expect(decoded).toContain('## 3. Ingested Activity Logs')
    expect(decoded).toContain('### 2026-10-01 — [Test](http://u)')
  })

  test('appendMarkdownEntryToGitHubRepo returns false when destination repo coordinates are missing', () => {
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (key) => {
          if (key === 'GITHUB_PAT') return 'token'
          return null
        },
      }),
    }
    const result = appendMarkdownEntryToGitHubRepo(
      'path.md',
      'entry',
      'message'
    )
    expect(result).toBe(false)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('GitHub sync configuration incomplete')
    )
  })

  test('executeGitHubCommit returns false when repo coordinates are missing', () => {
    const result = executeGitHubCommit('path.md', 'entry', 'msg', {
      githubToken: 'tok',
      githubRepoOwner: '',
      githubRepoName: '',
    })
    expect(result).toBe(false)
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Missing repository owner or repository name')
    )
  })
})

describe('processDriveFilesWithAiIngester runner & functional validation', () => {
  const {
    processDriveFilesWithAiIngester,
    setupFifteenMinuteDriveTrigger,
    stopAllDriveTriggers,
  } = require('../code.gs')

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: jest.fn(() => '2026-10-13'),
    }
  })
  afterEach(() => jest.restoreAllMocks())

  test('aborts early when geminiApiKey is missing', () => {
    global.getDriveIngesterConfig = () => ({ geminiApiKey: '' })
    processDriveFilesWithAiIngester()
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('GEMINI_API_KEY ScriptProperty is missing')
    )
  })

  test('skips run if script lock cannot be acquired', () => {
    global.getDriveIngesterConfig = () => ({ geminiApiKey: 'key' })
    global.LockService = {
      getScriptLock: () => ({
        tryLock: () => false,
      }),
    }
    processDriveFilesWithAiIngester()
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('Another ingestion run is in progress')
    )
  })

  test('runs file search, processes unindexed doc, persists continuation token, and isolates errors', () => {
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'test-key',
      githubToken: '',
      canonicalDomains: ['01_Household'],
    })
    const releaseLock = jest.fn()
    global.LockService = {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock,
      }),
    }
    const setProperty = jest.fn()
    const deleteProperty = jest.fn()
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) =>
          k === 'DRIVE_INGESTER_CONTINUATION_TOKEN' ? null : null,
        setProperty,
        deleteProperty,
      }),
    }

    const docBody = {
      getText: () => 'Test document body',
      insertParagraph: jest.fn(),
    }
    global.DocumentApp = {
      openById: () => ({ getBody: () => docBody }),
    }
    global.MimeType = {
      GOOGLE_DOCS: 'application/vnd.google-apps.document',
      PLAIN_TEXT: 'text/plain',
    }
    global.UrlFetchApp = {
      fetch: () =>
        makeResponse(
          200,
          geminiBody(
            JSON.stringify({
              canonicalDomain: '01_Household',
              subLabel: 'General',
              title: 'My Doc',
              tags: ['home'],
              people: ['Jane Doe'],
              summary: 'Summary line 1\nSummary line 2',
            })
          )
        ),
    }

    const iter = (items) => {
      let i = 0
      return { hasNext: () => i < items.length, next: () => items[i++] }
    }
    const folder = (id, name, parents) => ({
      getId: () => id,
      getName: () => name,
      getParents: () => iter(parents || []),
    })
    const householdRoot = folder('f-root', '01_Household', [])
    const householdSub = folder('f-sub', 'Primary_House', [householdRoot])
    const personalFolder = folder('f-personal', 'Personal Notes', [])

    const testFile = {
      getName: () => 'My Test Doc',
      getDescription: () => '',
      setDescription: jest.fn(),
      getMimeType: () => 'application/vnd.google-apps.document',
      getId: () => 'doc123',
      getLastUpdated: () => new Date(),
      getUrl: () => 'https://drive.google.com/file/d/doc123',
      getParents: () => iter([householdSub]),
    }

    const outOfTreeFile = Object.assign({}, testFile, {
      getName: () => 'Shared Coaching Notes',
      setDescription: jest.fn(),
      getId: () => 'doc999',
      getParents: () => iter([personalFolder]),
    })

    const errorFile = {
      getName: () => 'Corrupt Doc',
      getDescription: () => {
        throw new Error('Corrupt metadata')
      },
    }

    let filesList = [errorFile, outOfTreeFile, testFile]
    let index = 0
    const mockIterator = {
      hasNext: () => index < filesList.length,
      next: () => filesList[index++],
      getContinuationToken: () => 'cursor_token_123',
    }

    global.DriveApp = {
      searchFiles: jest.fn(() => mockIterator),
      continueFileIterator: jest.fn(),
    }

    processDriveFilesWithAiIngester()

    expect(global.DriveApp.searchFiles).toHaveBeenCalledWith(
      expect.stringContaining("'me' in owners")
    )
    expect(testFile.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('[AI_INDEXED]')
    )
    // Documents outside the canonical folder tree are never tagged or summarized.
    expect(outOfTreeFile.setDescription).not.toHaveBeenCalled()
    // Document bodies are never edited.
    expect(docBody.insertParagraph).not.toHaveBeenCalled()
    expect(deleteProperty).toHaveBeenCalledWith(
      'DRIVE_INGESTER_CONTINUATION_TOKEN'
    )
    expect(releaseLock).toHaveBeenCalled()
  })

  test('resumes iterator when continuation token is present and saves token when files remain', () => {
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'test-key',
      githubToken: '',
      canonicalDomains: ['01_Household'],
    })
    const releaseLock = jest.fn()
    global.LockService = {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock,
      }),
    }
    const setProperty = jest.fn()
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) =>
          k === 'DRIVE_INGESTER_CONTINUATION_TOKEN' ? 'existing_cursor' : null,
        setProperty,
        deleteProperty: jest.fn(),
      }),
    }
    global.DocumentApp = {
      openById: () => ({
        getBody: () => ({ getText: () => '', insertParagraph: jest.fn() }),
      }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    global.UrlFetchApp = { fetch: jest.fn() }

    const mockIterator = {
      hasNext: jest.fn().mockReturnValue(true),
      next: jest.fn().mockReturnValue({
        getName: () => 'Already Indexed',
        getDescription: () => '[AI_INDEXED] tags',
        getMimeType: () => 'gdoc',
      }),
      getContinuationToken: () => 'next_cursor_token',
    }

    global.DriveApp = {
      continueFileIterator: jest.fn(() => mockIterator),
      searchFiles: jest.fn(),
    }

    processDriveFilesWithAiIngester()

    expect(global.DriveApp.continueFileIterator).toHaveBeenCalledWith(
      'existing_cursor'
    )
    expect(setProperty).toHaveBeenCalledWith(
      'DRIVE_INGESTER_CONTINUATION_TOKEN',
      'next_cursor_token'
    )
    expect(releaseLock).toHaveBeenCalled()
  })

  test('setupFifteenMinuteDriveTrigger and stopAllDriveTriggers manage triggers', () => {
    const deleteTrigger = jest.fn()
    const matchingTrigger = {
      getHandlerFunction: () => 'processDriveFilesWithAiIngester',
    }
    const otherTrigger = {
      getHandlerFunction: () => 'otherFunction',
    }
    const create = jest.fn()
    const everyMinutes = jest.fn(() => ({ create }))
    const timeBased = jest.fn(() => ({ everyMinutes }))
    const newTrigger = jest.fn(() => ({ timeBased }))

    global.ScriptApp = {
      getProjectTriggers: () => [matchingTrigger, otherTrigger],
      deleteTrigger,
      newTrigger,
    }

    stopAllDriveTriggers()
    expect(deleteTrigger).toHaveBeenCalledWith(matchingTrigger)
    expect(deleteTrigger).not.toHaveBeenCalledWith(otherTrigger)

    setupFifteenMinuteDriveTrigger()
    expect(newTrigger).toHaveBeenCalledWith('processDriveFilesWithAiIngester')
    expect(everyMinutes).toHaveBeenCalledWith(15)
    expect(create).toHaveBeenCalled()
  })
})

describe('v2 ingester helpers: sanitization, Drive properties, inline binary, folder exclusion, & 00_Inbox auto-filing', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  test('sanitizeDriveSegment removes reserved chars and truncates cleanly', () => {
    expect(sanitizeDriveSegment(null)).toBe('')
    expect(sanitizeDriveSegment('  $100 / Invoice: "Q4"?  ')).toBe(
      '100 Invoice Q4'
    )
    expect(
      sanitizeDriveSegment('Alpha Beta Gamma Delta Epsilon Zeta Eta', 24)
    ).toBe('Alpha Beta Gamma Delta')
    expect(sanitizeDriveSegment('Superlongtokenwithoutspaces', 10)).toBe(
      'Superlongt'
    )
  })

  test('setDriveApiPropertiesSafe_ truncates by code point without throwing on emoji', () => {
    const update = jest.fn()
    expect(
      setDriveApiPropertiesSafe_(
        'f1',
        { k: '\u{1F600}'.repeat(40) },
        { Drive: { Files: { update } } }
      )
    ).toBe(true)
    const v = update.mock.calls[0][0].properties.k
    expect(Buffer.byteLength('k' + v, 'utf8')).toBeLessThanOrEqual(120)
    expect(Array.from(v).every((c) => c === '\u{1F600}')).toBe(true)
  })

  test('setDriveApiPropertiesSafe_ enforces UTF-8 limits and catches errors', () => {
    expect(setDriveApiPropertiesSafe_('', { a: '1' })).toBe(false)
    expect(
      setDriveApiPropertiesSafe_(
        'f1',
        { '': '1', blank: '' },
        {
          Drive: { Files: { update: jest.fn() } },
        }
      )
    ).toBe(false)

    const update = jest.fn()
    expect(
      setDriveApiPropertiesSafe_(
        'f1',
        { k: 'é'.repeat(80) },
        { Drive: { Files: { update } } }
      )
    ).toBe(true)
    expect(
      Buffer.byteLength('k' + update.mock.calls[0][0].properties.k, 'utf8')
    ).toBeLessThanOrEqual(120)

    expect(
      setDriveApiPropertiesSafe_(
        'f2',
        { k: 'v' },
        {
          Drive: {
            Files: {
              update: () => {
                throw new Error('api error')
              },
            },
          },
        }
      )
    ).toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  test('getFolderPathForFile and isExcludedDriveFile walk ancestors and skip excluded subtrees', () => {
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }
    const myDrive = { getName: () => 'My Drive', getParents: () => mkIter([]) }
    const domain = {
      getName: () => '05_Tech_Infrastructure',
      getParents: () => mkIter([myDrive]),
    }
    const backup = {
      getName: () => 'Device_Backups',
      getParents: () => mkIter([domain]),
    }
    const f = { getParents: () => mkIter([backup]) }
    expect(getFolderPathForFile(f)).toEqual([
      '05_Tech_Infrastructure',
      'Device_Backups',
    ])
    expect(isExcludedDriveFile(f, {})).toBe(true)
    expect(
      isExcludedDriveFile(
        { getParents: () => mkIter([{ getName: () => '00_Inbox' }]) },
        { excludedFolders: ['System_Archives'] }
      )
    ).toBe(false)
  })

  test('buildGeminiInlinePart_ validates mime, <=15MB threshold, empty blobs, and errors', () => {
    const utils = { base64Encode: () => 'AQID' }
    expect(buildGeminiInlinePart_(null, { Utilities: utils })).toBeNull()
    expect(
      buildGeminiInlinePart_(
        { getMimeType: () => 'application/pdf' },
        { Utilities: {} }
      )
    ).toBeNull()
    expect(
      buildGeminiInlinePart_(
        { getMimeType: () => 'text/plain' },
        { Utilities: utils }
      )
    ).toBeNull()
    expect(
      buildGeminiInlinePart_(
        {
          getMimeType: () => 'image/png',
          getSize: () => 20 * 1024 * 1024,
        },
        { Utilities: utils }
      )
    ).toBeNull()
    expect(
      buildGeminiInlinePart_(
        {
          getMimeType: () => 'application/pdf',
          getBlob: () => ({ getBytes: () => [] }),
        },
        { Utilities: utils }
      )
    ).toBeNull()
    expect(
      buildGeminiInlinePart_(
        {
          getName: () => 'bad.pdf',
          getMimeType: () => 'application/pdf',
          getSize: () => 100,
          getBlob: () => {
            throw new Error('blob err')
          },
        },
        { Utilities: utils }
      )
    ).toBeNull()
    expect(console.warn).toHaveBeenCalled()
  })

  test('resolveIngesterSubfolderName & formatInboxCanonicalFilename cover custom overrides, evergreen docs, and dated records', () => {
    const cfg = {
      customSublabelFolderMap: {
        'Tech/Alerts': 'System_Archives',
        'Family/School/*': 'Kids_Students',
      },
    }
    expect(
      resolveIngesterSubfolderName('05_Tech_Infrastructure', 'Tech/Alerts', cfg)
    ).toBe('System_Archives')
    expect(
      resolveIngesterSubfolderName(
        '04_Family_Health',
        'Family/School/Jordan',
        cfg
      )
    ).toBe('Kids_Students')
    expect(
      resolveIngesterSubfolderName('02_Finance_Legal', 'Finance/Taxes', cfg)
    ).toBe('Taxes')
    expect(resolveIngesterSubfolderName('06_Work_Career')).toBe('Career_Search')
    expect(resolveIngesterSubfolderName('99_Other')).toBe('Primary_House')

    expect(
      formatInboxCanonicalFilename(
        'Notes',
        'application/vnd.google-apps.document',
        { organization: ['Acme'], title: 'Emergency Plan' },
        new Date('2026-10-01T12:00:00Z'),
        {}
      )
    ).toBe('Acme \u2014 Emergency Plan')

    expect(
      formatInboxCanonicalFilename(
        '',
        'application/vnd.google-apps.document',
        { organization: 'Acme', title: 'Acme Handbook', docKind: 'evergreen' },
        null,
        {}
      )
    ).toBe('Acme Handbook')

    expect(
      formatInboxCanonicalFilename(
        'scan.pdf',
        'application/pdf',
        { docDate: '2026-10-02', organization: ['City Water'], title: 'Bill' },
        new Date('2026-10-03T12:00:00Z'),
        {}
      )
    ).toBe('2026-10-02 - City Water - Bill.pdf')

    expect(
      formatInboxCanonicalFilename(
        'receipt.jpg',
        'image/jpeg',
        { title: 'Hardware Receipt' },
        new Date('2026-10-05T12:00:00Z'),
        { Utilities: { formatDate: () => '2026-10-05' } }
      )
    ).toBe('2026-10-05 - Household - Hardware Receipt.jpg')
  })

  test('resolveIngesterSubfolderName returns empty string when domain profile is invalid', () => {
    const errorSpy = jest.spyOn(console, 'error')
    const invalidConfig = {
      domainProfile: 'invalid-profile-name',
      domainProfileInvalid: true,
    }
    const result = resolveIngesterSubfolderName(
      '05_Tech_Infrastructure',
      'Tech/Alerts',
      invalidConfig
    )
    expect(result).toBe('')
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[resolveIngesterSubfolderName]')
    )
  })

  test('reconcileMetadataWithDirectDomain_ leaves metadata untouched when domain profile is invalid', () => {
    const metadata = { canonicalDomain: '02_Finance_Legal', subLabel: 'X/Y' }
    expect(
      require('../src/index.js').reconcileMetadataWithDirectDomain_(
        metadata,
        '06_Work_Career',
        { domainProfileInvalid: true, canonicalDomains: ['06_Work_Career'] }
      )
    ).toBe(metadata)
  })

  test('analyzeDocumentWithAi fails closed on an unknown profile even without the invalid flag', () => {
    const UrlFetchApp = { fetch: jest.fn() }
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const res = analyzeDocumentWithAi(
      'f',
      't',
      {
        geminiApiKey: 'k',
        domainProfile: 'no-such-profile',
        canonicalDomains: ['a'],
      },
      { UrlFetchApp, Utilities: { sleep: jest.fn() } }
    )
    expect(res).toBeNull()
    expect(UrlFetchApp.fetch).not.toHaveBeenCalled()
  })

  test('resolveIngesterSubfolderName returns empty string when domain profile is invalid even without subLabel', () => {
    const errorSpy = jest.spyOn(console, 'error')
    const invalidConfig = {
      domainProfileInvalid: true,
    }
    const result = resolveIngesterSubfolderName(
      '06_Work_Career',
      '',
      invalidConfig
    )
    expect(result).toBe('')
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[resolveIngesterSubfolderName]')
    )
  })

  test('autoFileInboxItem skips files outside 00_Inbox and renames/moves Inbox files with (v2) collision safety', () => {
    expect(autoFileInboxItem(null, {}, {}, {})).toEqual({
      moved: false,
      reason: 'missing-drive-or-file',
    })

    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }
    const notInboxFile = {
      getParents: () => mkIter([{ getName: () => 'Taxes' }]),
    }
    expect(autoFileInboxItem(notInboxFile, {}, {}, { DriveApp: {} })).toEqual({
      moved: false,
      reason: 'not-in-inbox',
    })

    const makeMockDir = (name, existingFiles = new Set()) => {
      const subs = new Map()
      return {
        getName: () => name,
        getFoldersByName: (n) => mkIter(subs.has(n) ? [subs.get(n)] : []),
        createFolder: (n) => {
          const child = makeMockDir(n)
          subs.set(n, child)
          return child
        },
        getFilesByName: (fn) =>
          mkIter(existingFiles.has(fn) ? [{ getName: () => fn }] : []),
      }
    }

    const rootDir = makeMockDir('Root')
    const taxesDir = makeMockDir(
      'Taxes',
      new Set([
        '2026-10-10 - IRS - Notice.pdf',
        '2026-10-10 - IRS - Notice (v2).pdf',
      ])
    )
    const finDir = rootDir.createFolder('02_Finance_Legal')
    finDir.getFoldersByName = (n) => mkIter(n === 'Taxes' ? [taxesDir] : [])

    const setName = jest.fn()
    const moveTo = jest.fn()
    const inboxFile = {
      getName: () => 'scan001.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName,
      moveTo,
    }
    const res = autoFileInboxItem(
      inboxFile,
      {
        canonicalDomain: '02_Finance_Legal',
        subLabel: 'Finance/Taxes',
        docDate: '2026-10-10',
        organization: ['IRS'],
        title: 'Notice',
      },
      {
        canonicalDomains: ['02_Finance_Legal'],
        driveRootFolderName: 'HouseDocs',
      },
      {
        DriveApp: {
          getRootFolder: () => ({
            getFoldersByName: () => mkIter([]),
            createFolder: () => rootDir,
          }),
        },
      }
    )
    expect(res).toEqual({
      moved: true,
      domain: '02_Finance_Legal',
      subfolder: 'Taxes',
      fileName: '2026-10-10 - IRS - Notice (v3).pdf',
    })
    expect(setName).toHaveBeenCalledWith('2026-10-10 - IRS - Notice (v3).pdf')
    expect(moveTo).toHaveBeenCalledWith(taxesDir)

    const noFilesDest = { getName: () => 'Primary_House' }
    const idFolder = {
      getName: () => '01_Household',
      getFoldersByName: () => mkIter([noFilesDest]),
      createFolder: () => noFilesDest,
    }
    const folderByIdRoot = {
      getFoldersByName: () => mkIter([idFolder]),
      createFolder: () => idFolder,
    }
    const inboxFile2 = {
      getName: () => 'plain.txt',
      getMimeType: () => 'text/plain',
      getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName: jest.fn(),
      moveTo: jest.fn(),
    }
    // #728: an off-list domain no longer falls back to 01_Household.
    expect(
      autoFileInboxItem(
        inboxFile2,
        { canonicalDomain: 'unknown', organization: ['Acme'], title: 'plain' },
        { driveRootFolderId: 'shared-root-id' },
        { DriveApp: { getFolderById: () => folderByIdRoot } }
      )
    ).toEqual({ moved: false, reason: 'invalid-domain' })
    expect(inboxFile2.moveTo).not.toHaveBeenCalled()
    const res2 = autoFileInboxItem(
      inboxFile2,
      {
        canonicalDomain: '01_Household',
        organization: ['Acme'],
        title: 'plain',
      },
      {
        driveRootFolderId: 'shared-root-id',
        canonicalDomains: ['01_Household'],
      },
      { DriveApp: { getFolderById: () => folderByIdRoot } }
    )
    expect(res2.moved).toBe(true)
    expect(res2.domain).toBe('01_Household')

    const cleanDest = makeMockDir('Primary_House')
    const inboxFile3 = {
      getName: () => 'unique.txt',
      getMimeType: () => 'text/plain',
      getLastUpdated: () => new Date('2026-10-11T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName: jest.fn(),
      moveTo: jest.fn(),
    }
    const res3 = autoFileInboxItem(
      inboxFile3,
      {
        canonicalDomain: '01_Household',
        organization: ['Acme'],
        title: 'Unique Note',
      },
      { canonicalDomains: ['01_Household'] },
      {
        DriveApp: {
          getRootFolder: () => ({
            getFoldersByName: () =>
              mkIter([
                {
                  getFoldersByName: () => mkIter([cleanDest]),
                  createFolder: () => cleanDest,
                },
              ]),
            createFolder: () => cleanDest,
          }),
        },
      }
    )
    expect(res3.fileName).toBe('2026-10-11 - Acme - Unique Note.txt')
  })

  test('shared gas-utils helpers cover edge punctuation, version cap fallback, and empty custom map', () => {
    const {
      sanitizeDriveSegment: sharedSanitize,
      nextVersionedDriveFilename,
      matchCustomSublabelFolderMap,
    } = require('../../gas-utils')

    expect(sharedSanitize(0)).toBe('0')
    expect(sharedSanitize('---...  hello  ...---')).toBe('hello')
    expect(matchCustomSublabelFolderMap(null, 'a')).toBeNull()
    expect(matchCustomSublabelFolderMap({}, 'a')).toBeNull()
    const alwaysBusy = {
      getFilesByName: () => ({ hasNext: () => true }),
    }
    expect(nextVersionedDriveFilename(alwaysBusy, 'dup.pdf', 3)).toBeNull()
  })

  test('review fixes: deep ancestry exclusion, binary inline guard, inbox ID check, details escaping, collision exhaustion, and pending retry', () => {
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }

    // 1. Deep ancestry (20 levels under Device_Backups), intermediate "My Drive", and cycle guard
    const backupRoot = {
      getId: () => 'backup-id',
      getName: () => 'Device_Backups',
      getParents: () => mkIter([]),
    }
    let ancestor = {
      getId: () => 'fake-my-drive',
      getName: () => 'My Drive',
      getParents: () => mkIter([backupRoot]),
    }
    for (let depth = 0; depth < 20; depth++) {
      const parent = ancestor
      ancestor = {
        getId: () => 'sub-' + depth,
        getName: () => 'Level_' + depth,
        getParents: () => mkIter([parent]),
      }
    }
    expect(
      isExcludedDriveFile({ getParents: () => mkIter([ancestor]) }, {})
    ).toBe(true)

    const cycA = { getName: () => 'A' }
    const cycB = { getName: () => 'B', getParents: () => mkIter([cycA]) }
    cycA.getParents = () => mkIter([cycB])
    expect(isExcludedDriveFile({ getParents: () => mkIter([cycA]) }, {})).toBe(
      false
    )

    const idCycA = { getId: () => 'ca', getName: () => 'A' }
    const idCycB = {
      getId: () => 'cb',
      getName: () => 'B',
      getParents: () => mkIter([idCycA]),
    }
    idCycA.getParents = () => mkIter([idCycB])
    expect(
      isExcludedDriveFile(
        { getParents: () => mkIter([idCycA]) },
        { driveRootFolderId: 'root-id' }
      )
    ).toBe(false)
    expect(
      isExcludedDriveFile(
        {
          getParents: () =>
            mkIter([
              {
                getId: () => 'root-id',
                getName: () => 'Device_Backups',
                getParents: () => mkIter([]),
              },
            ]),
        },
        { driveRootFolderId: 'root-id' }
      )
    ).toBe(false)

    // 2. Binary PDF/image skipped when inlineData is unavailable (>15 MB or unreadable)
    const fetchSpy = jest.fn()
    const hugePdf = {
      getName: () => 'huge.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 16 * 1024 * 1024,
    }
    expect(
      analyzeDocumentWithAi(
        'huge.pdf',
        'huge.pdf',
        { canonicalDomains: ['01_Household'], geminiApiKey: 'k' },
        {
          UrlFetchApp: { fetch: fetchSpy },
          Utilities: { base64Encode: () => 'AQID' },
          file: hugePdf,
        }
      )
    ).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    // 3. Nested 06_Work_Career/00_Inbox is rejected when folder IDs exist
    const realRootInbox = {
      getId: () => 'inbox-root-id',
      getName: () => '00_Inbox',
    }
    const nestedInbox = {
      getId: () => 'inbox-nested-id',
      getName: () => '00_Inbox',
    }
    const driveWithRealRoot = {
      getRootFolder: () => ({
        getFoldersByName: (n) =>
          mkIter(
            n === 'HouseDocs'
              ? [
                  {
                    getFoldersByName: (c) =>
                      mkIter(c === '00_Inbox' ? [realRootInbox] : []),
                  },
                ]
              : []
          ),
      }),
    }
    expect(
      isFileDirectlyInConfiguredInbox_(
        { getParents: () => mkIter([nestedInbox]) },
        { driveRootFolderName: 'HouseDocs' },
        driveWithRealRoot
      )
    ).toBe(false)
    expect(
      isFileDirectlyInConfiguredInbox_(
        { getParents: () => mkIter([realRootInbox]) },
        { driveRootFolderName: 'HouseDocs' },
        driveWithRealRoot
      )
    ).toBe(true)
    expect(
      autoFileInboxItem(
        { getParents: () => mkIter([nestedInbox]) },
        { canonicalDomain: '01_Household' },
        { driveRootFolderName: 'HouseDocs' },
        { DriveApp: driveWithRealRoot }
      )
    ).toEqual({ moved: false, reason: 'not-in-inbox' })
    expect(isFileDirectlyInConfiguredInbox_(null, {}, driveWithRealRoot)).toBe(
      false
    )
    expect(
      isFileDirectlyInConfiguredInbox_(
        { getParents: () => mkIter([nestedInbox]) },
        {},
        null
      )
    ).toBe(false)
    expect(
      isFileDirectlyInConfiguredInbox_(
        { getParents: () => mkIter([nestedInbox]) },
        { driveRootFolderName: 'MissingRoot' },
        { getRootFolder: () => ({ getFoldersByName: () => mkIter([]) }) }
      )
    ).toBe(false)

    // 4. autoFileInboxItem returns collision-cap-exhausted without mutating file
    const busyDest = {
      getName: () => 'Primary_House',
      getFilesByName: () => ({ hasNext: () => true }),
    }
    const setNameSpy = jest.fn()
    const moveToSpy = jest.fn()
    const resExhausted = autoFileInboxItem(
      {
        getName: () => 'scan.pdf',
        getMimeType: () => 'application/pdf',
        getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
        getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
        setName: setNameSpy,
        moveTo: moveToSpy,
      },
      { canonicalDomain: '01_Household', title: 'Test' },
      { canonicalDomains: ['01_Household'] },
      {
        DriveApp: {
          getRootFolder: () => ({
            getFoldersByName: () =>
              mkIter([
                {
                  getFoldersByName: () => mkIter([busyDest]),
                  createFolder: () => busyDest,
                },
              ]),
            createFolder: () => busyDest,
          }),
        },
      }
    )
    expect(resExhausted).toEqual({
      moved: false,
      reason: 'collision-cap-exhausted',
    })
    expect(setNameSpy).not.toHaveBeenCalled()
    expect(moveToSpy).not.toHaveBeenCalled()

    // 5. Escape </details> in Drive ingestion entry & insert at final </details>
    const { insertEntryIntoLogSection } = require('../gitHubSync.gs')
    const mdEntry = formatDriveIngestionEntry(
      '2026-10-10',
      'Title </details>',
      'http://u',
      'Text </details> tail',
      ['tag</details>'],
      ['Bob </details>'],
      null
    )
    expect(mdEntry).not.toContain('</details>')
    expect(mdEntry).toContain('&lt;/details&gt;')
    const docWithInnerTag =
      '# Log\n## 3. Ingested Activity Logs\n<details open><summary><b>Activity Logs</b></summary>\n\n### 2026-10-09 — Old\n  > Prior </details> text\n\n</details>\n'
    const inserted = insertEntryIntoLogSection(docWithInnerTag, mdEntry)
    expect(inserted.indexOf('Title &lt;/details&gt;')).toBeGreaterThan(
      inserted.indexOf('Prior </details> text')
    )
    expect(inserted.trim().endsWith('</details>')).toBe(true)

    // 6. Runner pending tagging resume: file moved to excluded System_Archives before tagging succeeds
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    const propStore = {}
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'test-key',
      githubToken: '',
      canonicalDomains: ['05_Tech_Infrastructure'],
      inboxFolderName: '00_Inbox',
    })
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => propStore[k] || null,
        setProperty: (k, v) => {
          propStore[k] = v
        },
        deleteProperty: (k) => {
          delete propStore[k]
        },
      }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: jest.fn(() => '2026-10-15'),
    }
    global.UrlFetchApp = {
      fetch: () =>
        makeResponse(
          200,
          geminiBody(
            JSON.stringify({
              canonicalDomain: '05_Tech_Infrastructure',
              subLabel: 'Tech/Alerts',
              docDate: '2026-10-15',
              organization: ['AlertCo'],
              title: 'Disk Alert',
              tags: ['alerts'],
              people: [],
              summary: 'Alert summary',
            })
          )
        ),
    }

    const inboxDir = { getId: () => 'inbox-id', getName: () => '00_Inbox' }
    const sysArchDir = {
      getId: () => 'sysarch-id',
      getName: () => 'System_Archives',
      getFilesByName: () => mkIter([]),
      getParents: () => mkIter([techDomainDir]),
    }
    const techDomainDir = {
      getId: () => 'tech-id',
      getName: () => '05_Tech_Infrastructure',
      getFoldersByName: (n) =>
        mkIter(n === 'System_Archives' ? [sysArchDir] : []),
      createFolder: () => sysArchDir,
      getParents: () => mkIter([]),
    }
    const rootDir = {
      getFoldersByName: (n) =>
        mkIter(
          n === '00_Inbox'
            ? [inboxDir]
            : n === '05_Tech_Infrastructure'
              ? [techDomainDir]
              : []
        ),
      createFolder: () => techDomainDir,
    }

    let currentParent = inboxDir
    let currentName = 'raw_alert.txt'
    let failDescOnce = true
    let savedDesc = ''
    const driveUpdates = []
    const movedFile = {
      getId: () => 'alert-file-1',
      getName: () => currentName,
      setName: (n) => {
        currentName = n
      },
      moveTo: (dest) => {
        currentParent = dest
      },
      getParents: () => mkIter([currentParent]),
      getMimeType: () => 'text/plain',
      getBlob: () => ({ getDataAsString: () => 'disk alert text' }),
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/alert-file-1',
      isTrashed: () => false,
      getDescription: () => savedDesc,
      setDescription: jest.fn((d) => {
        if (failDescOnce) {
          failDescOnce = false
          throw new Error('transient description write failure')
        }
        savedDesc = d
      }),
    }

    global.Drive = {
      Files: {
        update: (body, id) => {
          driveUpdates.push({ body, id })
        },
      },
    }
    let searchCount = 0
    global.DriveApp = {
      getRootFolder: () => rootDir,
      getFileById: (id) => (id === 'alert-file-1' ? movedFile : null),
      searchFiles: () => {
        searchCount++
        return searchCount === 1 ? mkIter([movedFile]) : mkIter([])
      },
    }

    // Run 1: moves file into excluded System_Archives, fails setDescription -> leaves pending
    processDriveFilesWithAiIngester()
    expect(currentParent).toBe(sysArchDir)
    expect(currentName).toBe('2026-10-15 - AlertCo - Disk Alert.txt')
    expect(propStore.DRIVE_INGESTER_PENDING_TAGGING).toBeDefined()

    // Run 2: resumes pending item by ID before discovery exclusions, preserves originalName
    processDriveFilesWithAiIngester()
    expect(savedDesc).toContain('[AI_INDEXED:v2]')
    expect(driveUpdates[0].body.properties.ai_orig_name).toBe('raw_alert.txt')
    expect(propStore.DRIVE_INGESTER_PENDING_TAGGING).toBeUndefined()
  })

  test('shards pending tagging queue under 9 KB ScriptProperties quota and aborts filing if persistence fails', () => {
    const {
      readPendingTaggingMap_,
      writePendingTaggingMap_,
      recordPendingTagging_,
      clearPendingTagging_,
      completeFileFilingAndTagging_,
      processPendingTagging_,
    } = require('../src/index.js')

    const makeQuotaProps = (maxBytes) => {
      const store = {}
      return {
        store,
        getProperty: jest.fn((k) =>
          Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null
        ),
        setProperty: jest.fn((k, v) => {
          const str = String(v)
          if (Buffer.byteLength(str, 'utf8') > maxBytes) {
            throw new Error('Argument too large: value')
          }
          store[k] = str
        }),
        deleteProperty: jest.fn((k) => {
          delete store[k]
        }),
      }
    }

    // 1. Seed 18 ordinary entries (~600B each => ~11 KB total) -> spans shards 0 and 1 under 9,216B limit
    const quotaProps = makeQuotaProps(9216)
    const manyEntries = {}
    for (let i = 0; i < 18; i++) {
      const id = 'file-' + String(i).padStart(2, '0')
      manyEntries[id] = {
        originalName: 'raw_statement_' + i + '.pdf',
        metadata: {
          canonicalDomain: '05_Tech_Infrastructure',
          subLabel: 'Tech/Alerts',
          title: 'Very Detailed Infrastructure Monitoring Report Entry ' + i,
          docDate: '2026-10-15',
          docKind: 'record',
          organization: ['AlertVendorCorp-' + i],
          people: ['Person Name ' + i],
          tags: [
            'infrastructure-monitoring-' + i,
            'infrastructure',
            'monitoring',
            'system-backup-log-' + i,
            'system',
            'backup',
            'log',
          ],
          summary: 'S'.repeat(600),
        },
      }
    }
    expect(writePendingTaggingMap_(quotaProps, manyEntries)).toBe(true)
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING).toBeDefined()
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_1).toBeDefined()
    for (const val of Object.values(quotaProps.store)) {
      expect(Buffer.byteLength(val, 'utf8')).toBeLessThanOrEqual(8000)
    }

    // Compact read back preserves all 18 entries without overflowing
    const loaded = readPendingTaggingMap_(quotaProps)
    expect(Object.keys(loaded)).toHaveLength(18)

    // Corrupt shard 0 throws loudly naming the shard to keep active generation intact
    const corruptProps = makeQuotaProps(9216)
    corruptProps.store.DRIVE_INGESTER_PENDING_TAGGING = '{bad json'
    corruptProps.store.DRIVE_INGESTER_PENDING_TAGGING_1 =
      quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_1
    expect(() => readPendingTaggingMap_(corruptProps)).toThrow(
      'Malformed pending tagging shard "DRIVE_INGESTER_PENDING_TAGGING"'
    )
    expect(
      recordPendingTagging_(corruptProps, 'file-z', 'z.pdf', {
        canonicalDomain: '01_Household',
      })
    ).toBe(false)
    expect(clearPendingTagging_(corruptProps, 'file-00')).toBe(false)
    expect(
      processPendingTagging_(
        corruptProps,
        { canonicalDomains: ['01_Household'] },
        { DriveApp: { getFileById: jest.fn() } },
        10
      )
    ).toBe(0)
    expect(corruptProps.store.DRIVE_INGESTER_PENDING_TAGGING_1).toBe(
      quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_1
    )

    const corruptTypeProps = makeQuotaProps(9216)
    corruptTypeProps.store.DRIVE_INGESTER_PENDING_TAGGING = '["not-an-object"]'
    expect(() => readPendingTaggingMap_(corruptTypeProps)).toThrow(
      'expected object'
    )

    // Shrinking back to 1 entry atomically switches to alternate generation and cleans stale shards
    expect(
      writePendingTaggingMap_(quotaProps, {
        'file-00': manyEntries['file-00'],
      })
    ).toBe(true)
    expect(Object.keys(readPendingTaggingMap_(quotaProps))).toEqual(['file-00'])
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_1).toBeUndefined()

    // Clearing map while generation B is active must preserve selector B if clearing shards fails
    const failClearGenProps = makeQuotaProps(9216)
    failClearGenProps.store.DRIVE_INGESTER_PENDING_TAGGING_GEN = 'B'
    failClearGenProps.store.DRIVE_INGESTER_PENDING_TAGGING_B = JSON.stringify({
      activeB: {
        originalName: 'b.pdf',
        metadata: { canonicalDomain: '01_Household' },
      },
    })
    failClearGenProps.store.DRIVE_INGESTER_PENDING_TAGGING = JSON.stringify({
      staleA: {
        originalName: 'stale.pdf',
        metadata: { canonicalDomain: '01_Household' },
      },
    })
    const origClearDel = failClearGenProps.deleteProperty
    failClearGenProps.deleteProperty = jest.fn((k) => {
      if (k === 'DRIVE_INGESTER_PENDING_TAGGING') {
        throw new Error('simulated A clear failure')
      }
      return origClearDel(k)
    })
    expect(writePendingTaggingMap_(failClearGenProps, {})).toBe(false)
    expect(failClearGenProps.store.DRIVE_INGESTER_PENDING_TAGGING_GEN).toBe('B')
    expect(readPendingTaggingMap_(failClearGenProps)).toEqual({})

    // Clearing map deletes shards and generation key across both A and B slots cleanly
    expect(writePendingTaggingMap_(quotaProps, {})).toBe(true)
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING).toBeUndefined()
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_B).toBeUndefined()
    expect(quotaProps.store.DRIVE_INGESTER_PENDING_TAGGING_GEN).toBeUndefined()
    expect(writePendingTaggingMap_(null, {})).toBe(false)
    expect(recordPendingTagging_(null, 'x', 'x.pdf', {})).toBe(false)
    expect(clearPendingTagging_(null, 'x')).toBe(false)
    expect(clearPendingTagging_(quotaProps, 'non-existent')).toBe(true)

    // Codex regression check: deleting 'a' shifts {b, c} + {d} across shards; mid-write throw preserves {a, b, c, d}
    const shiftProps = makeQuotaProps(9216)
    const entryBig = (label) => ({
      originalName: label + '.pdf',
      metadata: {
        canonicalDomain: '01_Household',
        title: label + '-' + 'x'.repeat(2800),
        tags: [label],
      },
    })
    const full4 = {
      a: entryBig('a'),
      b: entryBig('b'),
      c: entryBig('c'),
      d: entryBig('d'),
    }
    expect(writePendingTaggingMap_(shiftProps, full4)).toBe(true)
    expect(shiftProps.store.DRIVE_INGESTER_PENDING_TAGGING).toBeDefined()
    expect(shiftProps.store.DRIVE_INGESTER_PENDING_TAGGING_1).toBeDefined()
    const origSetProp = shiftProps.setProperty
    shiftProps.setProperty = jest.fn((k, v) => {
      if (k === 'DRIVE_INGESTER_PENDING_TAGGING_B_1') {
        throw new Error('mid-write failure on shard 1')
      }
      return origSetProp(k, v)
    })
    expect(
      writePendingTaggingMap_(shiftProps, {
        b: full4.b,
        c: full4.c,
        d: full4.d,
      })
    ).toBe(false)
    // Entire previous queue {a, b, c, d} must remain intact — 'c' is never lost!
    expect(Object.keys(readPendingTaggingMap_(shiftProps))).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
    // Retry succeeds into B, and subsequent update atomically switches back B -> A
    shiftProps.setProperty = origSetProp
    expect(
      writePendingTaggingMap_(shiftProps, {
        b: full4.b,
        c: full4.c,
        d: full4.d,
      })
    ).toBe(true)
    expect(Object.keys(readPendingTaggingMap_(shiftProps))).toEqual([
      'b',
      'c',
      'd',
    ])
    expect(
      writePendingTaggingMap_(shiftProps, { c: full4.c, d: full4.d })
    ).toBe(true)
    expect(Object.keys(readPendingTaggingMap_(shiftProps))).toEqual(['c', 'd'])
    expect(shiftProps.store.DRIVE_INGESTER_PENDING_TAGGING_GEN).toBeUndefined()
    expect(shiftProps.store.DRIVE_INGESTER_PENDING_TAGGING_B).toBeUndefined()

    // Codex PRRT_kwDORFz9wc6_0vW0: transient getProperty throw on shard 1 aborts queue replacement without losing existing entries
    const readErrProps = makeQuotaProps(9216)
    const twoShardQueue = {
      a: Object.assign({}, entryBig('a'), {
        metadata: {
          canonicalDomain: '01_Household',
          title: 'a-' + 'x'.repeat(5000),
          tags: ['a'],
        },
      }),
      b: Object.assign({}, entryBig('b'), {
        metadata: {
          canonicalDomain: '01_Household',
          title: 'b-' + 'x'.repeat(5000),
          tags: ['b'],
        },
      }),
    }
    expect(writePendingTaggingMap_(readErrProps, twoShardQueue)).toBe(true)
    expect(readErrProps.store.DRIVE_INGESTER_PENDING_TAGGING_1).toBeDefined()
    const origGetProp = readErrProps.getProperty
    readErrProps.getProperty = jest.fn((k) => {
      if (k === 'DRIVE_INGESTER_PENDING_TAGGING_1') {
        throw new Error('transient shard 1 read error')
      }
      return origGetProp(k)
    })
    const abortFile = {
      getId: () => 'file-c',
      getName: () => 'c.pdf',
      setName: jest.fn(),
      moveTo: jest.fn(),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      completeFileFilingAndTagging_(
        abortFile,
        { canonicalDomain: '01_Household', title: 'C' },
        'c.pdf',
        { canonicalDomains: ['01_Household'] },
        {},
        readErrProps
      )
    ).toBe(false)
    expect(abortFile.setName).not.toHaveBeenCalled()
    expect(abortFile.moveTo).not.toHaveBeenCalled()
    readErrProps.getProperty = origGetProp
    expect(Object.keys(readPendingTaggingMap_(readErrProps))).toEqual([
      'a',
      'b',
    ])

    // 2. Single oversized entry > 8000B returns false and never calls setProperty
    const tinyEntryFail = writePendingTaggingMap_(quotaProps, {
      oversize: { originalName: 'x', metadata: { title: 'x'.repeat(8500) } },
    })
    expect(tinyEntryFail).toBe(false)

    // 3. > 25 shards returns false without overflowing ScriptProperties
    const tooMany = {}
    for (let j = 0; j < 26; j++) {
      tooMany['big-' + j] = {
        originalName: 'f.pdf',
        metadata: { title: 't'.repeat(5000) },
      }
    }
    expect(writePendingTaggingMap_(quotaProps, tooMany)).toBe(false)

    // 4. completeFileFilingAndTagging_ aborts move/rename if ScriptProperties persistence throws
    const throwingProps = {
      getProperty: () => null,
      setProperty: () => {
        throw new Error('Properties quota exceeded')
      },
      deleteProperty: jest.fn(),
    }
    const setNameSpy = jest.fn()
    const moveToSpy = jest.fn()
    const inboxFile = {
      getId: () => 'inbox-abort-1',
      getName: () => 'scan0001.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName: setNameSpy,
      moveTo: moveToSpy,
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    const ok = completeFileFilingAndTagging_(
      inboxFile,
      {
        canonicalDomain: '05_Tech_Infrastructure',
        subLabel: 'Tech/Alerts',
        title: 'Alert',
        docDate: '2026-10-15',
        organization: ['Acme'],
        tags: ['alert'],
        summary: 'Very verbose AI summary '.repeat(40),
      },
      'scan0001.pdf',
      { canonicalDomains: ['05_Tech_Infrastructure'] },
      {},
      throwingProps
    )
    expect(ok).toBe(false)
    expect(setNameSpy).not.toHaveBeenCalled()
    expect(moveToSpy).not.toHaveBeenCalled()
    expect(inboxFile.setDescription).not.toHaveBeenCalled()
  })

  test('covers retry originalName preservation, 3-strike getFileById retirement, lookupFailures reset, Layer 2 retry, and unreadable doc skip via extracted module', () => {
    const {
      extractFileContentText: extractedGetText,
      readPendingTaggingMap_,
      writePendingTaggingMap_,
      completeFileFilingAndTagging_,
      processPendingTagging_,
    } = require('../src/index.js')
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }

    // 1. Excluded ancestor above configured driveRootFolderId still excludes
    const backupParent = {
      getId: () => 'backup-parent',
      getName: () => 'Device_Backups',
      getParents: () => mkIter([]),
    }
    const houseRootInsideBackup = {
      getId: () => 'house-root',
      getName: () => 'HouseDocs',
      getParents: () => mkIter([backupParent]),
    }
    expect(
      isExcludedDriveFile(
        { getParents: () => mkIter([houseRootInsideBackup]) },
        { driveRootFolderId: 'house-root' }
      )
    ).toBe(true)

    // 2. Whitespace </details > escaping and backtick code spans in tags
    const mdBacktick = formatDriveIngestionEntry(
      '2026-10-15',
      'Title </details   >',
      'https://drive.example/f1',
      'Body </details\t>',
      ['foo`bar', '`edge`', 'plain'],
      ['Bob </details >'],
      null
    )
    expect(mdBacktick).toContain('Title &lt;/details&gt;')
    expect(mdBacktick).toContain('Body &lt;/details&gt;')
    expect(mdBacktick).toContain('Bob &lt;/details&gt;')
    expect(mdBacktick).toContain('``foo`bar``')
    expect(mdBacktick).toContain('`` `edge` ``')
    expect(mdBacktick).toContain('`plain`')

    // 3. Pending retry logic via ../src/index.js with injected props & services (no GAS globals required)
    const propStore = {}
    const scriptProps = {
      getProperty: (k) =>
        Object.prototype.hasOwnProperty.call(propStore, k)
          ? propStore[k]
          : null,
      setProperty: (k, v) => {
        propStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete propStore[k]
      },
    }
    const inboxDir = { getId: () => 'inb-1', getName: () => '00_Inbox' }
    const billsDir = {
      getId: () => 'bills-1',
      getName: () => 'Bills',
      getFilesByName: () => mkIter([]),
      getParents: () => mkIter([]),
    }
    const houseDir = {
      getId: () => 'house-1',
      getName: () => '01_Household',
      getFoldersByName: () => mkIter([billsDir]),
      createFolder: () => billsDir,
      getParents: () => mkIter([]),
    }
    const rootDir = {
      getFoldersByName: (n) =>
        mkIter(
          n === '00_Inbox' ? [inboxDir] : n === '01_Household' ? [houseDir] : []
        ),
      createFolder: () => houseDir,
    }
    let partialParent = inboxDir
    let partialName = '2026-10-15 - Acme - scan.pdf'
    let savedPartialDesc = ''
    const partialFile = {
      getId: () => 'partial-1',
      getName: () => partialName,
      setName: (n) => {
        partialName = n
      },
      moveTo: (d) => {
        partialParent = d
      },
      getParents: () => mkIter([partialParent]),
      getMimeType: () => 'text/plain',
      getBlob: () => ({ getDataAsString: () => 'utility bill' }),
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/partial-1',
      isTrashed: () => false,
      getDescription: () => savedPartialDesc,
      setDescription: jest.fn((d) => {
        savedPartialDesc = d
      }),
    }

    let flakyLookupOk = false
    let flakyDescFail = true
    let flakyDesc = ''
    const flakyFile = {
      getId: () => 'flaky-1',
      getName: () => '2026-10-15 - Acme - flaky.pdf',
      setName: jest.fn(),
      moveTo: jest.fn(),
      getParents: () => mkIter([billsDir]),
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      isTrashed: () => false,
      getDescription: () => flakyDesc,
      setDescription: jest.fn((d) => {
        if (flakyDescFail) throw new Error('temp desc failure')
        flakyDesc = d
      }),
    }

    let failDriveProps = true
    let layer2FileName = 'scan_raw.pdf'
    let layer2Parent = inboxDir
    let layer2Desc = ''
    const layer2DriveUpdates = []
    const layer2RetryFile = {
      getId: () => 'layer2-1',
      getName: () => layer2FileName,
      setName: (n) => {
        layer2FileName = n
      },
      moveTo: (d) => {
        layer2Parent = d
      },
      getParents: () => mkIter([layer2Parent]),
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      isTrashed: () => false,
      getDescription: () => layer2Desc,
      setDescription: jest.fn((d) => {
        layer2Desc = d
      }),
    }

    const trashedFile = {
      getId: () => 'trashed-1',
      isTrashed: () => true,
    }

    const cfg = {
      canonicalDomains: ['01_Household'],
      inboxFolderName: '00_Inbox',
    }
    const retryServices = {
      MimeType: { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' },
      Utilities: { formatDate: jest.fn(() => '2026-10-15') },
      Drive: {
        Files: {
          update: jest.fn((body, id) => {
            if (id === 'layer2-1' && failDriveProps) {
              throw new Error('Drive API 503')
            }
            layer2DriveUpdates.push({ id, body })
          }),
        },
      },
      DriveApp: {
        getRootFolder: () => rootDir,
        getFileById: (id) => {
          if (id === 'partial-1') return partialFile
          if (id === 'flaky-1' && flakyLookupOk) return flakyFile
          if (id === 'layer2-1') return layer2RetryFile
          if (id === 'trashed-1') return trashedFile
          throw new Error('File not found: ' + id)
        },
      },
    }

    writePendingTaggingMap_(scriptProps, {
      'partial-1': {
        originalName: 'scan.pdf',
        metadata: {
          canonicalDomain: '01_Household',
          subLabel: 'Household/Bills',
          docDate: '2026-10-15',
          organization: ['Acme'],
          tags: ['bills'],
        },
      },
      'gone-1': {
        originalName: 'deleted.pdf',
        metadata: { canonicalDomain: '01_Household', title: 'Deleted' },
      },
      'flaky-1': {
        originalName: 'flaky_raw.pdf',
        metadata: {
          canonicalDomain: '01_Household',
          subLabel: 'Household/Bills',
          docDate: '2026-10-15',
          organization: ['Acme'],
        },
      },
      'malformed-entry': null,
      'trashed-1': {
        originalName: 'trash.pdf',
        metadata: { canonicalDomain: '01_Household', title: 'Trash' },
      },
    })

    // Run 1: partial-1 completes, gone-1/flaky-1 hit lookupFailures=1, trashed & malformed cleared
    expect(processPendingTagging_(scriptProps, cfg, retryServices, 10)).toBe(1)
    expect(partialParent).toBe(billsDir)
    expect(partialName).toBe('2026-10-15 - Acme - scan.pdf')
    expect(savedPartialDesc).toContain('[AI_INDEXED:v2]')
    expect(readPendingTaggingMap_(scriptProps)['gone-1'].lookupFailures).toBe(1)
    expect(readPendingTaggingMap_(scriptProps)['flaky-1'].lookupFailures).toBe(
      1
    )
    expect(readPendingTaggingMap_(scriptProps)['trashed-1']).toBeUndefined()
    expect(
      readPendingTaggingMap_(scriptProps)['malformed-entry']
    ).toBeUndefined()

    // Run 2: gone-1 and flaky-1 hit lookupFailures=2
    expect(processPendingTagging_(scriptProps, cfg, retryServices, 10)).toBe(0)
    expect(readPendingTaggingMap_(scriptProps)['gone-1'].lookupFailures).toBe(2)
    expect(readPendingTaggingMap_(scriptProps)['flaky-1'].lookupFailures).toBe(
      2
    )

    // Run 3: gone-1 quarantines in place on 3rd uninterrupted lookup failure;
    // flaky-1 lookup succeeds while tagging fails -> lookupFailures resets to 0
    flakyLookupOk = true
    expect(processPendingTagging_(scriptProps, cfg, retryServices, 10)).toBe(0)
    expect(readPendingTaggingMap_(scriptProps)['gone-1']).toEqual(
      expect.objectContaining({
        quarantined: true,
        lookupFailures: 3,
      })
    )
    expect(
      readPendingTaggingMap_(scriptProps)['flaky-1'].lookupFailures
    ).toBeUndefined()

    // Next lookup failure on flaky-1 starts fresh at 1/3 instead of quarantining immediately;
    // gone-1 stays quarantined and is skipped by ordinary processPendingTagging_ passes
    flakyLookupOk = false
    expect(processPendingTagging_(scriptProps, cfg, retryServices, 10)).toBe(0)
    expect(readPendingTaggingMap_(scriptProps)['flaky-1'].lookupFailures).toBe(
      1
    )
    expect(readPendingTaggingMap_(scriptProps)['gone-1'].lookupFailures).toBe(3)

    // Clear queue cleanly, then test Thread #5: Layer 1 succeeds while Layer 2 Drive.Files.update fails
    writePendingTaggingMap_(scriptProps, {})
    const layer2Meta = {
      canonicalDomain: '01_Household',
      subLabel: 'Household/Bills',
      docDate: '2026-10-15',
      organization: ['Acme'],
      title: 'Statement',
      tags: ['bills'],
    }
    expect(
      completeFileFilingAndTagging_(
        layer2RetryFile,
        layer2Meta,
        'scan_raw.pdf',
        cfg,
        retryServices,
        scriptProps
      )
    ).toBe(false)
    expect(layer2Desc).toContain('[AI_INDEXED]')
    expect(readPendingTaggingMap_(scriptProps)['layer2-1'].originalName).toBe(
      'scan_raw.pdf'
    )

    // Retry once Drive.Files.update recovers: skips description rewrite and writes ai_orig_name
    failDriveProps = false
    const setDescCallsBeforeRetry =
      layer2RetryFile.setDescription.mock.calls.length
    expect(processPendingTagging_(scriptProps, cfg, retryServices, 10)).toBe(1)
    expect(layer2RetryFile.setDescription.mock.calls.length).toBe(
      setDescCallsBeforeRetry
    )
    const l2Update = layer2DriveUpdates.find((u) => u.id === 'layer2-1')
    expect(l2Update.body.properties.ai_orig_name).toBe('scan_raw.pdf')
    expect(readPendingTaggingMap_(scriptProps)['layer2-1']).toBeUndefined()

    // Cover extractFileContentText({ withStatus: true }) & runner skipping unreadable Google Doc
    const sameNameDoc = {
      getId: () => 'doc-same',
      getName: () => 'Quarterly Budget',
      getMimeType: () => 'gdoc',
    }
    expect(
      extractedGetText(
        sameNameDoc,
        {
          MimeType: { GOOGLE_DOCS: 'gdoc' },
          DocumentApp: {
            openById: () => ({
              getBody: () => ({ getText: () => 'Quarterly Budget' }),
            }),
          },
        },
        { withStatus: true }
      )
    ).toEqual({ text: 'Quarterly Budget', extractionFailed: false })

    const unreadableDoc = {
      getId: () => 'doc-unreadable',
      getName: () => '2026-Unreadable-Scan',
      getMimeType: () => 'gdoc',
      getParents: () => mkIter([inboxDir]),
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getDescription: () => '',
      setDescription: jest.fn(),
      setName: jest.fn(),
      moveTo: jest.fn(),
    }
    expect(
      extractedGetText(
        unreadableDoc,
        {
          MimeType: { GOOGLE_DOCS: 'gdoc' },
          DocumentApp: {
            openById: () => {
              throw new Error('Doc service unavailable')
            },
          },
        },
        { withStatus: true }
      )
    ).toEqual({ text: '2026-Unreadable-Scan', extractionFailed: true })

    global.PropertiesService = { getScriptProperties: () => scriptProps }
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'test-key',
      githubToken: '',
      canonicalDomains: ['01_Household'],
      inboxFolderName: '00_Inbox',
    })
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: jest.fn(() => '2026-10-15'),
    }
    const openDocSpy = jest.fn(() => {
      throw new Error('Doc read timeout')
    })
    global.DocumentApp = {
      openById: openDocSpy,
    }
    const aiFetchSpy = jest.fn()
    global.UrlFetchApp = { fetch: aiFetchSpy }
    global.DriveApp = {
      getRootFolder: () => rootDir,
      searchFiles: () => mkIter([unreadableDoc]),
    }
    processDriveFilesWithAiIngester()
    expect(openDocSpy).toHaveBeenCalledWith('doc-unreadable')
    expect(aiFetchSpy).not.toHaveBeenCalled()
    expect(unreadableDoc.moveTo).not.toHaveBeenCalled()
    expect(unreadableDoc.setName).not.toHaveBeenCalled()
    expect(unreadableDoc.setDescription).not.toHaveBeenCalled()
  })

  test('covers pending queue edge branches (collision cap, no-deleteProperty B->A fallback, cleanup throw, and non-throwing retry)', () => {
    const {
      writePendingTaggingMap_,
      completeFileFilingAndTagging_,
      processPendingTagging_,
    } = require('../src/index.js')
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }

    // 1. writePendingTaggingMap_ B -> A without deleteProperty + retired cleanup failure log
    const storeNoDel = {
      DRIVE_INGESTER_PENDING_TAGGING_GEN: 'B',
      DRIVE_INGESTER_PENDING_TAGGING_B: JSON.stringify({
        old: {
          originalName: 'old.pdf',
          metadata: { canonicalDomain: '01_Household' },
        },
      }),
    }
    const noDelProps = {
      getProperty: (k) =>
        Object.prototype.hasOwnProperty.call(storeNoDel, k)
          ? storeNoDel[k]
          : null,
      setProperty: (k, v) => {
        storeNoDel[k] = String(v)
      },
    }
    expect(
      writePendingTaggingMap_(noDelProps, {
        next: {
          originalName: 'next.pdf',
          metadata: { canonicalDomain: '01_Household' },
        },
      })
    ).toBe(true)
    expect(storeNoDel.DRIVE_INGESTER_PENDING_TAGGING_GEN).toBe('A')

    const retireErrStore = {
      DRIVE_INGESTER_PENDING_TAGGING: JSON.stringify({
        a: {
          originalName: 'a.pdf',
          metadata: { canonicalDomain: '01_Household' },
        },
      }),
    }
    const retireErrProps = {
      getProperty: (k) =>
        Object.prototype.hasOwnProperty.call(retireErrStore, k)
          ? retireErrStore[k]
          : null,
      setProperty: (k, v) => {
        retireErrStore[k] = String(v)
      },
      deleteProperty: jest.fn(() => {
        throw new Error('cleanup delete failed')
      }),
    }
    expect(
      writePendingTaggingMap_(retireErrProps, {
        b: {
          originalName: 'b.pdf',
          metadata: { canonicalDomain: '01_Household' },
        },
      })
    ).toBe(true)

    // 2. Non-renamed non-inbox file: shouldCarryOriginalName_ returns false cleanly
    const plainStore = {}
    const plainProps = {
      getProperty: (k) => plainStore[k] || null,
      setProperty: (k, v) => {
        plainStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete plainStore[k]
      },
    }
    const nonRenamedFile = {
      getId: () => 'same-name-1',
      getName: () => 'same.txt',
      getParents: () => mkIter([{ getName: () => 'Bills' }]),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      completeFileFilingAndTagging_(
        nonRenamedFile,
        { canonicalDomain: '01_Household', title: 'Same' },
        'same.txt',
        { canonicalDomains: ['01_Household'], inboxFolderName: '00_Inbox' },
        { DriveApp: {}, Utilities: { formatDate: () => '2026-10-15' } },
        plainProps
      )
    ).toBe(true)

    // 3. collision-cap-exhausted aborts tagging cleanly
    const inboxDir = { getId: () => 'inb-c', getName: () => '00_Inbox' }
    const busySubDir = {
      getName: () => 'Bills',
      getFilesByName: () => ({ hasNext: () => true }),
    }
    const houseDir = {
      getName: () => '01_Household',
      getFoldersByName: () => mkIter([busySubDir]),
      createFolder: () => busySubDir,
    }
    const busyRoot = {
      getFoldersByName: (n) =>
        mkIter(
          n === '00_Inbox' ? [inboxDir] : n === '01_Household' ? [houseDir] : []
        ),
      createFolder: () => houseDir,
    }
    const collidingFile = {
      getId: () => 'collide-1',
      getName: () => 'dup.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getParents: () => mkIter([inboxDir]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
    }
    expect(
      completeFileFilingAndTagging_(
        collidingFile,
        {
          canonicalDomain: '01_Household',
          subLabel: 'Household/Bills',
          title: 'Dup',
        },
        'dup.pdf',
        { canonicalDomains: ['01_Household'], inboxFolderName: '00_Inbox' },
        { DriveApp: { getRootFolder: () => busyRoot } },
        plainProps
      )
    ).toBe(false)
    expect(plainStore.DRIVE_INGESTER_PENDING_TAGGING).toBeUndefined()

    // 4. processPendingTagging_ without DriveApp, throwing retry execution, and lookup failure write error
    expect(processPendingTagging_(plainProps, {}, {}, 10)).toBe(0)
    writePendingTaggingMap_(plainProps, {
      'throw-1': {
        originalName: 't.pdf',
        metadata: { canonicalDomain: '01_Household', title: 'T' },
        lookupFailures: 1,
      },
    })
    let failUpdateCall = 0
    const throwingUpdateProps = {
      getProperty: (k) => {
        if (k === 'DRIVE_INGESTER_PENDING_TAGGING' && ++failUpdateCall >= 2) {
          throw new Error('props read failed during lookup reset')
        }
        return plainProps.getProperty(k)
      },
      setProperty: plainProps.setProperty,
      deleteProperty: plainProps.deleteProperty,
    }
    expect(
      processPendingTagging_(
        throwingUpdateProps,
        { canonicalDomains: ['01_Household'] },
        {
          DriveApp: {
            getFileById: () => ({
              isTrashed: () => false,
              getId: () => {
                throw new Error('unexpected file failure')
              },
            }),
          },
        },
        10
      )
    ).toBe(0)

    // 5. Codex P2: processPendingTagging_ bounds total attempted entries by maxFiles and rotates cursor across runs
    const boundedStore = {}
    const boundedProps = {
      getProperty: (k) =>
        Object.prototype.hasOwnProperty.call(boundedStore, k)
          ? boundedStore[k]
          : null,
      setProperty: (k, v) => {
        boundedStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete boundedStore[k]
      },
    }
    const failingQueue = {}
    for (let idx = 0; idx < 20; idx++) {
      failingQueue['f-' + idx] = {
        originalName: 'raw-' + idx + '.pdf',
        metadata: { canonicalDomain: '01_Household', title: 'Doc ' + idx },
      }
    }
    writePendingTaggingMap_(boundedProps, failingQueue)
    const attemptedIds = []
    const failingDriveApp = {
      getFileById: jest.fn((id) => {
        attemptedIds.push(id)
        return {
          getId: () => id,
          getName: () => 'Doc.pdf',
          getParents: () => mkIter([{ getName: () => 'Bills' }]),
          isTrashed: () => false,
          setDescription: () => {
            throw new Error('retry failed')
          },
        }
      }),
    }
    // Run 1 with maxFiles=2 attempts only f-0, f-1 (never all 20) and saves cursor f-2
    expect(
      processPendingTagging_(
        boundedProps,
        { canonicalDomains: ['01_Household'] },
        { DriveApp: failingDriveApp },
        2
      )
    ).toBe(0)
    expect(attemptedIds).toEqual(['f-0', 'f-1'])
    expect(boundedStore.DRIVE_INGESTER_PENDING_CURSOR).toBe('f-2')

    // Run 2 starts at saved cursor f-2 and attempts only f-2, f-3
    expect(
      processPendingTagging_(
        boundedProps,
        { canonicalDomains: ['01_Household'] },
        { DriveApp: failingDriveApp },
        2
      )
    ).toBe(0)
    expect(attemptedIds).toEqual(['f-0', 'f-1', 'f-2', 'f-3'])
    expect(boundedStore.DRIVE_INGESTER_PENDING_CURSOR).toBe('f-4')

    // Cursor helpers tolerate getProperty/setProperty errors without failing retries
    const cursorErrProps = {
      getProperty: (k) => {
        if (k === 'DRIVE_INGESTER_PENDING_CURSOR') {
          throw new Error('cursor read err')
        }
        return boundedProps.getProperty(k)
      },
      setProperty: (k, v) => {
        if (k === 'DRIVE_INGESTER_PENDING_CURSOR') {
          throw new Error('cursor write err')
        }
        return boundedProps.setProperty(k, v)
      },
      deleteProperty: boundedProps.deleteProperty,
    }
    expect(
      processPendingTagging_(
        cursorErrProps,
        { canonicalDomains: ['01_Household'] },
        { DriveApp: failingDriveApp },
        1
      )
    ).toBe(0)
  })

  test('covers quarantine resume, reset-marker guard, isTrashed isolation, collision clear, and metadata normalization', () => {
    const mod = require('../src/index.js')
    const gas = require('../code.gs')
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }

    // 1. Metadata normalization: string org -> ['Acme'], undated PDF freezes date at sync time, undated Workspace stays evergreen
    const updatedDate = new Date('2026-10-15T18:00:00Z')
    const fakePdf = {
      getLastUpdated: () => updatedDate,
    }
    const normalizedPdf = mod.normalizeIngestionMetadata_(
      {
        canonicalDomain: '01_Household',
        subLabel: 'Household/Bills',
        organization: 'Acme',
        title: 'Water Bill',
      },
      fakePdf,
      'application/pdf',
      {
        Utilities: {
          formatDate: (_d, tz) =>
            tz === 'America/Chicago' ? '2026-10-15' : '2026-10-15',
        },
      }
    )
    expect(normalizedPdf.organization).toEqual(['Acme'])
    expect(normalizedPdf.docDate).toBe('2026-10-15')

    const normalizedGdoc = mod.normalizeIngestionMetadata_(
      {
        canonicalDomain: '01_Household',
        subLabel: 'Household/Property',
        organization: [' Acme ', ''],
        title: 'House Manual',
      },
      fakePdf,
      'application/vnd.google-apps.document',
      {}
    )
    expect(normalizedGdoc.organization).toEqual(['Acme'])
    expect(normalizedGdoc.docDate).toBe('')

    const normalizedFallback = mod.normalizeIngestionMetadata_(
      { canonicalDomain: '01_Household', docKind: 'standard' },
      { getLastUpdated: () => new Date('invalid') },
      '',
      {}
    )
    expect(normalizedFallback.organization).toEqual([])
    expect(normalizedFallback.docDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // Checkpoint preserves frozen org & sync date on retry even after file.getLastUpdated() changes
    {
      const retryStore = {}
      const retryProps = {
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(retryStore, k)
            ? retryStore[k]
            : null,
        setProperty: (k, v) => {
          retryStore[k] = String(v)
        },
        deleteProperty: (k) => {
          delete retryStore[k]
        },
      }
      let curName = 'scan0001.pdf'
      let curLastUpdated = new Date('2026-10-15T18:00:00Z')
      let curDesc = ''
      let descWritesFail = true
      const billsDirFiles = []
      const billsDir = {
        getName: () => 'Bills',
        getFilesByName: () => mkIter([]),
      }
      const inboxDir = {
        getId: () => 'inbox-id',
        getName: () => '00_Inbox',
      }
      const householdDir = {
        getName: () => '01_Household',
        getFoldersByName: (n) => mkIter(n === 'Bills' ? [billsDir] : []),
        createFolder: () => billsDir,
      }
      const rootDir = {
        getFoldersByName: (n) =>
          mkIter(
            n === '00_Inbox'
              ? [inboxDir]
              : n === '01_Household'
                ? [householdDir]
                : []
          ),
        createFolder: () => householdDir,
      }
      let movedFolder = inboxDir
      const retryFile = {
        getId: () => 'undated-1',
        getName: () => curName,
        setName: (n) => {
          curName = n
        },
        getMimeType: () => 'application/pdf',
        getLastUpdated: () => curLastUpdated,
        getParents: () => mkIter([movedFolder]),
        moveTo: (f) => {
          movedFolder = f
          billsDirFiles.push(curName)
        },
        getDescription: () => curDesc,
        setDescription: (d) => {
          if (descWritesFail) throw new Error('temp desc lock')
          curDesc = d
        },
      }
      const cfg = {
        canonicalDomains: ['01_Household'],
        inboxFolderName: '00_Inbox',
      }
      const services = {
        DriveApp: {
          getRootFolder: () => rootDir,
          getFileById: () => retryFile,
        },
        Utilities: {
          formatDate: (d) => d.toISOString().slice(0, 10),
        },
      }

      // Initial pass freezes org=['Acme'] and docDate='2026-10-15'; setDescription fails
      expect(
        mod.completeFileFilingAndTagging_(
          retryFile,
          {
            canonicalDomain: '01_Household',
            subLabel: 'Household/Bills',
            organization: 'Acme',
            title: 'Receipt',
          },
          'scan0001.pdf',
          cfg,
          services,
          retryProps
        )
      ).toBe(false)
      expect(curName).toBe('2026-10-15 - Acme - Receipt.pdf')

      // Advance file's lastUpdated and recover setDescription; retry preserves '2026-10-15' and 'Acme'
      curLastUpdated = new Date('2026-11-02T18:00:00Z')
      curName = 'scan0001.pdf'
      movedFolder = inboxDir
      descWritesFail = false
      expect(mod.processPendingTagging_(retryProps, cfg, services, 10)).toBe(1)
      expect(curName).toBe('2026-10-15 - Acme - Receipt.pdf')
      expect(curDesc).toContain('Org: Acme')
      expect(curDesc).toContain('Doc-Date: 2026-10-15')
      expect(
        mod.readPendingTaggingMap_(retryProps)['undated-1']
      ).toBeUndefined()
    }

    // 2. Quarantine & reset-marker guard: uncommitted reset prevents stale quarantine; resumeQuarantinedPendingTagging recovers
    {
      const qStore = {}
      let blockNextGenWrite = false
      const qProps = {
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(qStore, k) ? qStore[k] : null,
        setProperty: (k, v) => {
          if (
            blockNextGenWrite &&
            k.startsWith('DRIVE_INGESTER_PENDING_TAGGING')
          ) {
            throw new Error('quota write fail')
          }
          qStore[k] = String(v)
        },
        deleteProperty: (k) => {
          delete qStore[k]
        },
      }
      mod.writePendingTaggingMap_(qProps, {
        'q-reset': {
          originalName: 'reset.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Reset' },
          lookupFailures: 2,
        },
        'q-other': {
          originalName: 'other.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Other' },
          quarantined: true,
          lookupFailures: 3,
        },
      })
      qStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET = JSON.stringify({
        'extra-id': true,
      })

      let allowLookupReset = true
      let isTrashedThrows = false
      const failDescFile = {
        getId: () => 'q-reset',
        getName: () => 'Reset.pdf',
        getParents: () => mkIter([{ getName: 'Bills' }]),
        isTrashed: () => {
          if (isTrashedThrows) throw new Error('trash read timeout')
          return false
        },
        getDescription: () => '',
        setDescription: () => {
          throw new Error('tagging still failing')
        },
      }
      const qServices = {
        DriveApp: {
          getFileById: (id) => {
            if (id === 'q-reset' && allowLookupReset) return failDescFile
            throw new Error('transient outage')
          },
        },
      }

      // Attempt reset 2 -> 0 while pending write throws -> reset marker saved on both qProps & entry
      blockNextGenWrite = true
      expect(
        mod.processPendingTagging_(
          qProps,
          { canonicalDomains: ['01_Household'] },
          qServices,
          10
        )
      ).toBe(0)
      expect(
        JSON.parse(qStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET)['q-reset']
      ).toBe(true)

      // Next lookup failure sees reset marker -> starts at 1/3 instead of quarantining at 3/3!
      blockNextGenWrite = false
      allowLookupReset = false
      expect(
        mod.processPendingTagging_(
          qProps,
          { canonicalDomains: ['01_Household'] },
          qServices,
          10
        )
      ).toBe(0)
      expect(mod.readPendingTaggingMap_(qProps)['q-reset'].lookupFailures).toBe(
        1
      )
      expect(
        mod.readPendingTaggingMap_(qProps)['q-reset'].quarantined
      ).toBeUndefined()

      // Clean marker when multi-entry marker map still has extra-id
      expect(JSON.parse(qStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET)).toEqual({
        'extra-id': true,
      })

      // isTrashed() throw leaves q-reset queued cleanly
      allowLookupReset = true
      isTrashedThrows = true
      expect(
        mod.processPendingTagging_(
          qProps,
          { canonicalDomains: ['01_Household'] },
          qServices,
          10
        )
      ).toBe(0)
      expect(mod.readPendingTaggingMap_(qProps)['q-reset']).toBeDefined()

      // Recover q-other via resumeQuarantinedPendingTagging (missing DriveApp / bad shard / string option / maxFiles=1)
      expect(
        mod.resumeQuarantinedPendingTagging(
          { getProperty: () => '{bad' },
          {},
          qServices
        )
      ).toBe(0)
      expect(mod.resumeQuarantinedPendingTagging(qProps, {}, {})).toBe(0)

      // Recover q-other with maxFiles=1 when DriveApp recovers; first simulate lookup OK + tagging fail -> unquarantined
      let qOtherDesc = ''
      let qOtherTagFails = true
      const qOtherFile = {
        getId: () => 'q-other',
        getName: () => 'Other.pdf',
        getParents: () => mkIter([{ getName: 'Bills' }]),
        isTrashed: () => false,
        getDescription: () => qOtherDesc,
        setDescription: (d) => {
          if (qOtherTagFails) throw new Error('still read-only')
          qOtherDesc = d
        },
      }
      const resumeServices = {
        DriveApp: {
          getFileById: (id) => (id === 'q-other' ? qOtherFile : null),
        },
      }
      expect(
        mod.resumeQuarantinedPendingTagging(
          qProps,
          { canonicalDomains: ['01_Household'] },
          resumeServices,
          { fileId: 'q-other', maxFiles: 1 }
        )
      ).toBe(0)
      expect(
        mod.readPendingTaggingMap_(qProps)['q-other'].quarantined
      ).toBeUndefined()

      // Re-quarantine q-other and recover via string option
      mod.writePendingTaggingMap_(qProps, {
        'q-other': {
          originalName: 'other.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Other' },
          quarantined: true,
          lookupFailures: 3,
        },
      })
      qOtherTagFails = false
      expect(
        mod.resumeQuarantinedPendingTagging(
          qProps,
          { canonicalDomains: ['01_Household'] },
          resumeServices,
          'q-other'
        )
      ).toBe(1)
      expect(qOtherDesc).toContain('[AI_INDEXED:v2]')
      expect(mod.readPendingTaggingMap_(qProps)['q-other']).toBeUndefined()
      expect(mod.readPendingTaggingMap_(qProps)['q-reset']).toBeUndefined()
    }

    // 3. collision-cap-exhausted with lookupFailures=1 does NOT recreate cleared checkpoint + null file + marker deleteProperty/setProperty fallbacks
    {
      const cStore = {}
      const cPropsNoDel = {
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(cStore, k) ? cStore[k] : null,
        setProperty: (k, v) => {
          cStore[k] = String(v)
        },
      }
      const cPropsDel = {
        getProperty: cPropsNoDel.getProperty,
        setProperty: cPropsNoDel.setProperty,
        deleteProperty: (k) => {
          delete cStore[k]
        },
      }
      const fullDest = {
        getName: () => 'Primary_House',
        getFilesByName: () => ({ hasNext: () => true }),
      }
      const inbox = { getId: () => 'inbox-c', getName: () => '00_Inbox' }
      const domDir = {
        getName: () => '01_Household',
        getFoldersByName: () => mkIter([fullDest]),
        createFolder: () => fullDest,
      }
      const rootDir = {
        getFoldersByName: (n) => mkIter(n === '00_Inbox' ? [inbox] : [domDir]),
        createFolder: () => domDir,
      }
      const colFile = {
        getId: () => 'col-1',
        getName: () => 'col.pdf',
        getMimeType: () => 'application/pdf',
        getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
        getParents: () => mkIter([inbox]),
      }
      // First pass with no deleteProperty + another entry kept in map clears reset marker via '{}' fallback
      mod.writePendingTaggingMap_(cPropsNoDel, {
        'col-1': {
          originalName: 'col.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Col' },
          lookupFailures: 1,
        },
        'keep-1': {
          originalName: 'keep.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Keep' },
        },
      })
      cStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET = JSON.stringify({
        'col-1': true,
      })
      expect(
        mod.processPendingTagging_(
          cPropsNoDel,
          { canonicalDomains: ['01_Household'], inboxFolderName: '00_Inbox' },
          {
            DriveApp: {
              getRootFolder: () => rootDir,
              getFileById: (id) => (id === 'col-1' ? colFile : null),
            },
          },
          10
        )
      ).toBe(0)
      expect(mod.readPendingTaggingMap_(cPropsNoDel)['col-1']).toBeUndefined()
      expect(cStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET).toBe('{}')

      // Second pass with deleteProperty + single marker + null file from getFileById
      mod.writePendingTaggingMap_(cPropsDel, {
        'col-1': {
          originalName: 'col.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Col' },
          lookupFailures: 1,
        },
        'null-1': {
          originalName: 'null.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'Null' },
        },
      })
      cStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET = JSON.stringify({
        'col-1': true,
      })
      expect(
        mod.processPendingTagging_(
          cPropsDel,
          { canonicalDomains: ['01_Household'], inboxFolderName: '00_Inbox' },
          {
            DriveApp: {
              getRootFolder: () => rootDir,
              getFileById: (id) => (id === 'col-1' ? colFile : null),
            },
          },
          10
        )
      ).toBe(0)
      expect(mod.readPendingTaggingMap_(cPropsDel)).toEqual({})
      expect(cStore.DRIVE_INGESTER_PENDING_LOOKUP_RESET).toBeUndefined()
    }

    // 4. Reset-marker corrupted / unreadable fallback + code.gs resumeQuarantinedDriveTagging lock guard + runner normalization
    {
      const badMarkerProps = {
        getProperty: (k) => {
          if (k === 'DRIVE_INGESTER_PENDING_LOOKUP_RESET') return '[]'
          return badMarkerStore[k] || null
        },
        setProperty: (k, v) => {
          if (k === 'DRIVE_INGESTER_PENDING_LOOKUP_RESET') {
            throw new Error('marker write fail')
          }
          badMarkerStore[k] = String(v)
        },
        deleteProperty: (k) => {
          delete badMarkerStore[k]
        },
      }
      const badMarkerStore = {}
      mod.writePendingTaggingMap_(badMarkerProps, {
        'b-1': {
          originalName: 'b.pdf',
          metadata: { canonicalDomain: '01_Household', title: 'B' },
          lookupFailures: 2,
        },
      })
      // Non-object marker ('[]') -> indeterminate -> fail-closed reset prevents quarantine
      expect(
        mod.processPendingTagging_(
          badMarkerProps,
          {},
          {
            DriveApp: {
              getFileById: () => {
                throw new Error('err')
              },
            },
          },
          10
        )
      ).toBe(0)
      expect(
        mod.readPendingTaggingMap_(badMarkerProps)['b-1'].quarantined
      ).toBeUndefined()

      // Reset marker unreadable (throws) -> fail-closed
      const throwingMarkerProps = {
        getProperty: (k) => {
          if (k === 'DRIVE_INGESTER_PENDING_LOOKUP_RESET') {
            throw new Error('marker read fail')
          }
          return badMarkerStore[k] || null
        },
        setProperty: badMarkerProps.setProperty,
        deleteProperty: badMarkerProps.deleteProperty,
      }
      expect(
        mod.processPendingTagging_(
          throwingMarkerProps,
          {},
          {
            DriveApp: {
              getFileById: () => {
                throw new Error('err2')
              },
            },
          },
          10
        )
      ).toBe(0)

      // code.gs resumeQuarantinedDriveTagging lock contention & success
      const releaseSpy = jest.fn()
      const gasStore = {}
      global.getDriveIngesterConfig = () => ({
        canonicalDomains: ['01_Household'],
      })
      global.PropertiesService = {
        getScriptProperties: () => ({
          getProperty: (k) =>
            Object.prototype.hasOwnProperty.call(gasStore, k)
              ? gasStore[k]
              : null,
          setProperty: (k, v) => {
            gasStore[k] = String(v)
          },
          deleteProperty: (k) => {
            delete gasStore[k]
          },
        }),
      }
      global.LockService = {
        getScriptLock: () => ({
          tryLock: () => false,
          releaseLock: releaseSpy,
        }),
      }
      expect(gas.resumeQuarantinedDriveTagging()).toBe(0)

      gas.writePendingTaggingMap_(
        global.PropertiesService.getScriptProperties(),
        {
          'g-1': {
            originalName: 'g.pdf',
            metadata: {
              canonicalDomain: '01_Household',
              organization: 'Acme',
              docDate: '2026-10-15',
              title: 'G',
            },
            quarantined: true,
            lookupFailures: 3,
          },
        }
      )
      let gDesc = ''
      global.LockService = {
        getScriptLock: () => ({ tryLock: () => true, releaseLock: releaseSpy }),
      }
      global.DriveApp = {
        getFileById: () => ({
          getId: () => 'g-1',
          getName: () => 'G.pdf',
          getParents: () => mkIter([{ getName: 'Primary_House' }]),
          isTrashed: () => false,
          getDescription: () => gDesc,
          setDescription: (d) => {
            gDesc = d
          },
        }),
      }
      expect(gas.resumeQuarantinedDriveTagging('g-1')).toBe(1)
      expect(releaseSpy).toHaveBeenCalled()
      expect(gDesc).toContain('Org: Acme')
    }
  })
})

describe('canonical scope, shards and markers', () => {
  const {
    isInCanonicalFolderTree_,
    noteLogShardSuffix_,
    getNotePathForDomain: notePath,
    formatDriveIngestionEntry: fmt,
  } = require('../src/index')
  const originalProps = global.PropertiesService
  afterEach(() => {
    global.PropertiesService = originalProps
  })
  const iter = (items) => {
    let i = 0
    return { hasNext: () => i < items.length, next: () => items[i++] }
  }

  test('walks ancestors, memoizes folders and tolerates errors', () => {
    const getParents = jest.fn(() => iter([]))
    const root = {
      getId: () => 'r',
      getName: () => '02_Finance_Legal',
      getParents,
    }
    const mid = {
      getId: () => 'm',
      getName: () => 'Taxes',
      getParents: () => iter([root]),
    }
    const cache = {}
    const file = { getParents: () => iter([mid]) }
    expect(isInCanonicalFolderTree_(file, ['02_Finance_Legal'], cache)).toBe(
      true
    )
    expect(cache).toEqual({ r: true, m: true })
    expect(isInCanonicalFolderTree_(file, ['01_Household'], {})).toBe(false)
    const broken = {
      getName: () => 'x',
      getParents: () => {
        throw new Error('no access')
      },
    }
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    expect(isInCanonicalFolderTree_(broken, ['01_Household'])).toBe(false)
    console.warn.mockRestore()
  })

  test('shards note paths when NOTE_LOG_SHARDING is set', () => {
    global.PropertiesService = {
      getScriptProperties: () => ({ getProperty: () => 'quarterly' }),
    }
    expect(notePath('04_Family_Health', null, '2026-11-02')).toBe(
      '04_Family_Health/activity/2026-Q4.md'
    )
    global.PropertiesService = {
      getScriptProperties: () => ({ getProperty: () => 'monthly' }),
    }
    expect(
      notePath('04_Family_Health', null, new Date(Date.UTC(2026, 1, 3)))
    ).toBe('04_Family_Health/activity/2026-02.md')
    expect(notePath('04_Family_Health', null, 'bad')).toBe(
      '04_Family_Health/index.md'
    )
    global.PropertiesService = {
      getScriptProperties: () => {
        throw new Error('x')
      },
    }
    expect(notePath('04_Family_Health', null, '2026-11-02')).toBe(
      '04_Family_Health/index.md'
    )
    expect(noteLogShardSuffix_('2026-00-01', 'quarterly')).toBe('')
  })

  test('adds and sanitizes a drive source marker, aborts FILE_TOO_LARGE without retries, and hoists per-run pending reads', () => {
    expect(fmt('2026-11-12', 'T', 'u', '', [], [], null, 'abc')).toContain(
      '<!-- source: drive file=abc -->'
    )
    expect(
      fmt('2026-11-12', 'T', 'u', '', [], [], null, 'abc-->inject<!--')
    ).toContain('<!-- source: drive file=abcinject -->')

    const {
      appendMarkdownEntryToGitHubRepo,
      extractEntrySourceMarker_,
    } = require('../gitHubSync.gs')
    const { processDriveFilesWithAiIngester } = require('../code.gs')

    expect(extractEntrySourceMarker_('no marker')).toBe('')
    expect(
      extractEntrySourceMarker_('line1\n<!-- source: drive file=1 -->\n')
    ).toBe('<!-- source: drive file=1 -->')

    global.getDriveIngesterConfig = () => ({
      githubToken: 'tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      geminiApiKey: 'k',
      canonicalDomains: ['01_Household'],
    })
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: () => '2026-11-12',
    }
    global.UrlFetchApp = {
      fetch: jest.fn(() =>
        makeResponse(200, JSON.stringify({ encoding: 'none', content: '' }))
      ),
    }
    expect(
      appendMarkdownEntryToGitHubRepo('01_Household/index.md', '### E', 'm')
    ).toBe(false)
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1)
    expect(global.Utilities.sleep).not.toHaveBeenCalled()

    // Hoisted readPendingTaggingMap_: 5 already-indexed files only trigger 1 shard read batch
    const getPropSpy = jest.fn(() => null)
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: getPropSpy,
        setProperty: jest.fn(),
        deleteProperty: jest.fn(),
      }),
    }
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    let idx = 0
    const unindexedOutsideTree = Array.from({ length: 5 }, (_, k) => ({
      getId: () => 'out-' + k,
      getName: () => 'Outside-' + k,
      getDescription: () => '',
      getMimeType: () => 'text/plain',
      getParents: () =>
        iter([{ getName: 'Unrelated', getParents: () => iter([]) }]),
    }))
    global.DriveApp = {
      searchFiles: () => ({
        hasNext: () => idx < unindexedOutsideTree.length,
        next: () => unindexedOutsideTree[idx++],
        getContinuationToken: () => 'tok',
      }),
    }
    processDriveFilesWithAiIngester()
    const pendingReads = getPropSpy.mock.calls.filter(([k]) =>
      String(k).startsWith('DRIVE_INGESTER_PENDING_TAGGING')
    )
    // Only processPendingTagging_ (readActivePendingGen_ + shard 0) and hoisted runPendingMap (readActivePendingGen_ + shard 0)
    expect(pendingReads.length).toBe(4)
  })

  test('a throwing file.getId does not stall the sweep and the next file is visited', () => {
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    global.getDriveIngesterConfig = () => ({
      githubToken: 'tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      geminiApiKey: 'k',
      canonicalDomains: ['01_Household'],
    })
    const setProperty = jest.fn()
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: () => null,
        setProperty,
        deleteProperty: jest.fn(),
      }),
    }
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const second = {
      getId: jest.fn(() => 'ok-1'),
      getName: () => 'Second',
      getDescription: () => '[AI_INDEXED]',
      getMimeType: () => 'text/plain',
      getParents: () => iter([]),
    }
    const files = [
      {
        getId: () => {
          throw new Error('drive boom')
        },
      },
      second,
    ]
    let idx = 0
    global.DriveApp = {
      searchFiles: () => ({
        hasNext: () => idx < files.length,
        next: () => files[idx++],
        getContinuationToken: () => 'tok',
      }),
    }
    processDriveFilesWithAiIngester()
    expect(second.getId).toHaveBeenCalled()
    expect(
      warnSpy.mock.calls.some(([m]) => /Failed to retrieve file id/.test(m))
    ).toBe(true)
    warnSpy.mockRestore()
  })

  test('a file whose getName throws is skipped without being analyzed', () => {
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    global.getDriveIngesterConfig = () => ({
      githubToken: 'tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      geminiApiKey: 'k',
      canonicalDomains: ['01_Household'],
    })
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: () => null,
        setProperty: jest.fn(),
        deleteProperty: jest.fn(),
      }),
    }
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const getDescription = jest.fn(() => '')
    const files = [
      {
        getId: () => 'name-boom',
        getName: () => {
          throw new Error('name boom')
        },
        getDescription,
      },
    ]
    let idx = 0
    global.DriveApp = {
      searchFiles: () => ({
        hasNext: () => idx < files.length,
        next: () => files[idx++],
        getContinuationToken: () => 'tok',
      }),
    }
    processDriveFilesWithAiIngester()
    expect(getDescription).not.toHaveBeenCalled()
    expect(
      warnSpy.mock.calls.some(([m]) => /Failed to retrieve file name/.test(m))
    ).toBe(true)
    warnSpy.mockRestore()
  })

  test('inbox lookup failure propagates from direct-parent check and rethrow option', () => {
    const {
      resolveConfiguredInboxFolder_,
      isFileDirectlyInConfiguredInbox_,
    } = require('../src/index.js')
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const throwingDrive = {
      getRootFolder: () => {
        throw new Error('transient')
      },
    }
    expect(resolveConfiguredInboxFolder_({}, throwingDrive)).toBeNull()
    expect(() =>
      resolveConfiguredInboxFolder_({}, throwingDrive, { rethrow: true })
    ).toThrow('transient')
    const parent = { getName: () => '00_Inbox', getId: () => 'p1' }
    const file = {
      getParents: () => ({ hasNext: () => true, next: () => parent }),
    }
    expect(() =>
      isFileDirectlyInConfiguredInbox_(file, {}, throwingDrive)
    ).toThrow('transient')
    warnSpy.mockRestore()
  })

  test('resolveConfiguredInboxFolder_ handles root, driveRootFolderId, driveRootFolderName, missing methods, and errors', () => {
    const { resolveConfiguredInboxFolder_ } = require('../src/index.js')
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const inboxFolder = { getId: () => 'inb-id', getName: () => '00_Inbox' }

    expect(resolveConfiguredInboxFolder_({}, null)).toBeNull()
    expect(resolveConfiguredInboxFolder_({}, {})).toBeNull()
    expect(
      resolveConfiguredInboxFolder_(
        { driveRootFolderId: 'root-id' },
        {
          getFolderById: (id) => ({
            getFoldersByName: (n) =>
              iter(id === 'root-id' && n === '00_Inbox' ? [inboxFolder] : []),
          }),
        }
      )
    ).toBe(inboxFolder)
    expect(
      resolveConfiguredInboxFolder_({ driveRootFolderId: 'root-id' }, {})
    ).toBeNull()
    expect(
      resolveConfiguredInboxFolder_(
        { driveRootFolderName: 'MyRoot' },
        {
          getRootFolder: () => ({
            getFoldersByName: (n) =>
              iter(
                n === 'MyRoot'
                  ? [
                      {
                        getFoldersByName: (c) =>
                          iter(c === '00_Inbox' ? [inboxFolder] : []),
                      },
                    ]
                  : []
              ),
          }),
        }
      )
    ).toBe(inboxFolder)
    expect(
      resolveConfiguredInboxFolder_(
        {},
        {
          getRootFolder: () => {
            throw new Error('Drive root unavailable')
          },
        }
      )
    ).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed resolving inbox folder')
    )
    warnSpy.mockRestore()
  })

  test('prioritizes 00_Inbox ahead of continuation cursor, deduplicates failed inbox files in Pass 2, and preserves cursor when inbox fills MAX_FILES_PER_RUN', () => {
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: () => '2026-12-04',
      base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
    }
    global.MimeType = {
      GOOGLE_DOCS: 'application/vnd.google-apps.document',
      PLAIN_TEXT: 'text/plain',
    }

    const propStore = { DRIVE_INGESTER_CONTINUATION_TOKEN: 'cursor_bak_1' }
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(propStore, k)
            ? propStore[k]
            : null,
        setProperty: jest.fn((k, v) => {
          propStore[k] = v
        }),
        deleteProperty: jest.fn((k) => {
          delete propStore[k]
        }),
      }),
    }

    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      githubToken: '',
      canonicalDomains: ['01_Household', '02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
      excludedFolders: ['Device_Backups'],
    })

    const billsDir = {
      getId: () => 'bills-dir',
      getName: () => 'Bills',
      getFilesByName: () => iter([]),
    }
    const financeDir = {
      getId: () => 'fin-dir',
      getName: () => '02_Finance_Legal',
      getFoldersByName: (n) => iter(n === 'Bills' ? [billsDir] : []),
      createFolder: () => billsDir,
    }
    const backupDir = {
      getId: () => 'bak-dir',
      getName: () => 'Device_Backups',
      getParents: () => iter([]),
    }

    let currentParent = null
    let currentName = 'scan0001.pdf'
    let currentDesc = ''
    const inboxFile = {
      getId: () => 'inbox-pdf-1',
      getName: () => currentName,
      setName: jest.fn((n) => {
        currentName = n
      }),
      moveTo: jest.fn((dest) => {
        currentParent = dest
      }),
      getParents: () => iter([currentParent]),
      getMimeType: () => 'application/pdf',
      getSize: () => 512,
      getBlob: () => ({ getBytes: () => [1, 2, 3] }),
      getLastUpdated: () => new Date('2026-12-04T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/inbox-pdf-1',
      isTrashed: () => false,
      getDescription: () => currentDesc,
      setDescription: jest.fn((d) => {
        currentDesc = d
      }),
    }
    const inboxFolder = {
      getId: () => 'inbox-id',
      getName: () => '00_Inbox',
      searchFiles: jest.fn(() => iter([inboxFile])),
    }
    currentParent = inboxFolder

    const rootDir = {
      getFoldersByName: (n) =>
        iter(
          n === '00_Inbox'
            ? [inboxFolder]
            : n === '02_Finance_Legal'
              ? [financeDir]
              : []
        ),
      createFolder: () => financeDir,
    }

    const driveUpdates = []
    global.Drive = {
      Files: {
        update: jest.fn((body, id) => {
          driveUpdates.push({ body, id })
        }),
      },
    }

    const indexedBackupFile = {
      getId: () => 'bak-1',
      getName: () => 'cam.png',
      getDescription: () => '[AI_INDEXED]',
      getMimeType: () => 'image/png',
      getParents: () => iter([backupDir]),
    }
    const treeIterator = {
      idx: 0,
      hasNext() {
        return true
      },
      next() {
        this.idx++
        return indexedBackupFile
      },
      getContinuationToken: () => 'cursor_bak_2',
    }
    global.DriveApp = {
      getRootFolder: () => rootDir,
      getFileById: (id) => (id === 'inbox-pdf-1' ? inboxFile : null),
      continueFileIterator: jest.fn(() => treeIterator),
      searchFiles: jest.fn(),
    }
    global.UrlFetchApp = {
      fetch: jest.fn(() =>
        makeResponse(
          200,
          geminiBody(
            JSON.stringify({
              canonicalDomain: '02_Finance_Legal',
              subLabel: 'Finance/Bills',
              organization: ['Spire Energy'],
              title: 'Natural Gas Bill',
              docDate: '2026-12-04',
              docKind: 'record',
              people: [],
              tags: ['utility-bill', 'utility', 'bill'],
              summary: 'Monthly gas bill.',
            })
          )
        )
      ),
    }

    // Scenario A: Pass 1 drains 00_Inbox ahead of blocked cursor, while Pass 2 still advances token
    processDriveFilesWithAiIngester()
    expect(currentName).toBe('2026-12-04 - Spire Energy - Natural Gas Bill.pdf')
    expect(currentParent).toBe(billsDir)
    expect(currentDesc).toContain('[AI_INDEXED:v2]')
    expect(driveUpdates[0].body.properties.ai_indexed).toBe('v2')
    expect(propStore.DRIVE_INGESTER_CONTINUATION_TOKEN).toBe('cursor_bak_2')

    // Scenario B: Same-run deduplication via seenFileIds when GitHub sync fails on an inbox file
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      githubToken: 'gh-tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      canonicalDomains: ['02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
    })
    delete propStore.DRIVE_INGESTER_CONTINUATION_TOKEN
    let retryDesc = ''
    const retryInboxFile = {
      getId: () => 'inbox-dup-1',
      getName: () => 'retry.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 128,
      getBlob: () => ({ getBytes: () => [9, 8] }),
      getLastUpdated: () => new Date('2026-12-04T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/inbox-dup-1',
      getParents: () => iter([inboxFolder]),
      getDescription: () => retryDesc,
    }
    inboxFolder.searchFiles = jest.fn(() => iter([retryInboxFile]))
    global.DriveApp.searchFiles = jest.fn(() => iter([retryInboxFile]))
    let fetchCalls = 0
    global.UrlFetchApp.fetch = jest.fn((url) => {
      if (
        String(url).startsWith('https://generativelanguage.googleapis.com/')
      ) {
        fetchCalls++
        return makeResponse(
          200,
          geminiBody(
            JSON.stringify({
              canonicalDomain: '02_Finance_Legal',
              subLabel: 'Finance/Bills',
              organization: ['Spire'],
              title: 'Retry Bill',
              docDate: '2026-12-04',
            })
          )
        )
      }
      // GitHub API fails -> forces retry without tagging
      return makeResponse(500, 'github down')
    })

    processDriveFilesWithAiIngester()
    expect(fetchCalls).toBe(1)

    // Scenario C: Pass 1 handles search error gracefully, and Pass 1 filling MAX_FILES_PER_RUN preserves continuation token
    propStore.DRIVE_INGESTER_CONTINUATION_TOKEN = 'cursor_keep_1'
    inboxFolder.searchFiles = jest.fn(() => {
      throw new Error('inbox search transient failure')
    })
    global.DriveApp.continueFileIterator = jest.fn(() =>
      iter([indexedBackupFile])
    )
    processDriveFilesWithAiIngester()
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not search configured inbox folder')
    )
    expect(propStore.DRIVE_INGESTER_CONTINUATION_TOKEN).toBeUndefined()

    propStore.DRIVE_INGESTER_CONTINUATION_TOKEN = 'cursor_keep_2'
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      githubToken: '',
      canonicalDomains: ['02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
    })
    global.DriveApp.continueFileIterator = jest.fn()
    const batchFiles = Array.from({ length: 10 }, (_, k) => ({
      getId: () => 'batch-' + k,
      getName: () => 'doc-' + k + '.pdf',
      setName: jest.fn(),
      moveTo: jest.fn(),
      getParents: () => iter([inboxFolder]),
      getMimeType: () => 'application/pdf',
      getSize: () => 64,
      getBlob: () => ({ getBytes: () => [1] }),
      getLastUpdated: () => new Date('2026-12-04T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/batch-' + k,
      isTrashed: () => false,
      getDescription: () => '',
      setDescription: jest.fn(),
    }))
    inboxFolder.searchFiles = jest.fn(() => iter(batchFiles))
    global.UrlFetchApp.fetch = jest.fn(() =>
      makeResponse(
        200,
        geminiBody(
          JSON.stringify({
            canonicalDomain: '02_Finance_Legal',
            subLabel: 'Finance/Bills',
            organization: ['Org'],
            title: 'Item',
            docDate: '2026-12-04',
          })
        )
      )
    )
    processDriveFilesWithAiIngester()
    expect(global.DriveApp.continueFileIterator).not.toHaveBeenCalled()
    expect(propStore.DRIVE_INGESTER_CONTINUATION_TOKEN).toBe('cursor_keep_2')
    jest.restoreAllMocks()
  })
})

describe('manual-upload cleanup, MD5 deduplication, in-place ISO naming, and root/domain-root auto-filing', () => {
  const mod = require('../src/index.js')
  const { processDriveFilesWithAiIngester } = require('../code.gs')

  const iter = (items) => {
    let i = 0
    return { hasNext: () => i < items.length, next: () => items[i++] }
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  test('getDriveIngesterConfig parses cleanup safety guards, empty exclusions, and PROTECTED_DRIVE_FOLDERS', () => {
    const { getDriveIngesterConfig } = require('../config.gs')

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: () => null,
      }),
    }
    const defaults = getDriveIngesterConfig()
    expect(defaults.excludedFolders).toEqual([
      'Device_Backups',
      'Device-Backups',
      'System_Archives',
      'Hardware_Licenses',
      'Historical_Archives',
    ])
    expect(defaults.protectedExcludedFolders).toEqual([])
    expect(defaults.cleanupDryRun).toBe(false)
    expect(defaults.maxCleanupTrashPerRun).toBe(10)
    expect(defaults.cleanupMinAgeMinutes).toBe(2)
    expect(defaults.ingestTabularContent).toBe(false)

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (k === 'EXCLUDED_DRIVE_FOLDERS')
            return 'Device_Backups, Custom_Dir'
          if (k === 'PROTECTED_DRIVE_FOLDERS')
            return 'Generated_Reports, custom_dir, Synced_Templates'
          if (k === 'DRIVE_INGESTER_CLEANUP_DRY_RUN') return 'TRUE'
          if (k === 'MAX_CLEANUP_TRASH_PER_RUN') return '99'
          if (k === 'CLEANUP_MIN_AGE_MINUTES') return '0'
          if (k === 'INGEST_TABULAR_CONTENT') return 'TRUE'
          return null
        },
      }),
    }
    const overrides = getDriveIngesterConfig()
    expect(overrides.excludedFolders).toEqual([
      'Device_Backups',
      'Custom_Dir',
      'Generated_Reports',
      'Synced_Templates',
    ])
    expect(overrides.protectedExcludedFolders).toEqual([
      'Generated_Reports',
      'custom_dir',
      'Synced_Templates',
    ])
    expect(overrides.cleanupDryRun).toBe(true)
    expect(overrides.maxCleanupTrashPerRun).toBe(50)
    expect(overrides.cleanupMinAgeMinutes).toBe(0)
    expect(overrides.ingestTabularContent).toBe(true)

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (k === 'MAX_CLEANUP_TRASH_PER_RUN') return '0'
          if (k === 'CLEANUP_MIN_AGE_MINUTES') return '-3'
          if (k === 'INGEST_TABULAR_CONTENT') return 'false'
          return null
        },
      }),
    }
    const lowClamped = getDriveIngesterConfig()
    expect(lowClamped.maxCleanupTrashPerRun).toBe(1)
    expect(lowClamped.cleanupMinAgeMinutes).toBe(0)
    expect(lowClamped.ingestTabularContent).toBe(false)

    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (k === 'MAX_CLEANUP_TRASH_PER_RUN') return 'not-a-number'
          if (k === 'CLEANUP_MIN_AGE_MINUTES') return 'nan'
          if (k === 'EXCLUDED_DRIVE_FOLDERS') return ' , '
          if (k === 'PROTECTED_DRIVE_FOLDERS') return ' , '
          return null
        },
      }),
    }
    const nanDefaults = getDriveIngesterConfig()
    expect(nanDefaults.maxCleanupTrashPerRun).toBe(10)
    expect(nanDefaults.cleanupMinAgeMinutes).toBe(2)
    expect(nanDefaults.excludedFolders).toContain('Device_Backups')
    expect(nanDefaults.protectedExcludedFolders).toEqual([])
  })

  test('MIME helpers, buildEligibleMimeQuery_, and OOXML/markdown/csv extraction', () => {
    const docx =
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const xlsx =
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    const pptx =
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'

    expect(mod.isOoxmlMime_(docx)).toBe(true)
    expect(mod.isOoxmlMime_(xlsx)).toBe(true)
    expect(mod.isOoxmlMime_(pptx)).toBe(true)
    expect(mod.isOoxmlMime_('application/pdf')).toBe(false)

    expect(mod.isEligibleDocumentMime_(docx, MimeType)).toBe(true)
    expect(mod.isEligibleDocumentMime_('text/markdown', MimeType)).toBe(true)
    expect(mod.isEligibleDocumentMime_('text/csv', MimeType)).toBe(true)
    expect(mod.isEligibleDocumentMime_('video/mp4', MimeType)).toBe(false)

    expect(mod.isBinaryCorruptCheckMime_('application/pdf')).toBe(true)
    expect(mod.isBinaryCorruptCheckMime_('image/jpeg')).toBe(true)
    expect(mod.isBinaryCorruptCheckMime_(docx)).toBe(true)
    expect(mod.isBinaryCorruptCheckMime_('text/csv')).toBe(false)
    expect(
      mod.isBinaryCorruptCheckMime_('application/vnd.google-apps.document')
    ).toBe(false)

    const q = mod.buildEligibleMimeQuery_()
    expect(q).toContain(docx)
    expect(q).toContain('application/vnd.google-apps.shortcut')

    expect(
      mod.extractFileContentText(
        {
          getName: () => 'notes.md',
          getMimeType: () => 'text/markdown',
          getBlob: () => ({ getDataAsString: () => '#Heading Body' }),
        },
        { MimeType }
      )
    ).toBe('#Heading Body')

    expect(
      mod.extractFileContentText(
        {
          getName: () => 'sheet.csv',
          getMimeType: () => 'text/csv',
          getBlob: () => ({ getDataAsString: () => 'a,b,1' }),
        },
        { MimeType },
        { ingestTabularContent: true }
      )
    ).toBe('a,b,1')
    expect(
      mod.extractFileContentText(
        {
          getName: () => 'sheet.csv',
          getMimeType: () => 'text/csv',
          getBlob: () => ({ getDataAsString: () => 'a,b,1' }),
        },
        { MimeType }
      )
    ).toBe('sheet.csv')

    const docxFile = {
      getName: () => 'contract.docx',
      getMimeType: () => docx,
      getBlob: () => ({ bytes: [] }),
    }
    expect(mod.extractOoxmlText_(docxFile, {}, 'contract.docx')).toBe(
      'contract.docx'
    )
    expect(
      mod.extractFileContentText(docxFile, {
        MimeType,
        Utilities: {
          unzip: () => [
            { getName: () => '[Content_Types].xml', getDataAsString: () => '' },
            {
              getName: () => 'word/document.xml',
              getDataAsString: () => '<w:p><w:t>Hello   World</w:t></w:p>',
            },
            {
              getName: () => 'ppt/slides/slide1.xml',
              getDataAsString: () => '<a:t>Slide One</a:t>',
            },
          ],
        },
      })
    ).toBe('Hello World Slide One')

    expect(
      mod.extractOoxmlText_(
        docxFile,
        { Utilities: { unzip: () => null } },
        'contract.docx'
      )
    ).toBe('contract.docx')

    expect(
      mod.extractOoxmlText_(
        docxFile,
        {
          Utilities: {
            unzip: () => [
              {
                getName: () => 'word/document.xml',
                getDataAsString: () => '<x/>',
              },
            ],
          },
        },
        'contract.docx'
      )
    ).toBe('contract.docx')

    expect(() =>
      mod.extractOoxmlText_(
        docxFile,
        {
          Utilities: {
            unzip: () => {
              throw new Error('corrupt zip')
            },
          },
        },
        'contract.docx'
      )
    ).toThrow('corrupt zip')
    expect(
      mod.extractFileContentText(
        docxFile,
        {
          MimeType,
          Utilities: {
            unzip: () => {
              throw new Error('corrupt zip')
            },
          },
        },
        { withStatus: true }
      )
    ).toEqual({ text: 'contract.docx', extractionFailed: true })

    // XLSX worksheets (shared strings + inline strings + numeric + formula stripping) and sharedStrings-only fallback
    const xlsxFile = {
      getName: () => 'budget.xlsx',
      getMimeType: () =>
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      getBlob: () => ({ bytes: [] }),
    }
    const xlsxSharedXml =
      '<sst><si><t>Vendor</t></si><si><t>Acme Utility</t></si></sst>'
    const xlsxSheetXml =
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="s"><v>0</v></c>' +
      '<c r="B1" t="s"><v>1</v></c>' +
      '<c r="C1"/>' +
      '<c r="D1" t="inlineStr"><is><t>March Bill</t></is></c>' +
      '<c r="E1"><f>SUM(A1:D1)</f><v>145.67</v></c>' +
      '</row></sheetData></worksheet>'
    expect(
      mod.extractFileContentText(
        xlsxFile,
        {
          MimeType,
          Utilities: {
            unzip: () => [
              {
                getName: () => 'xl/sharedStrings.xml',
                getDataAsString: () => xlsxSharedXml,
              },
              {
                getName: () => 'xl/worksheets/sheet1.xml',
                getDataAsString: () => xlsxSheetXml,
              },
            ],
          },
        },
        { ingestTabularContent: true }
      )
    ).toBe('Vendor Acme Utility March Bill 145.67')
    expect(
      mod.extractFileContentText(
        xlsxFile,
        {
          MimeType,
          Utilities: {
            unzip: () => [
              {
                getName: () => 'xl/sharedStrings.xml',
                getDataAsString: () => xlsxSharedXml,
              },
            ],
          },
        },
        { ingestTabularContent: true }
      )
    ).toBe('Vendor Acme Utility')
    expect(
      mod.extractFileContentText(
        xlsxFile,
        {
          MimeType,
          Utilities: {
            unzip: () => [
              {
                getName: () => 'xl/worksheets/sheet1.xml',
                getDataAsString: () =>
                  '<worksheet><sheetData><row><c r="A1" t="s"><v>99</v></c><c r="B1" t="s"></c></row></sheetData></worksheet>',
              },
            ],
          },
        },
        { ingestTabularContent: true }
      )
    ).toBe('budget.xlsx')
    expect(mod.findXmlTagBlock_('<sheetData>', 'c', 0)).toBeNull()
    expect(mod.findXmlTagBlock_('<cell><c r="A1">ok</c>', 'c', 0).inner).toBe(
      'ok'
    )
    expect(mod.findXmlTagBlock_('<c r="A1">', 'c', 0)).toBeNull()
    expect(mod.findXmlTagBlock_('<c r="A1" t="s"><v>0', 'v', 0)).toBeNull()
    expect(
      mod.findXmlTagBlock_('<x:c r="A1">val</x:col></x:c >', 'c', 0).inner
    ).toBe('val</x:col>')
    expect(
      mod.extractXlsxCellValues_(
        '<x:worksheet><x:sheetData><x:row><x:c r="A1" t="s"><x:v>0</x:v ></x:c ></x:row></x:sheetData></x:worksheet>',
        ['SpacedTagValue']
      )
    ).toBe('SpacedTagValue')

    // Rich-text runs across shared strings & inlineStr concatenate before redaction (ignoring <rPh>)
    const richSharedXml =
      '<sst>' +
      '<si><r><t>alice</t></r><r><t>@example.org</t></r><rPh sb="0" eb="5"><t>ignored</t></rPh></si>' +
      '<si><r><t xml:space="preserve">Hello </t></r><r><t>World</t></r></si>' +
      '</sst>'
    const richSheetXml =
      '<x:worksheet><x:sheetData><x:row r="1">' +
      '<x:c r="A1" t="s"><x:v>0</x:v ></x:c >' +
      '<x:c r="B1" t="s"><x:v>1</x:v ></x:c >' +
      '<x:c r="C1" t="inlineStr"><x:is><x:r><x:t>123-</x:t></x:r><x:r><x:t>45-6789</x:t></x:r></x:is></x:c >' +
      '</x:row></x:sheetData></x:worksheet>'
    expect(
      mod.extractFileContentText(
        xlsxFile,
        {
          MimeType,
          Utilities: {
            unzip: () => [
              {
                getName: () => 'xl/sharedStrings.xml',
                getDataAsString: () => richSharedXml,
              },
              {
                getName: () => 'xl/worksheets/sheet1.xml',
                getDataAsString: () => richSheetXml,
              },
            ],
          },
        },
        { ingestTabularContent: true }
      )
    ).toBe('[REDACTED_EMAIL] Hello World [REDACTED_SSN]')
  })

  test('trashZeroByteCorruptBinary_, trashIfBrokenShortcut_, and trashIfExactMd5DuplicateInFolder_', () => {
    const zeroPdf = {
      getName: () => 'empty.pdf',
      getSize: () => 0,
      setTrashed: jest.fn(),
    }
    expect(mod.trashZeroByteCorruptBinary_(zeroPdf, 'application/pdf')).toBe(
      true
    )
    expect(zeroPdf.setTrashed).toHaveBeenCalledWith(true)

    expect(mod.trashZeroByteCorruptBinary_(null, 'application/pdf')).toBe(false)
    expect(
      mod.trashZeroByteCorruptBinary_(
        { getSize: () => 0, setTrashed: jest.fn() },
        'text/plain'
      )
    ).toBe(false)
    expect(
      mod.trashZeroByteCorruptBinary_({ getSize: () => 0 }, 'application/pdf')
    ).toBe(false)
    expect(
      mod.trashZeroByteCorruptBinary_(
        { getSize: () => '', setTrashed: jest.fn() },
        'application/pdf'
      )
    ).toBe(false)
    expect(
      mod.trashZeroByteCorruptBinary_(
        { getSize: () => 128, setTrashed: jest.fn() },
        'application/pdf'
      )
    ).toBe(false)
    expect(
      mod.trashZeroByteCorruptBinary_(
        { getSize: () => 0, setTrashed: jest.fn() },
        'application/pdf'
      )
    ).toBe(true)

    const zeroGdoc = {
      getName: () => 'Living Notes',
      getSize: () => 0,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashZeroByteCorruptBinary_(
        zeroGdoc,
        'application/vnd.google-apps.document'
      )
    ).toBe(false)
    expect(zeroGdoc.setTrashed).not.toHaveBeenCalled()

    const scMime = 'application/vnd.google-apps.shortcut'
    expect(
      mod.trashIfBrokenShortcut_({ getMimeType: () => 'application/pdf' }, {})
    ).toBe('not-shortcut')
    expect(mod.trashIfBrokenShortcut_({ getMimeType: () => scMime }, {})).toBe(
      'skipped'
    )

    const broken404 = {
      getId: () => 'sc-404',
      getMimeType: () => scMime,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfBrokenShortcut_(broken404, {
        Drive: {
          Files: {
            get: (id) => {
              if (id === 'sc-404')
                return { shortcutDetails: { targetId: 't1' } }
              throw new Error('404 File not found')
            },
          },
        },
      })
    ).toBe('skipped')
    expect(broken404.setTrashed).not.toHaveBeenCalled()

    // Resource-keyed shortcut: trashed=true target gets trashed; non-trashed/error skipped
    const rkTrashedSc = {
      getId: () => 'sc-rk',
      getMimeType: () => scMime,
      setTrashed: jest.fn(),
    }
    const rkFetch = jest.fn(() =>
      makeResponse(200, JSON.stringify({ id: 't-rk', trashed: true }))
    )
    expect(
      mod.trashIfBrokenShortcut_(rkTrashedSc, {
        Drive: {
          Files: {
            get: (id) => {
              if (id === 'sc-rk') {
                return {
                  shortcutDetails: {
                    targetId: 't-rk',
                    targetResourceKey: 'rk-1',
                  },
                }
              }
              throw new Error('404 Not found without resource key')
            },
          },
        },
        UrlFetchApp: { fetch: rkFetch },
        ScriptApp: { getOAuthToken: () => 'tok-123' },
      })
    ).toBe('trashed')
    expect(rkFetch).toHaveBeenCalledWith(
      expect.stringContaining('t-rk'),
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Goog-Drive-Resource-Keys': 't-rk/rk-1',
        }),
      })
    )
    expect(rkTrashedSc.setTrashed).toHaveBeenCalledWith(true)

    const rkFetchErr = {
      getId: () => 'sc-rk2',
      getMimeType: () => scMime,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfBrokenShortcut_(rkFetchErr, {
        Drive: {
          Files: {
            get: (id) => {
              if (id === 'sc-rk2') {
                return {
                  shortcutDetails: {
                    targetId: 't-rk2',
                    targetResourceKey: 'rk-2',
                  },
                }
              }
              throw new Error('404')
            },
          },
        },
        UrlFetchApp: {
          fetch: () => {
            throw new Error('network error')
          },
        },
        ScriptApp: { getOAuthToken: () => 'tok-123' },
      })
    ).toBe('skipped')
    expect(
      mod.trashIfBrokenShortcut_(rkFetchErr, {
        Drive: {
          Files: {
            get: (id) => {
              if (id === 'sc-rk2') {
                return {
                  shortcutDetails: {
                    targetId: 't-rk2',
                    targetResourceKey: 'rk-2',
                  },
                }
              }
              throw new Error('404')
            },
          },
        },
      })
    ).toBe('skipped')

    const trashedTargetSc = {
      getId: () => 'sc-tr',
      getMimeType: () => scMime,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfBrokenShortcut_(trashedTargetSc, {
        Drive: {
          Files: {
            get: (id) =>
              id === 'sc-tr'
                ? { shortcutDetails: { targetId: 't-tr' } }
                : { id: 't-tr', trashed: true },
          },
        },
      })
    ).toBe('trashed')

    const healthySc = {
      getId: () => 'sc-ok',
      getMimeType: () => scMime,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfBrokenShortcut_(healthySc, {
        Drive: {
          Files: {
            get: (id) =>
              id === 'sc-ok'
                ? { shortcutDetails: { targetId: 't-ok' } }
                : { id: 't-ok', trashed: false },
          },
        },
      })
    ).toBe('skipped')
    expect(healthySc.setTrashed).not.toHaveBeenCalled()

    expect(
      mod.trashIfBrokenShortcut_(healthySc, {
        Drive: {
          Files: {
            get: () => ({ shortcutDetails: {} }),
          },
        },
      })
    ).toBe('skipped')
    expect(
      mod.trashIfBrokenShortcut_(healthySc, {
        Drive: {
          Files: {
            get: (id) => {
              if (id === 'sc-ok') return { shortcutDetails: { targetId: 't5' } }
              throw new Error('500 Backend Error')
            },
          },
        },
      })
    ).toBe('skipped')
    expect(
      mod.trashIfBrokenShortcut_(healthySc, {
        Drive: {
          Files: {
            get: () => {
              throw new Error('permission err')
            },
          },
        },
      })
    ).toBe('skipped')

    // MD5 deduplication
    expect(mod.trashIfExactMd5DuplicateInFolder_(null, 'dir-1', {})).toBe(false)
    const md5 = 'a'.repeat(32)
    const dupFile = {
      getId: () => 'f-dup',
      getName: () => 'dup.pdf',
      setTrashed: jest.fn(),
    }
    const dupListMock = jest.fn(() => ({
      files: [
        { id: 'f-dup', md5Checksum: md5, size: '512' },
        { id: 'f-keep', md5Checksum: md5, size: '512' },
      ],
    }))
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(dupFile, 'dir-1', {
        Drive: {
          Files: {
            get: () => ({ id: 'f-dup', md5Checksum: md5, size: '512' }),
            list: dupListMock,
          },
        },
      })
    ).toBe(true)
    expect(dupFile.setTrashed).toHaveBeenCalledWith(true)
    expect(dupListMock).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "'dir-1' in parents and trashed = false",
        fields: 'nextPageToken,files(id,name,md5Checksum,size)',
        pageSize: 100,
      })
    )
    expect(dupListMock.mock.calls[0][0].q).not.toContain('md5Checksum')

    // Pagination across nextPageToken
    const pagedDupFile = {
      getId: () => 'f-paged-dup',
      getName: () => 'paged_dup.pdf',
      setTrashed: jest.fn(),
    }
    const pagedListMock = jest.fn((req) => {
      if (!req.pageToken) {
        return {
          files: [{ id: 'f-other', md5Checksum: 'b'.repeat(32), size: '512' }],
          nextPageToken: 'tok-2',
        }
      }
      expect(req.pageToken).toBe('tok-2')
      return {
        files: [{ id: 'f-keep-p2', md5Checksum: md5, size: '512' }],
      }
    })
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(pagedDupFile, 'dir-p', {
        Drive: {
          Files: {
            get: () => ({ id: 'f-paged-dup', md5Checksum: md5, size: '512' }),
            list: pagedListMock,
          },
        },
      })
    ).toBe(true)
    expect(pagedListMock).toHaveBeenCalledTimes(4)
    expect(pagedDupFile.setTrashed).toHaveBeenCalledWith(true)

    // Re-read race check: skips trash if file checksum changes between match and trash
    let raceGetCalls = 0
    const racedDupFile = {
      getId: () => 'f-race',
      getName: () => 'edited_mid_sweep.pdf',
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(racedDupFile, 'dir-r', {
        Drive: {
          Files: {
            get: () => {
              raceGetCalls++
              return {
                id: 'f-race',
                md5Checksum: raceGetCalls === 1 ? md5 : 'c'.repeat(32),
                size: '512',
              }
            },
            list: () => ({
              files: [{ id: 'f-twin', md5Checksum: md5, size: '512' }],
            }),
          },
        },
      })
    ).toBe(false)
    expect(racedDupFile.setTrashed).not.toHaveBeenCalled()

    const uniqueFile = {
      getId: () => 'f-uniq',
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(uniqueFile, 'dir-1', {
        Drive: {
          Files: {
            get: () => ({ id: 'f-uniq', md5Checksum: 'bad', size: '512' }),
            list: jest.fn(),
          },
        },
      })
    ).toBe(false)
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(uniqueFile, 'dir-1', {
        Drive: {
          Files: {
            get: () => ({ id: 'f-uniq', md5Checksum: md5, size: '512' }),
            list: () => ({ files: null }),
          },
        },
      })
    ).toBe(false)
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(uniqueFile, 'dir-1', {
        Drive: {
          Files: {
            get: () => {
              throw new Error('api err')
            },
            list: jest.fn(),
          },
        },
      })
    ).toBe(false)
  })

  test('canonical filename guards, conflict stripping, and root/domain-root/in-place cleanup', () => {
    expect(mod.stripSyncConflictSuffix_('scan0001 (case conflict) (1)')).toBe(
      'scan0001 (1)'
    )
    expect(
      mod.stripSyncConflictSuffix_('tax (Conflicted Copy 2026-12-06)')
    ).toBe('tax')
    expect(mod.stripSyncConflictSuffix_('unclosed (case conflict')).toBe(
      'unclosed (case conflict'
    )

    expect(mod.hasReservedOrConflictName_('ok.pdf')).toBe(false)
    expect(mod.hasReservedOrConflictName_('bad\x01name.pdf')).toBe(true)
    expect(mod.hasReservedOrConflictName_('scan (Case Conflict).pdf')).toBe(
      true
    )

    expect(mod.isOpaqueStem_('')).toBe(true)
    expect(mod.isOpaqueStem_('scan')).toBe(true)
    expect(mod.isOpaqueStem_('scan_001')).toBe(true)
    expect(mod.isOpaqueStem_('Document_001')).toBe(true)
    expect(mod.isOpaqueStem_('Scan 123')).toBe(true)
    expect(mod.isOpaqueStem_('1234-abcd')).toBe(true)
    expect(mod.isOpaqueStem_('Document Retention Policy')).toBe(false)
    expect(mod.isOpaqueStem_('My Test Doc')).toBe(false)

    // Conflict marker placed after extension retains clean .pdf extension
    expect(
      mod.formatInboxCanonicalFilename(
        'Receipt.pdf (Case Conflict)',
        'application/pdf',
        { docDate: '2026-12-06', organization: ['Acme'], title: 'Receipt' },
        null,
        {}
      )
    ).toBe('2026-12-06 - Acme - Receipt.pdf')

    // Lossless sharded ai_orig_name for long filenames & oversized cap guard
    const longOrig = 'Very_Long_Original_Upload_Name_'.repeat(5) + '.pdf'
    const shardedProps = {}
    expect(mod.assignOriginalNameProperties_(shardedProps, longOrig)).toBe(true)
    expect(
      shardedProps.ai_orig_name +
        (shardedProps.ai_orig_name_1 || '') +
        (shardedProps.ai_orig_name_2 || '')
    ).toBe(longOrig)
    const absurdOrig = 'x'.repeat(2200) + '.pdf'
    expect(mod.canStoreFullOriginalName_(absurdOrig)).toBe(false)
    expect(mod.assignOriginalNameProperties_({}, absurdOrig)).toBe(false)
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        {
          getName: () => absurdOrig,
          getMimeType: () => 'application/pdf',
          setName: jest.fn(),
        },
        { docDate: '2026-12-06', organization: ['IRS'], title: 'Short' },
        {}
      )
    ).toEqual({ moved: false, renamed: false })
    expect(
      mod.applyDualLayerTagsToDriveFile(
        {
          getId: () => 'over-1',
          getName: () => 'short.pdf',
          getDescription: () => '[AI_INDEXED]',
          setDescription: jest.fn(),
        },
        { canonicalDomain: '01_Household', originalName: absurdOrig },
        { Drive: { Files: { update: jest.fn() } } }
      )
    ).toBe(false)

    expect(mod.isIsoCanonicalBinaryName_('noext')).toBe(false)
    expect(mod.isIsoCanonicalBinaryName_('file.weird_ext_toolong!')).toBe(false)
    expect(mod.isIsoCanonicalBinaryName_('not-a-date - Org - Sub.pdf')).toBe(
      false
    )
    expect(mod.isIsoCanonicalBinaryName_('2026-12-02 - Org.pdf')).toBe(false)
    expect(
      mod.isIsoCanonicalBinaryName_('2026-12-02 - KPMG - Offer Letter.pdf')
    ).toBe(true)
    expect(
      mod.isIsoCanonicalBinaryName_('2026-12-02 - T-Mobile - Bill.pdf')
    ).toBe(true)

    expect(mod.isAlreadyCanonicalDriveFilename_('', 'application/pdf')).toBe(
      false
    )
    expect(
      mod.isAlreadyCanonicalDriveFilename_(
        'Report_12345.pdf',
        'application/pdf'
      )
    ).toBe(true)
    expect(
      mod.isAlreadyCanonicalDriveFilename_(
        'Report_12345 (v2).pdf',
        'application/pdf'
      )
    ).toBe(true)
    expect(
      mod.isAlreadyCanonicalDriveFilename_(
        'House Handbook',
        'application/vnd.google-apps.document'
      )
    ).toBe(true)
    expect(
      mod.isAlreadyCanonicalDriveFilename_(
        'Untitled',
        'application/vnd.google-apps.document'
      )
    ).toBe(false)

    // Root and canonical domain root resolution
    const rootFolder = {
      getId: () => 'my-root',
      getName: () => 'My Drive',
      getFoldersByName: () => iter([]),
    }
    expect(mod.resolveConfiguredRootFolder_(null, null)).toBeNull()
    expect(
      mod.resolveConfiguredRootFolder_(
        { driveRootFolderName: 'Sub' },
        { getRootFolder: () => rootFolder },
        { rethrow: false }
      )
    ).toBeNull()
    expect(
      mod.resolveConfiguredRootFolder_(
        {},
        {
          getRootFolder: () => {
            throw new Error('root fail')
          },
        }
      )
    ).toBeNull()
    expect(() =>
      mod.resolveConfiguredRootFolder_(
        {},
        {
          getRootFolder: () => {
            throw new Error('root fail')
          },
        },
        { rethrow: true }
      )
    ).toThrow('root fail')

    const looseRootFile = { getParents: () => iter([rootFolder]) }
    expect(
      mod.isFileDirectlyInConfiguredRoot_(
        looseRootFile,
        {},
        { getRootFolder: () => rootFolder }
      )
    ).toBe(true)
    expect(
      mod.isFileDirectlyInConfiguredRoot_(
        looseRootFile,
        {},
        { getRootFolder: () => null }
      )
    ).toBe(false)
    expect(
      mod.isFileDirectlyInConfiguredRoot_(
        looseRootFile,
        {},
        { getRootFolder: () => ({}) }
      )
    ).toBe(false)
    expect(
      mod.isFileDirectlyInConfiguredRoot_(
        { getParents: () => iter([{ getName: () => 'X' }]) },
        {},
        { getRootFolder: () => rootFolder }
      )
    ).toBe(false)

    const workDirNoId = {
      getName: () => '06_Work_Career',
      getParents: () => iter([{ getName: () => 'My Drive' }]),
    }
    const workDirWithId = {
      getId: () => 'work-dir',
      getName: () => '06_Work_Career',
      getParents: () => iter([rootFolder]),
    }
    const nestedFakeDomain = {
      getId: () => 'fake-work',
      getName: () => '06_Work_Career',
      getParents: () =>
        iter([{ getId: () => 'other-parent', getName: () => 'Archive' }]),
    }
    expect(
      mod.getDirectCanonicalDomainParent_(
        { getParents: () => iter([workDirNoId]) },
        { canonicalDomains: ['06_Work_Career'] },
        { getRootFolder: () => ({ getName: () => 'My Drive' }) }
      )
    ).toBe('06_Work_Career')
    expect(
      mod.getDirectCanonicalDomainParent_(
        { getParents: () => iter([workDirWithId]) },
        { canonicalDomains: ['06_Work_Career'] },
        { getRootFolder: () => rootFolder }
      )
    ).toBe('06_Work_Career')
    expect(
      mod.getDirectCanonicalDomainParent_(
        { getParents: () => iter([nestedFakeDomain]) },
        { canonicalDomains: ['06_Work_Career'] },
        { getRootFolder: () => rootFolder }
      )
    ).toBe('')

    // autoFileInboxItem moves canonical filename from 06_Work_Career root preserving name, and finds destination ID
    const careerSearchDir = {
      getId: () => 'cs-dir',
      getName: () => 'Career_Search',
      getFilesByName: () => iter([]),
    }
    workDirWithId.getFoldersByName = (n) =>
      iter(n === 'Career_Search' ? [careerSearchDir] : [])
    workDirWithId.createFolder = () => careerSearchDir
    rootFolder.getFoldersByName = (n) =>
      iter(n === '06_Work_Career' ? [workDirWithId] : [])
    rootFolder.createFolder = () => workDirWithId

    expect(
      mod.findAutoFileDestinationId_(
        { canonicalDomain: '01_Household', subLabel: 'Work/Career' },
        '06_Work_Career',
        { canonicalDomains: ['01_Household', '06_Work_Career'] },
        { getRootFolder: () => rootFolder }
      )
    ).toBe('cs-dir')

    let offerParent = workDirWithId
    const offerName = '2026-12-02 - KPMG - Offer Letter.pdf'
    const offerFile = {
      getName: () => offerName,
      getMimeType: () => 'application/pdf',
      getParents: () => iter([offerParent]),
      setName: jest.fn(),
      moveTo: jest.fn((d) => {
        offerParent = d
      }),
    }
    const moveRes = mod.autoFileInboxItem(
      offerFile,
      {
        canonicalDomain: '01_Household',
        subLabel: 'Work/Career',
        organization: ['KPMG'],
        title: 'Different',
      },
      { canonicalDomains: ['01_Household', '06_Work_Career'] },
      { DriveApp: { getRootFolder: () => rootFolder } }
    )
    expect(moveRes).toEqual({
      moved: true,
      domain: '06_Work_Career',
      subfolder: 'Career_Search',
      fileName: offerName,
    })
    expect(offerFile.setName).not.toHaveBeenCalled()
    expect(offerParent).toBe(careerSearchDir)

    // normalizeManualCanonicalFileInPlace_ branches
    expect(mod.normalizeManualCanonicalFileInPlace_(null, {}, {})).toEqual({
      moved: false,
      renamed: false,
    })
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        {
          getName: () => offerName,
          getMimeType: () => 'application/pdf',
          setName: jest.fn(),
        },
        {},
        {}
      )
    ).toEqual({ moved: false, renamed: false })
    const alreadyMatchesDest = {
      getName: () => '2026-12-06 - Acme - Bill.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([]),
      setName: jest.fn(),
    }
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        alreadyMatchesDest,
        { docDate: '2026-12-06', organization: ['Acme'], title: 'Bill' },
        {}
      )
    ).toEqual({ moved: false, renamed: false })
    const busySub = {
      getName: () => 'Taxes',
      getParents: () => iter([canonDomForSub]),
      getFilesByName: () => ({ hasNext: () => true }),
    }
    const cappedManual = {
      getName: () => 'scan (case conflict).pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([busySub]),
      setName: jest.fn(),
    }
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        cappedManual,
        { docDate: '2026-12-06', organization: ['IRS'], title: 'Notice' },
        {}
      )
    ).toEqual({ moved: false, reason: 'collision-cap-exhausted' })
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        {
          getName: () => 'Document',
          getMimeType: () => 'application/vnd.google-apps.document',
          getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
          getParents: () => iter([]),
          setName: jest.fn(),
        },
        { docKind: 'evergreen', originalName: 'Document' },
        {}
      )
    ).toEqual({ moved: false, renamed: false })
    const evergreenPdf = {
      getName: () => 'scan01.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([]),
      setName: jest.fn(),
    }
    expect(
      mod.normalizeManualCanonicalFileInPlace_(
        evergreenPdf,
        { docKind: 'evergreen', organization: ['Acme'], title: 'Guide' },
        {}
      )
    ).toEqual({
      moved: false,
      renamed: true,
      fileName: '2026-12-06 - Acme - Guide.pdf',
    })

    const errFilingFile = {
      getId: () => 'err-filing-1',
      getName: () => 'scan_err.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () =>
        iter([{ getId: () => 'nested-inb', getName: () => '00_Inbox' }]),
      setDescription: jest.fn(),
    }
    const errFilingProps = {
      getProperty: () => null,
      setProperty: jest.fn(),
      deleteProperty: jest.fn(),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        errFilingFile,
        { canonicalDomain: '01_Household', title: 'Err' },
        'scan_err.pdf',
        { canonicalDomains: ['01_Household'], inboxFolderName: '00_Inbox' },
        {
          DriveApp: {
            getRootFolder: () => {
              throw new Error('transient inbox lookup failure')
            },
          },
        },
        errFilingProps
      )
    ).toBe(false)

    // In-place rename of manual upload inside canonical subfolder + same-name edge check
    const propsMap = {}
    const props = {
      getProperty: (k) => propsMap[k] || null,
      setProperty: (k, v) => {
        propsMap[k] = String(v)
      },
      deleteProperty: (k) => {
        delete propsMap[k]
      },
    }
    // Direct domain parent reconciles incompatible subLabel while preserving compatible ones
    expect(
      mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '02_Finance_Legal', subLabel: 'Finance/Taxes' },
        '06_Work_Career',
        { canonicalDomains: ['02_Finance_Legal', '06_Work_Career'] }
      )
    ).toEqual({
      canonicalDomain: '06_Work_Career',
      subLabel: 'Work/Career',
    })
    expect(
      mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '06_Work_Career', subLabel: 'Work/Career' },
        '06_Work_Career',
        { canonicalDomains: ['06_Work_Career'] }
      )
    ).toEqual({
      canonicalDomain: '06_Work_Career',
      subLabel: 'Work/Career',
    })
    expect(
      mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '06_Work_Career', subLabel: 'custom/match' },
        '06_Work_Career',
        {
          canonicalDomains: ['06_Work_Career'],
          customSublabelFolderMap: { 'custom/match': 'Career_Search' },
        }
      ).subLabel
    ).toBe('custom/match')

    const canonDomForSub = {
      getId: () => 'fin-dom-1',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([]),
    }
    const taxesSub = {
      getId: () => 'taxes-sub',
      getName: () => 'Taxes',
      getFilesByName: () => iter([]),
      getParents: () => iter([canonDomForSub]),
    }
    let manualName = 'scan0001 (case conflict).pdf'
    let manualDesc = ''
    const driveUpdates = []
    const manualSubFile = {
      getId: () => 'manual-sub-1',
      getName: () => manualName,
      setName: jest.fn((n) => {
        manualName = n
      }),
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([taxesSub]),
      getDescription: () => manualDesc,
      setDescription: jest.fn((d) => {
        manualDesc = d
      }),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        manualSubFile,
        {
          canonicalDomain: '02_Finance_Legal',
          subLabel: 'Finance/Taxes',
          docDate: '2026-12-06',
          organization: ['IRS'],
          title: 'Notice',
        },
        'scan0001 (case conflict).pdf',
        { canonicalDomains: ['02_Finance_Legal'], inboxFolderName: '00_Inbox' },
        {
          DriveApp: { getRootFolder: () => rootFolder },
          Drive: {
            Files: {
              update: (body, id) => driveUpdates.push({ body, id }),
            },
          },
          Utilities: { formatDate: () => '2026-12-06' },
        },
        props
      )
    ).toBe(true)
    expect(manualName).toBe('2026-12-06 - IRS - Notice.pdf')
    expect(driveUpdates[0].body.properties.ai_orig_name).toBe(
      'scan0001 (case conflict).pdf'
    )

    // completeFileFilingAndTagging_ covers collision-cap-exhausted from normalizeManualCanonicalFileInPlace_
    const cappedManualWithId = Object.assign({}, cappedManual, {
      getId: () => 'capped-manual-1',
      getDescription: () => '',
      setDescription: jest.fn(),
    })
    expect(
      mod.completeFileFilingAndTagging_(
        cappedManualWithId,
        { docDate: '2026-12-06', organization: ['IRS'], title: 'Notice' },
        'scan (case conflict).pdf',
        { canonicalDomains: ['02_Finance_Legal'], inboxFolderName: '00_Inbox' },
        { DriveApp: { getRootFolder: () => rootFolder } },
        props
      )
    ).toBe(false)

    // Retry guard: if pending file was moved into a protected excluded folder, skip in-place rename
    const templateDir = {
      getId: () => 'template-dir',
      getName: () => 'Synced_Templates',
      getParents: () => iter([canonDomForSub]),
    }
    const movedToTemplateFile = {
      getId: () => 'moved-template-1',
      getName: () => 'raw_template_notes.md',
      setName: jest.fn(),
      getMimeType: () => 'text/markdown',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([templateDir]),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        movedToTemplateFile,
        { canonicalDomain: '02_Finance_Legal', title: 'Moved' },
        'raw_template_notes.md',
        {
          canonicalDomains: ['02_Finance_Legal'],
          inboxFolderName: '00_Inbox',
          protectedExcludedFolders: ['Synced_Templates'],
        },
        {
          DriveApp: { getRootFolder: () => rootFolder },
          Drive: { Files: { update: jest.fn() } },
        },
        props
      )
    ).toBe(true)
    expect(movedToTemplateFile.setName).not.toHaveBeenCalled()
  })

  test('processDriveFilesWithAiIngester runner cleans shortcuts/0-byte/MD5-dups and auto-files loose domain-root + manual subfolder uploads', () => {
    const { appendMarkdownEntryToGitHubRepo } = require('../gitHubSync.gs')
    global.appendMarkdownEntryToGitHubRepo = appendMarkdownEntryToGitHubRepo
    const propStore = {}
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => propStore[k] || null,
        setProperty: (k, v) => {
          propStore[k] = String(v)
        },
        deleteProperty: (k) => {
          delete propStore[k]
        },
      }),
    }
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = MimeType
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: jest.fn(() => '2026-12-06'),
      base64Encode: (b) => Buffer.from(b).toString('base64'),
      base64Decode: (s) => Buffer.from(s, 'base64'),
      newBlob: (v) => ({
        getBytes: () => Buffer.from(v),
        getDataAsString: () => Buffer.from(v).toString('utf8'),
      }),
    }
    global.DocumentApp = { openById: jest.fn() }
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      githubToken: 'gh-tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      canonicalDomains: ['02_Finance_Legal', '06_Work_Career'],
      inboxFolderName: '00_Inbox',
      noteLogSharding: 'quarterly',
      protectedExcludedFolders: ['Generated_Reports'],
    })

    let rootDir
    const inboxDir = {
      getId: () => 'inb-id',
      getName: () => '00_Inbox',
      getParents: () => iter([rootDir]),
    }
    const billsDir = {
      getId: () => 'bills-id',
      getName: () => 'Bills',
      getFilesByName: () => iter([]),
    }
    const taxesDir = {
      getId: () => 'taxes-id',
      getName: () => 'Taxes',
      getFilesByName: () => iter([]),
    }
    const careerDir = {
      getId: () => 'career-id',
      getName: () => 'Career_Search',
      getFilesByName: () => iter([]),
    }
    const finDir = {
      getId: () => 'fin-id',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([rootDir]),
      getFoldersByName: (n) =>
        iter(n === 'Bills' ? [billsDir] : n === 'Taxes' ? [taxesDir] : []),
      createFolder: () => billsDir,
    }
    const workDir = {
      getId: () => 'work-id',
      getName: () => '06_Work_Career',
      getParents: () => iter([rootDir]),
      getFoldersByName: (n) => iter(n === 'Career_Search' ? [careerDir] : []),
      createFolder: () => careerDir,
    }
    billsDir.getParents = () => iter([finDir])
    taxesDir.getParents = () => iter([finDir])
    careerDir.getParents = () => iter([workDir])
    rootDir = {
      getId: () => 'root-id',
      getName: () => 'My Drive',
      getFoldersByName: (n) =>
        iter(
          n === '00_Inbox'
            ? [inboxDir]
            : n === '02_Finance_Legal'
              ? [finDir]
              : n === '06_Work_Career'
                ? [workDir]
                : []
        ),
      createFolder: () => finDir,
    }

    const md5InboxDup = 'b'.repeat(32)
    const md5SubDup = 'c'.repeat(32)
    const runnerOldDate = new Date(Date.now() - 60 * 60 * 1000)
    const brokenSc = {
      getId: () => 'sc-broken',
      getName: () => 'Broken Shortcut',
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      getLastUpdated: () => runnerOldDate,
      getDescription: () => '',
      getParents: () => iter([inboxDir]),
      setTrashed: jest.fn(),
    }
    const inboxDupPdf = {
      getId: () => 'inb-dup',
      getName: () => 'duplicate_bill.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 256,
      getBlob: () => ({ getBytes: () => [1, 2] }),
      getLastUpdated: () => runnerOldDate,
      getDescription: () => '',
      getParents: () => iter([inboxDir]),
      setTrashed: jest.fn(),
    }
    let looseParent = workDir
    let looseName = '2026-12-02 - KPMG - Offer Letter.pdf'
    let looseDesc = ''
    const looseOffer = {
      getId: () => 'loose-offer',
      getName: () => looseName,
      setName: jest.fn((n) => {
        looseName = n
      }),
      moveTo: jest.fn((d) => {
        looseParent = d
      }),
      getMimeType: () => 'application/pdf',
      getSize: () => 512,
      getBlob: () => ({ getBytes: () => [3, 4] }),
      getLastUpdated: () => new Date('2026-12-02T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/loose-offer',
      isTrashed: () => false,
      getDescription: () => looseDesc,
      setDescription: jest.fn((d) => {
        looseDesc = d
      }),
      getParents: () => iter([looseParent]),
    }
    const zeroSubPdf = {
      getId: () => 'zero-sub',
      getName: () => 'broken_scan.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => runnerOldDate,
      getDescription: () => '',
      getParents: () => iter([taxesDir]),
      setTrashed: jest.fn(),
    }
    const subDupPdf = {
      getId: () => 'sub-dup',
      getName: () => 'already_here.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 128,
      getLastUpdated: () => runnerOldDate,
      getDescription: () => '',
      getParents: () => iter([taxesDir]),
      setTrashed: jest.fn(),
    }
    let manualName = 'scan99 (case conflict).pdf'
    let manualDesc = ''
    const manualUpload = {
      getId: () => 'man-up',
      getName: () => manualName,
      setName: jest.fn((n) => {
        manualName = n
      }),
      getMimeType: () => 'application/pdf',
      getSize: () => 333,
      getBlob: () => ({ getBytes: () => [7, 8] }),
      getLastUpdated: () => runnerOldDate,
      getUrl: () => 'https://drive.google.com/file/d/man-up',
      isTrashed: () => false,
      getDescription: () => manualDesc,
      setDescription: jest.fn((d) => {
        manualDesc = d
      }),
      getParents: () => iter([taxesDir]),
    }

    const reportsDir = {
      getId: () => 'reports-id',
      getName: () => 'Generated_Reports',
      getParents: () => iter([finDir]),
    }
    const zeroExcludedPdf = {
      getId: () => 'excl-zero',
      getName: () => 'dashboard_export.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getDescription: () => '',
      getParents: () => iter([reportsDir]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
    }
    const driveUpdates = []
    global.Drive = {
      Files: {
        get: jest.fn((id) => {
          if (id === 'sc-broken')
            return { shortcutDetails: { targetId: 'missing' } }
          if (id === 'missing') return { id: 'missing', trashed: true }
          if (id === 'inb-dup')
            return { id, md5Checksum: md5InboxDup, size: '256' }
          if (id === 'sub-dup')
            return { id, md5Checksum: md5SubDup, size: '128' }
          return { id, md5Checksum: '', size: '0' }
        }),
        list: jest.fn(({ q }) => {
          expect(String(q)).not.toContain('md5Checksum')
          if (String(q).includes('bills-id')) {
            return {
              files: [
                { id: 'existing-bill', md5Checksum: md5InboxDup, size: '256' },
              ],
            }
          }
          if (String(q).includes('taxes-id')) {
            return {
              files: [
                { id: 'existing-tax', md5Checksum: md5SubDup, size: '128' },
              ],
            }
          }
          return { files: [] }
        }),
        update: jest.fn((body, id) => driveUpdates.push({ body, id })),
      },
    }

    inboxDir.searchFiles = jest.fn(() => iter([brokenSc, inboxDupPdf]))
    global.DriveApp = {
      getRootFolder: () => rootDir,
      getFileById: (id) => (id === 'loose-offer' ? looseOffer : manualUpload),
      searchFiles: jest.fn((q) =>
        String(q).includes('work-id')
          ? iter([looseOffer])
          : iter([zeroExcludedPdf, zeroSubPdf, subDupPdf, manualUpload])
      ),
    }

    const githubCommits = []
    global.UrlFetchApp = {
      fetch: jest.fn((url, opts) => {
        const u = String(url)
        if (u.startsWith('https://generativelanguage.googleapis.com/')) {
          if (opts.payload.includes('duplicate_bill.pdf')) {
            return makeResponse(
              200,
              geminiBody(
                JSON.stringify({
                  canonicalDomain: '02_Finance_Legal',
                  subLabel: 'Finance/Bills',
                  organization: ['Acme'],
                  title: 'Bill',
                  docDate: '2026-12-06',
                })
              )
            )
          }
          if (opts.payload.includes('Offer Letter')) {
            return makeResponse(
              200,
              geminiBody(
                JSON.stringify({
                  canonicalDomain: '02_Finance_Legal',
                  subLabel: 'Work/Career',
                  organization: ['KPMG'],
                  title: 'Offer',
                  docDate: '2026-12-02',
                })
              )
            )
          }
          return makeResponse(
            200,
            geminiBody(
              JSON.stringify({
                canonicalDomain: '02_Finance_Legal',
                subLabel: 'Finance/Taxes',
                organization: ['IRS'],
                title: 'Tax Notice',
                docDate: '2026-12-06',
                summary: 'Notice summary.',
              })
            )
          )
        }
        if (opts && opts.method === 'get') {
          return makeResponse(404, '{}')
        }
        githubCommits.push(u)
        return makeResponse(201, '{}')
      }),
    }

    processDriveFilesWithAiIngester()

    expect(brokenSc.setTrashed).toHaveBeenCalledWith(true)
    expect(inboxDupPdf.setTrashed).toHaveBeenCalledWith(true)
    expect(zeroSubPdf.setTrashed).toHaveBeenCalledWith(true)
    expect(subDupPdf.setTrashed).toHaveBeenCalledWith(true)
    // Excluded Generated_Reports subtree is never trashed or renamed even at 0 bytes
    expect(zeroExcludedPdf.setTrashed).not.toHaveBeenCalled()
    expect(zeroExcludedPdf.setName).not.toHaveBeenCalled()

    // Loose file in 06_Work_Career respects folder domain, moves to Career_Search, and preserves canonical filename
    expect(looseParent).toBe(careerDir)
    expect(looseOffer.setName).not.toHaveBeenCalled()
    expect(looseDesc).toContain('Domain: 06_Work_Career')
    expect(githubCommits).toEqual(
      expect.arrayContaining([
        expect.stringContaining('06_Work_Career/activity/2026-Q4.md'),
        expect.stringContaining('02_Finance_Legal/activity/2026-Q4.md'),
      ])
    )
    // Duplicate inbox upload NEVER committed to GitHub
    expect(githubCommits).toHaveLength(2)

    // Manual subfolder upload stripped (case conflict), ISO-renamed in place, and stored ai_orig_name
    expect(manualName).toBe('2026-12-06 - IRS - Tax Notice.pdf')
    expect(manualDesc).toContain('[AI_INDEXED:v2]')
    expect(
      driveUpdates.find((u) => u.id === 'man-up').body.properties.ai_orig_name
    ).toBe('scan99 (case conflict).pdf')

    // Reserve priority share: 50 indexed items in 00_Inbox stops at 35, leaving 15 slots for loose root/domain scan
    let inboxReadCount = 0
    const fiftyIndexedInbox = Array.from({ length: 50 }, (_, idx) => ({
      getId: () => 'idx-' + idx,
      getName: () => 'Already Indexed ' + idx,
      getMimeType: () => 'application/pdf',
      getDescription: () => '[AI_INDEXED]',
      getParents: () => iter([inboxDir]),
    }))
    inboxDir.searchFiles = jest.fn(() => {
      let i = 0
      return {
        hasNext: () => i < fiftyIndexedInbox.length,
        next: () => {
          inboxReadCount++
          return fiftyIndexedInbox[i++]
        },
      }
    })
    global.DriveApp.searchFiles = jest.fn(() => iter([]))
    processDriveFilesWithAiIngester()
    expect(inboxReadCount).toBe(35)
    expect(global.DriveApp.searchFiles).toHaveBeenCalledTimes(2)
    expect(global.DriveApp.searchFiles.mock.calls[0][0]).toContain(
      "'root-id' in parents"
    )

    // Unreadable file.getDescription throws -> skipped safely before cleanup
    const unreadableOldDate = new Date(Date.now() - 60 * 60 * 1000)
    const unreadableDescFile = {
      getId: () => 'bad-desc-1',
      getName: () => 'unreadable.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => unreadableOldDate,
      getParents: () => iter([inboxDir]),
      getDescription: () => {
        throw new Error('desc read failed')
      },
      setTrashed: jest.fn(),
    }
    const readableZeroControl = {
      getId: () => 'good-desc-0',
      getName: () => 'readable_zero.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => unreadableOldDate,
      getParents: () => iter([inboxDir]),
      getDescription: () => '',
      setTrashed: jest.fn(),
    }
    inboxDir.searchFiles = jest.fn(() =>
      iter([unreadableDescFile, readableZeroControl])
    )
    processDriveFilesWithAiIngester()
    expect(unreadableDescFile.setTrashed).not.toHaveBeenCalled()
    expect(readableZeroControl.setTrashed).toHaveBeenCalledWith(true)

    // Error boundary on scanLooseRootAndDomainRootUploads_
    global.DriveApp.searchFiles = jest.fn(() => {
      throw new Error('loose search err')
    })
    inboxDir.searchFiles = jest.fn(() => iter([]))
    processDriveFilesWithAiIngester()
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not search loose root/domain uploads')
    )
  })

  test('safety guards enforce cleanup age threshold, dryRun mode, per-run trash cap, and tabular redaction/opt-in', () => {
    const fixedNow = Date.parse('2026-12-06T12:10:00Z')
    // Fail closed when minAgeMinutes > 0 or timestamp is missing, throwing, or invalid (even when minAgeMinutes === 0)
    expect(mod.isFileOldEnoughForCleanup_(null, 2, fixedNow)).toBe(false)
    expect(mod.isFileOldEnoughForCleanup_({}, undefined, fixedNow)).toBe(false)
    expect(mod.isFileOldEnoughForCleanup_({}, Number.NaN, fixedNow)).toBe(false)
    expect(mod.isFileOldEnoughForCleanup_({}, 0, fixedNow)).toBe(false)
    expect(
      mod.isFileOldEnoughForCleanup_(
        {
          getLastUpdated: () => {
            throw new Error('timestamp err')
          },
        },
        0,
        fixedNow
      )
    ).toBe(false)
    expect(
      mod.isFileOldEnoughForCleanup_(
        { getLastUpdated: () => new Date('invalid') },
        2,
        fixedNow
      )
    ).toBe(false)
    // Explicitly setting minAgeMinutes <= 0 waives the waiting period when timestamp is valid
    expect(
      mod.isFileOldEnoughForCleanup_(
        { getLastUpdated: () => new Date(fixedNow - 60000) },
        0,
        fixedNow
      )
    ).toBe(true)
    expect(
      mod.isFileOldEnoughForCleanup_(
        { getLastUpdated: () => new Date(fixedNow - 60000) },
        2,
        fixedNow
      )
    ).toBe(false)
    expect(
      mod.isFileOldEnoughForCleanup_(
        { getLastUpdated: () => new Date(fixedNow - 120000) },
        2,
        fixedNow
      )
    ).toBe(true)
    expect(
      mod.isFileOldEnoughForCleanup_(
        { getLastUpdated: () => new Date(Date.now() - 300000) },
        2
      )
    ).toBe(true)

    expect(mod.redactSensitiveTabularText_('')).toBe('')
    const secretA = 'AIza' + 'FakeToken01234567890'
    const secretB = 'ghp_' + 'FakeToken01234567890'
    const secretC = 'sk-' + 'FakeToken01234567890'
    const emailVal = ['alice.person', 'example.org'].join('@')
    const ssnVal = ['123', '45', '6789'].join('-')
    const einVal = ['12', '3456789'].join('-')
    const phoneVal = ['555', '234', '5678'].join('-')
    const cardFour = ['4111', '2222', '3333', '4444'].join(' ')
    const cardAmex = ['3782', '822463', '10005'].join('-')
    const routingVal = '062000019'
    const acctLong = '1234567890123456'
    const redacted = mod.redactSensitiveTabularText_(
      `k=${secretA} ${secretB} ${secretC} e=${emailVal} ssn=${ssnVal} ein=${einVal} p=${phoneVal} c=${cardFour} ${cardAmex} r=${routingVal} a=${acctLong} inv=12345`
    )
    expect(redacted).not.toContain(secretA)
    expect(redacted).not.toContain(secretB)
    expect(redacted).not.toContain(secretC)
    expect(redacted).not.toContain(emailVal)
    expect(redacted).not.toContain(ssnVal)
    expect(redacted).not.toContain(einVal)
    expect(redacted).not.toContain(phoneVal)
    expect(redacted).not.toContain(cardFour)
    expect(redacted).not.toContain(cardAmex)
    expect(redacted).not.toContain(routingVal)
    expect(redacted).not.toContain(acctLong)
    expect(redacted).toContain('[REDACTED_SECRET]')
    expect(redacted).toContain('[REDACTED_EMAIL]')
    expect(redacted).toContain('[REDACTED_SSN]')
    expect(redacted).toContain('[REDACTED_EIN]')
    expect(redacted).toContain('[REDACTED_PHONE]')
    expect(redacted).toContain('[REDACTED_CARD]')
    expect(redacted).toContain('[REDACTED_NUMBER]')
    expect(redacted).toContain('inv=12345')

    const csvFile = {
      getName: () => 'budget.csv',
      getMimeType: () => 'text/csv',
      getBlob: () => ({
        getDataAsString: () => `ssn,${ssnVal}\n` + 'x'.repeat(2000),
      }),
    }
    expect(mod.extractFileContentText(csvFile, { MimeType })).toBe('budget.csv')
    expect(
      mod.extractFileContentText(
        csvFile,
        { MimeType },
        { ingestTabularContent: false }
      )
    ).toBe('budget.csv')
    const redactedCsv = mod.extractFileContentText(
      csvFile,
      { MimeType },
      { ingestTabularContent: true }
    )
    expect(redactedCsv).toContain('[REDACTED_SSN]')
    expect(redactedCsv).toHaveLength(1500)

    const xlsxMime =
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    const xlsxUnzip = jest.fn(() => [
      {
        getName: () => 'xl/sharedStrings.xml',
        getDataAsString: () => `<sst><si><t>${ssnVal}</t></si></sst>`,
      },
      {
        getName: () => 'xl/worksheets/sheet1.xml',
        getDataAsString: () =>
          '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
      },
    ])
    const xlsxFile = {
      getName: () => 'ledger.xlsx',
      getMimeType: () => xlsxMime,
      getBlob: () => ({ type: 'xlsx' }),
    }
    expect(
      mod.extractFileContentText(xlsxFile, {
        MimeType,
        Utilities: { unzip: xlsxUnzip },
      })
    ).toBe('ledger.xlsx')
    expect(xlsxUnzip).not.toHaveBeenCalled()
    expect(
      mod.extractFileContentText(
        xlsxFile,
        { MimeType, Utilities: { unzip: xlsxUnzip } },
        { ingestTabularContent: true }
      )
    ).toBe('[REDACTED_SSN]')

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    expect(mod.isKnownZeroByteBinary_(null, 'application/pdf')).toBe(false)
    expect(mod.isKnownZeroByteBinary_({}, 'application/pdf')).toBe(false)
    expect(
      mod.isKnownZeroByteBinary_({ getSize: () => '' }, 'application/pdf')
    ).toBe(false)
    const dryZero = {
      getName: () => 'zero.pdf',
      getSize: () => 0,
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashZeroByteCorruptBinary_(dryZero, 'application/pdf', {
        dryRun: true,
      })
    ).toBe(false)
    expect(dryZero.setTrashed).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[DRY_RUN]'))

    const dryShortcut = {
      getId: () => 'sc-dry',
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfBrokenShortcut_(
        dryShortcut,
        {
          Drive: {
            Files: {
              get: (id) =>
                id === 'sc-dry'
                  ? { shortcutDetails: { targetId: 'dead-target' } }
                  : { id: 'dead-target', trashed: true },
            },
          },
        },
        { dryRun: true }
      )
    ).toBe('skipped')
    expect(dryShortcut.setTrashed).not.toHaveBeenCalled()

    const dryDup = {
      getId: () => 'dup-dry',
      getName: () => 'dup.pdf',
      setTrashed: jest.fn(),
    }
    const md5Dry = 'd'.repeat(32)
    const dryDupOpts = { dryRun: true }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(
        dryDup,
        'fld-1',
        {
          Drive: {
            Files: {
              get: () => ({ id: 'dup-dry', md5Checksum: md5Dry, size: '42' }),
              list: () => ({
                files: [{ id: 'twin', md5Checksum: md5Dry, size: '42' }],
              }),
            },
          },
        },
        dryDupOpts
      )
    ).toBe(false)
    expect(dryDupOpts.wouldTrash).toBe(true)
    expect(dryDup.setTrashed).not.toHaveBeenCalled()

    let rootDir
    const taxFolder = {
      getId: () => 'tax-fld',
      getName: () => 'Taxes',
      getFilesByName: () => iter([]),
    }
    const finFolder = {
      getId: () => 'fin-fld',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([rootDir]),
      getFoldersByName: (n) => iter(n === 'Taxes' ? [taxFolder] : []),
      createFolder: jest.fn(),
    }
    taxFolder.getParents = () => iter([finFolder])
    const inboxFolder = {
      getId: () => 'inb-fld',
      getName: () => '00_Inbox',
      getParents: () => iter([rootDir]),
    }
    rootDir = {
      getId: () => 'root-fld',
      getName: () => 'My Drive',
      getFoldersByName: (n) =>
        iter(
          n === '00_Inbox'
            ? [inboxFolder]
            : n === '02_Finance_Legal'
              ? [finFolder]
              : []
        ),
      createFolder: jest.fn(),
    }

    // autoFileInboxItem in cleanupDryRun mode neither creates folders nor moves/renames
    const dryInboxFile = {
      getId: () => 'inb-dry',
      getName: () => 'scan01.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([inboxFolder]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
    }
    expect(
      mod.autoFileInboxItem(
        dryInboxFile,
        {
          canonicalDomain: '02_Finance_Legal',
          subLabel: 'Finance/Taxes',
          organization: ['IRS'],
          title: 'Notice',
          docDate: '2026-12-06',
        },
        {
          canonicalDomains: ['02_Finance_Legal'],
          inboxFolderName: '00_Inbox',
          cleanupDryRun: true,
        },
        { DriveApp: { getRootFolder: () => rootDir } }
      )
    ).toEqual({
      moved: false,
      dryRun: true,
      domain: '02_Finance_Legal',
      subfolder: 'Taxes',
      wouldMoveTo: '2026-12-06 - IRS - Notice.pdf',
    })
    expect(
      mod.autoFileInboxItem(
        dryInboxFile,
        {
          canonicalDomain: '01_Household',
          subLabel: 'Household/Bills',
          organization: ['Utility'],
          title: 'Bill',
          docDate: '2026-12-06',
        },
        {
          canonicalDomains: ['01_Household'],
          inboxFolderName: '00_Inbox',
          cleanupDryRun: true,
        },
        { DriveApp: { getRootFolder: () => rootDir } }
      )
    ).toEqual({
      moved: false,
      dryRun: true,
      domain: '01_Household',
      subfolder: 'Bills',
      wouldMoveTo: '2026-12-06 - Utility - Bill.pdf',
    })
    expect(finFolder.createFolder).not.toHaveBeenCalled()
    expect(rootDir.createFolder).not.toHaveBeenCalled()
    expect(dryInboxFile.setName).not.toHaveBeenCalled()
    expect(dryInboxFile.moveTo).not.toHaveBeenCalled()

    const dryManual = {
      getId: () => 'man-dry',
      getName: () => 'scan (case conflict).pdf',
      setName: jest.fn(),
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => new Date('2026-12-06T12:00:00Z'),
      getParents: () => iter([taxFolder]),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    const dryRenameRes = mod.normalizeManualCanonicalFileInPlace_(
      dryManual,
      { docDate: '2026-12-06', organization: ['IRS'], title: 'Form' },
      {},
      { dryRun: true }
    )
    expect(dryRenameRes).toEqual({
      moved: false,
      renamed: false,
      dryRun: true,
      wouldRenameTo: '2026-12-06 - IRS - Form.pdf',
    })
    expect(dryManual.setName).not.toHaveBeenCalled()

    const propsStore = {}
    const propsMock = {
      getProperty: (k) => propsStore[k] || null,
      setProperty: (k, v) => {
        propsStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete propsStore[k]
      },
    }
    expect(
      mod.completeFileFilingAndTagging_(
        dryManual,
        { docDate: '2026-12-06', organization: ['IRS'], title: 'Form' },
        '',
        {
          canonicalDomains: ['02_Finance_Legal'],
          inboxFolderName: '00_Inbox',
          cleanupDryRun: true,
        },
        {
          DriveApp: { getRootFolder: () => rootDir },
          Drive: { Files: { update: jest.fn() } },
        },
        propsMock
      )
    ).toBe(false)
    expect(dryManual.setName).not.toHaveBeenCalled()
    expect(dryManual.setDescription).not.toHaveBeenCalled()
    expect(propsStore).toEqual({})

    // Runner test: age threshold + trash cap + dryRun + ingestTabularContent opt-out
    const runnerProps = {}
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => runnerProps[k] || null,
        setProperty: (k, v) => {
          runnerProps[k] = String(v)
        },
        deleteProperty: (k) => {
          delete runnerProps[k]
        },
      }),
    }
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.MimeType = MimeType
    global.DocumentApp = { openById: jest.fn() }
    const freshNow = new Date()
    const freshZero = {
      getId: () => 'fresh-0',
      getName: () => 'fresh_zero.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => freshNow,
      getDescription: () => '',
      getParents: () => iter([taxFolder]),
      setTrashed: jest.fn(),
    }
    const freshManual = {
      getId: () => 'fresh-man',
      getName: () => 'fresh_scan.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 100,
      getLastUpdated: () => freshNow,
      getDescription: () => '',
      getParents: () => iter([taxFolder]),
      setName: jest.fn(),
      setTrashed: jest.fn(),
    }
    const freshShortcut = {
      getId: () => 'fresh-sc',
      getName: () => 'Fresh Shortcut',
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      getLastUpdated: () => freshNow,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
    }
    finFolder.getFoldersByName = (n) => iter(n === 'Taxes' ? [taxFolder] : [])
    finFolder.createFolder = () => taxFolder
    rootDir.getFoldersByName = (n) =>
      iter(
        n === '00_Inbox'
          ? [inboxFolder]
          : n === '02_Finance_Legal'
            ? [finFolder]
            : []
      )
    rootDir.createFolder = () => finFolder
    let freshCsvParent = inboxFolder
    const freshCsv = {
      getId: () => 'fresh-csv',
      getName: () => 'family_roster.csv',
      getMimeType: () => 'text/csv',
      getBlob: () => ({ getDataAsString: () => `secret,${ssnVal}` }),
      getLastUpdated: () => freshNow,
      getUrl: () => 'https://drive.google.com/file/d/fresh-csv',
      isTrashed: () => false,
      getDescription: () => '',
      setDescription: jest.fn(),
      getParents: () => iter([freshCsvParent]),
      moveTo: jest.fn((dest) => {
        freshCsvParent = dest
      }),
      setName: jest.fn(),
    }
    const geminiPayloads = []
    global.UrlFetchApp = {
      fetch: jest.fn((url, opts) => {
        if (
          String(url).startsWith('https://generativelanguage.googleapis.com/')
        ) {
          geminiPayloads.push(String(opts.payload || ''))
          return makeResponse(
            200,
            geminiBody(
              JSON.stringify({
                canonicalDomain: '02_Finance_Legal',
                subLabel: 'Finance/Taxes',
                organization: ['IRS'],
                title: 'Roster',
                docDate: '2026-12-06',
              })
            )
          )
        }
        return makeResponse(opts?.method === 'get' ? 404 : 201, '{}')
      }),
    }
    global.Drive = {
      Files: {
        get: jest.fn((id) => {
          if (id.startsWith('old-sc'))
            return { shortcutDetails: { targetId: 'dead-tgt' } }
          if (id === 'dead-tgt') return { id: 'dead-tgt', trashed: true }
          return { id, md5Checksum: md5Dry, size: '100' }
        }),
        list: jest.fn(() => ({ files: [] })),
        update: jest.fn(),
      },
    }
    const freshDomainRoot = {
      getId: () => 'fresh-dom-root',
      getName: () => 'fresh_loose_tax.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 256,
      getLastUpdated: () => freshNow,
      getDescription: () => '',
      getParents: () => iter([finFolder]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
      setTrashed: jest.fn(),
    }
    const dryGitHubPosts = []
    global.UrlFetchApp = {
      fetch: jest.fn((url, opts) => {
        if (
          String(url).startsWith('https://generativelanguage.googleapis.com/')
        ) {
          geminiPayloads.push(String(opts.payload || ''))
          return makeResponse(
            200,
            geminiBody(
              JSON.stringify({
                canonicalDomain: '02_Finance_Legal',
                subLabel: 'Finance/Taxes',
                organization: ['IRS'],
                title: 'Roster',
                docDate: '2026-12-06',
              })
            )
          )
        }
        if (opts && opts.method !== 'get') {
          dryGitHubPosts.push(String(url))
        }
        return makeResponse(opts?.method === 'get' ? 404 : 201, '{}')
      }),
    }
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      canonicalDomains: ['02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
      noteLogSharding: 'quarterly',
      cleanupDryRun: false,
      maxCleanupTrashPerRun: 1,
      cleanupMinAgeMinutes: 2,
      ingestTabularContent: false,
    })
    inboxFolder.searchFiles = jest.fn(() => iter([freshShortcut, freshCsv]))
    global.DriveApp = {
      getRootFolder: () => rootDir,
      getFileById: () => freshCsv,
      searchFiles: jest.fn((q) => {
        if (String(q).includes("'fin-fld'")) return iter([freshDomainRoot])
        if (String(q).includes("'root-fld'")) return iter([])
        return iter([freshZero, freshManual])
      }),
    }
    processDriveFilesWithAiIngester()
    expect(freshZero.setTrashed).not.toHaveBeenCalled()
    expect(freshShortcut.setTrashed).not.toHaveBeenCalled()
    expect(freshManual.setName).not.toHaveBeenCalled()
    expect(freshDomainRoot.moveTo).not.toHaveBeenCalled()
    expect(freshDomainRoot.setDescription).not.toHaveBeenCalled()
    expect(freshCsv.setDescription).toHaveBeenCalled()
    expect(geminiPayloads).toHaveLength(1)
    expect(geminiPayloads[0]).not.toContain(ssnVal)

    // Cap at maxCleanupTrashPerRun: 1 when 2 old broken shortcuts exist
    const oldDate = new Date(Date.now() - 60 * 60 * 1000)
    const oldSc1 = {
      getId: () => 'old-sc-1',
      getName: () => 'Old Broken 1',
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
    }
    const oldSc2 = {
      getId: () => 'old-sc-2',
      getName: () => 'Old Broken 2',
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
    }
    inboxFolder.searchFiles = jest.fn(() => iter([oldSc1, oldSc2]))
    global.DriveApp.searchFiles = jest.fn(() => iter([]))
    processDriveFilesWithAiIngester()
    expect(oldSc1.setTrashed).toHaveBeenCalledWith(true)
    expect(oldSc2.setTrashed).not.toHaveBeenCalled()

    // dryRunCleanup: true previews cleanup/filing without trashing, moving, renaming, GitHub sync, [AI_INDEXED], or cursor/pending mutation
    const dryRunZero = {
      getId: () => 'dry-zero-runner',
      getName: () => 'dry_zero.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
      setDescription: jest.fn(),
    }
    const dryRunSameDup = {
      getId: () => 'dry-same-dup',
      getName: () => 'dry_same_dup.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 42,
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([taxFolder]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
      setDescription: jest.fn(),
    }
    const dryRunInboxDup = {
      getId: () => 'dry-inb-dup',
      getName: () => 'dry_inb_dup.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 42,
      getBlob: () => ({ getBytes: () => [9, 9] }),
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
    }
    const dryRunInbox = {
      getId: () => 'dry-inb-file',
      getName: () => 'dry_inb.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 99,
      getBlob: () => ({ getBytes: () => [1, 3] }),
      getLastUpdated: () => oldDate,
      getUrl: () => 'https://drive.google.com/file/d/dry-inb-file',
      isTrashed: () => false,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
    }
    const dryRunManualSub = {
      getId: () => 'dry-man-sub',
      getName: () => 'scan05 (case conflict).pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 88,
      getBlob: () => ({ getBytes: () => [2, 4] }),
      getLastUpdated: () => oldDate,
      getUrl: () => 'https://drive.google.com/file/d/dry-man-sub',
      isTrashed: () => false,
      getDescription: () => '',
      getParents: () => iter([taxFolder]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
      setDescription: jest.fn(),
    }
    const dryRunCanonicalSub = {
      getId: () => 'dry-canon-sub',
      getName: () => '2026-12-01 - IRS - Canonical Unindexed.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 77,
      getBlob: () => ({ getBytes: () => [3, 5] }),
      getLastUpdated: () => oldDate,
      getUrl: () => 'https://drive.google.com/file/d/dry-canon-sub',
      isTrashed: () => false,
      getDescription: () => '',
      getParents: () => iter([taxFolder]),
      setTrashed: jest.fn(),
      setName: jest.fn(),
      setDescription: jest.fn(),
    }
    global.Drive = {
      Files: {
        get: jest.fn((id) => {
          if (id === 'dry-same-dup' || id === 'dry-inb-dup') {
            return { id, md5Checksum: md5Dry, size: '42' }
          }
          return { id, md5Checksum: '', size: '0' }
        }),
        list: jest.fn(({ q }) => {
          if (String(q).includes('tax-fld')) {
            return {
              files: [{ id: 'twin-in-tax', md5Checksum: md5Dry, size: '42' }],
            }
          }
          return { files: [] }
        }),
        update: jest.fn(),
      },
    }
    dryGitHubPosts.length = 0
    runnerProps.DRIVE_INGESTER_CONTINUATION_TOKEN = 'saved-cursor-1'
    runnerProps.DRIVE_INGESTER_PENDING_TAGGING = JSON.stringify({
      'dry-inb-file': { originalName: 'dry_inb.pdf', metadata: {} },
    })
    const deletePropSpy = jest.fn((k) => {
      delete runnerProps[k]
    })
    const setPropSpy = jest.fn((k, v) => {
      runnerProps[k] = String(v)
    })
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => runnerProps[k] || null,
        setProperty: setPropSpy,
        deleteProperty: deletePropSpy,
      }),
    }
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      githubToken: 'gh-tok',
      githubRepoOwner: 'owner',
      githubRepoName: 'repo',
      canonicalDomains: ['02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
      noteLogSharding: 'quarterly',
      cleanupDryRun: true,
      maxCleanupTrashPerRun: 10,
      cleanupMinAgeMinutes: 2,
      ingestTabularContent: false,
    })
    inboxFolder.searchFiles = jest.fn(() =>
      iter([dryRunZero, dryRunInboxDup, dryRunInbox])
    )
    global.DriveApp.continueFileIterator = jest.fn(() =>
      iter([dryRunSameDup, dryRunManualSub, dryRunCanonicalSub])
    )
    global.DriveApp.searchFiles = jest.fn(() => iter([]))
    processDriveFilesWithAiIngester()
    expect(dryRunZero.setTrashed).not.toHaveBeenCalled()
    expect(dryRunSameDup.setTrashed).not.toHaveBeenCalled()
    expect(dryRunInboxDup.setTrashed).not.toHaveBeenCalled()
    expect(dryRunInboxDup.moveTo).not.toHaveBeenCalled()
    expect(dryRunInboxDup.setDescription).not.toHaveBeenCalled()
    expect(dryRunInbox.moveTo).not.toHaveBeenCalled()
    expect(dryRunInbox.setName).not.toHaveBeenCalled()
    expect(dryRunInbox.setDescription).not.toHaveBeenCalled()
    expect(dryRunManualSub.setName).not.toHaveBeenCalled()
    expect(dryRunManualSub.setDescription).not.toHaveBeenCalled()
    expect(dryRunCanonicalSub.setName).not.toHaveBeenCalled()
    expect(dryRunCanonicalSub.setDescription).not.toHaveBeenCalled()
    expect(dryGitHubPosts).toHaveLength(0)
    expect(runnerProps.DRIVE_INGESTER_CONTINUATION_TOKEN).toBe('saved-cursor-1')
    expect(deletePropSpy).not.toHaveBeenCalled()
    expect(setPropSpy).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[DRY_RUN]'))
    expect(
      mod.processPendingTagging_(propsMock, { cleanupDryRun: true }, {}, 5)
    ).toBe(0)

    // XML namespace-qualified cells, XML entity decoding before redaction, and single-pass entity safety
    const namespacedXlsx = {
      getName: () => 'contacts.xlsx',
      getMimeType: () => xlsxMime,
      getBlob: () => ({ type: 'xlsx' }),
    }
    const entityXml = mod.extractFileContentText(
      namespacedXlsx,
      {
        MimeType,
        Utilities: {
          unzip: () => [
            {
              getName: () => 'xl/sharedStrings.xml',
              getDataAsString: () =>
                '<x:sst><x:si><x:t>alice&#64;example.org &#x26; &amp;#64; &lt;tag&gt; &#0; &#9999999;</x:t></x:si></x:sst>',
            },
            {
              getName: () => 'xl/worksheets/sheet1.xml',
              getDataAsString: () =>
                '<x:worksheet><x:sheetData><x:row><x:c r="A1" t = "s"><x:f>SUM(A1)</x:f><x:v>0</x:v></x:c></x:row></x:sheetData></x:worksheet>',
            },
          ],
        },
      },
      { ingestTabularContent: true }
    )
    expect(entityXml).toContain('[REDACTED_EMAIL]')
    expect(entityXml).not.toContain('alice@')
    expect(entityXml).toContain('&#64;')
    expect(entityXml).toContain('<tag>')
    expect(
      mod.findXmlTagBlock_(
        '<?xml version="1.0"?><bad<foo><c r="A1">ok</c>',
        'c',
        0
      ).inner
    ).toBe('ok')
    expect(mod.decodeXmlCharacterReferences_('&#X40;&amp;#64;&#0;')).toBe(
      '@&#64;&#0;'
    )

    // Configured root scoping for isInCanonicalFolderTree_, protected root IDs, and Workspace My Drive skip
    let houseRoot
    const personalDir = {
      getId: () => 'pers-dir',
      getName: () => 'Personal',
      getParents: () => iter([]),
    }
    const fakeFin = {
      getId: () => 'fake-fin',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([personalDir]),
    }
    const fakeTax = {
      getId: () => 'fake-tax',
      getName: () => 'Taxes',
      getParents: () => iter([fakeFin]),
    }
    const realFin = {
      getId: () => 'real-fin',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([houseRoot]),
    }
    const realTax = {
      getId: () => 'real-tax',
      getName: () => 'Taxes',
      getParents: () => iter([realFin]),
    }
    houseRoot = {
      getId: () => 'house-root',
      getName: () => 'HouseDocs',
      getParents: () => iter([]),
    }
    const orphanFin = {
      getId: () => 'orphan-fin',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([]),
    }
    const houseConfig = {
      driveRootFolderId: 'house-root',
      driveRootFolderName: 'HouseDocs',
    }
    const fakeSubFile = { getParents: () => iter([fakeTax]) }
    const realSubFile = { getParents: () => iter([realTax]) }
    const orphanSubFile = { getParents: () => iter([orphanFin]) }
    const houseDriveApp = { getFolderById: () => houseRoot }
    expect(
      mod.isInCanonicalFolderTree_(
        fakeSubFile,
        ['02_Finance_Legal'],
        {},
        houseConfig,
        houseDriveApp
      )
    ).toBe(false)
    expect(
      mod.isInCanonicalFolderTree_(
        fakeSubFile,
        ['02_Finance_Legal'],
        {},
        { driveRootFolderName: 'HouseDocs' }
      )
    ).toBe(false)
    expect(
      mod.isInCanonicalFolderTree_(
        realSubFile,
        ['02_Finance_Legal'],
        {},
        houseConfig,
        houseDriveApp
      )
    ).toBe(true)
    expect(
      mod.isInCanonicalFolderTree_(
        orphanSubFile,
        ['02_Finance_Legal'],
        {},
        houseConfig,
        houseDriveApp
      )
    ).toBe(false)
    expect(
      mod.isInCanonicalFolderTree_(
        realSubFile,
        ['02_Finance_Legal'],
        {},
        { driveRootFolderId: 'missing-root' },
        { getFolderById: () => null }
      )
    ).toBe(false)

    // Protected folders remain excluded even if configured as driveRootFolderId
    const protectedRootDir = {
      getId: () => 'protected-root-id',
      getName: () => 'Protected_Exports',
      getParents: () => iter([]),
    }
    expect(
      mod.isExcludedDriveFile(
        { getParents: () => iter([protectedRootDir]) },
        {
          driveRootFolderId: 'protected-root-id',
          protectedExcludedFolders: ['Protected_Exports', ''],
        }
      )
    ).toBe(true)
    expect(
      mod.isExcludedDriveFile(
        { getParents: () => iter([protectedRootDir]) },
        {
          driveRootFolderId: 'protected-root-id',
          excludedFolders: ['Protected_Exports'],
        }
      )
    ).toBe(false)
    expect(
      mod.isExcludedDriveFile(
        {
          getParents: () =>
            iter([{ getId: () => 'nameless', getParents: () => iter([]) }]),
        },
        { excludedFolders: ['Device_Backups'] }
      )
    ).toBe(false)

    // Root Workspace docs skipped; root shortcuts eligible
    const rootDoc = {
      getMimeType: () => 'application/vnd.google-apps.document',
      getParents: () => iter([houseRoot]),
    }
    const rootShortcut = {
      getMimeType: () => 'application/vnd.google-apps.shortcut',
      getParents: () => iter([houseRoot]),
    }
    expect(
      mod.isFileDirectlyInConfiguredRoot_(rootDoc, houseConfig, houseDriveApp)
    ).toBe(false)
    expect(
      mod.isFileDirectlyInConfiguredRoot_(
        rootShortcut,
        houseConfig,
        houseDriveApp
      )
    ).toBe(true)

    // Community-domain direct upload keeps built-in Projects/Business -> Projects_Telemetry without custom map
    expect(
      mod.reconcileMetadataWithDirectDomain_(
        { canonicalDomain: '02_Finance_Legal', subLabel: 'Projects/Business' },
        '07_Community_NonProfit',
        { canonicalDomains: ['02_Finance_Legal', '07_Community_NonProfit'] }
      )
    ).toEqual({
      canonicalDomain: '07_Community_NonProfit',
      subLabel: 'Projects/Business',
    })

    // Built-in Projects/Business routing & customSublabelFolderMap override with distinct folders by name
    const tagUpdates = []
    const projDir = {
      getId: () => 'proj-fld',
      getName: () => 'Projects_Telemetry',
      getFilesByName: () => iter([]),
    }
    const customProjDir = {
      getId: () => 'custom-proj-fld',
      getName: () => 'Custom_Projects',
      getFilesByName: () => iter([]),
    }
    const commDir = {
      getId: () => 'comm-fld',
      getName: () => '07_Community_NonProfit',
      getParents: () => iter([houseRoot]),
      getFoldersByName: (n) => {
        if (n === 'Projects_Telemetry') return iter([projDir])
        if (n === 'Custom_Projects') return iter([customProjDir])
        return iter([])
      },
      createFolder: (n) => ({
        getId: () => 'created-' + n,
        getName: () => n,
        getParents: () => iter([commDir]),
        getFilesByName: () => iter([]),
      }),
    }
    projDir.getParents = () => iter([commDir])
    customProjDir.getParents = () => iter([commDir])
    houseRoot.getFoldersByName = (n) =>
      iter(n === '07_Community_NonProfit' ? [commDir] : [])
    let commMoveParent = commDir
    const commUpload = {
      getId: () => 'comm-up-1',
      getName: () => 'raw_vendor.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([commMoveParent]),
      setName: jest.fn(),
      moveTo: jest.fn((d) => {
        commMoveParent = d
      }),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        commUpload,
        {
          canonicalDomain: '02_Finance_Legal',
          subLabel: 'Projects/Business',
          organization: ['HB'],
          title: 'Price List',
          docDate: '2026-12-06',
        },
        'raw_vendor.pdf',
        {
          canonicalDomains: ['02_Finance_Legal', '07_Community_NonProfit'],
          driveRootFolderId: 'house-root',
        },
        {
          DriveApp: { getFolderById: () => houseRoot },
          Drive: { Files: { update: (b, id) => tagUpdates.push({ b, id }) } },
        },
        propsMock
      )
    ).toBe(true)
    expect(commMoveParent).toBe(projDir)
    expect(tagUpdates[0].b.properties.ai_domain).toBe('07_Community_NonProfit')

    let customParent = commDir
    const customUpload = {
      getId: () => 'comm-custom-1',
      getName: () => 'custom_vendor.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([customParent]),
      setName: jest.fn(),
      moveTo: jest.fn((d) => {
        customParent = d
      }),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.autoFileInboxItem(
        customUpload,
        {
          canonicalDomain: '07_Community_NonProfit',
          subLabel: 'Projects/Business',
          organization: ['HB'],
          title: 'Custom Item',
          docDate: '2026-12-06',
        },
        {
          canonicalDomains: ['02_Finance_Legal', '07_Community_NonProfit'],
          customSublabelFolderMap: { 'Projects/Business': 'Custom_Projects' },
          driveRootFolderId: 'house-root',
        },
        { DriveApp: { getFolderById: () => houseRoot } }
      )
    ).toEqual({
      moved: true,
      domain: '07_Community_NonProfit',
      subfolder: 'Custom_Projects',
      fileName: '2026-12-06 - HB - Custom Item.pdf',
    })
    expect(customParent).toBe(customProjDir)

    // Retry retains reconciled domain/subLabel even if setDescription fails on first retry attempt
    const retryPropsStore = {
      DRIVE_INGESTER_PENDING_TAGGING: JSON.stringify({
        'comm-retry-1': {
          originalName: 'raw_retry.pdf',
          metadata: {
            canonicalDomain: '02_Finance_Legal',
            subLabel: 'Finance/Bills',
            organization: ['HB'],
            title: 'Retry Item',
            docDate: '2026-12-06',
          },
        },
      }),
    }
    const retryProps = {
      getProperty: (k) => retryPropsStore[k] || null,
      setProperty: (k, v) => {
        retryPropsStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete retryPropsStore[k]
      },
    }
    let retryParent = commDir
    let failDescOnce = true
    const retryMovedFile = {
      getId: () => 'comm-retry-1',
      getName: () => 'raw_retry.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([retryParent]),
      setName: jest.fn(),
      moveTo: jest.fn((d) => {
        retryParent = d
      }),
      getDescription: () => '',
      setDescription: jest.fn(() => {
        if (failDescOnce) {
          failDescOnce = false
          throw new Error('transient desc write err')
        }
      }),
    }
    const retryConfig = {
      canonicalDomains: ['02_Finance_Legal', '07_Community_NonProfit'],
      driveRootFolderId: 'house-root',
    }
    const retryUpdates = []
    expect(
      mod.completeFileFilingAndTagging_(
        retryMovedFile,
        mod.readPendingTaggingMap_(retryProps)['comm-retry-1'].metadata,
        'raw_retry.pdf',
        retryConfig,
        {
          DriveApp: { getFolderById: () => houseRoot },
          Drive: { Files: { update: (b, id) => retryUpdates.push({ b, id }) } },
        },
        retryProps
      )
    ).toBe(false)
    expect(retryParent.getName()).toBe('Community_BOD')
    const savedRetryMeta =
      mod.readPendingTaggingMap_(retryProps)['comm-retry-1'].metadata
    expect(savedRetryMeta.canonicalDomain).toBe('07_Community_NonProfit')
    expect(savedRetryMeta.subLabel).toBe('Community/General')
    expect(
      mod.completeFileFilingAndTagging_(
        retryMovedFile,
        savedRetryMeta,
        'raw_retry.pdf',
        retryConfig,
        {
          DriveApp: { getFolderById: () => houseRoot },
          Drive: { Files: { update: (b, id) => retryUpdates.push({ b, id }) } },
        },
        retryProps
      )
    ).toBe(true)
    expect(retryUpdates[0].b.properties.ai_domain).toBe(
      '07_Community_NonProfit'
    )
    expect(retryUpdates[0].b.properties.ai_sublabel).toBe('Community/General')
    expect(mod.isInCanonicalFolderTree_(null, ['01_Household'])).toBe(false)

    // Fail-closed when persisting reconciled pending metadata fails before move
    let blockedMoveParent = commDir
    const blockedMoveFile = {
      getId: () => 'comm-block-1',
      getName: () => 'raw_block.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([blockedMoveParent]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    const failWriteProps = {
      getProperty: (k) =>
        k === 'DRIVE_INGESTER_PENDING_TAGGING'
          ? JSON.stringify({
              'comm-block-1': {
                originalName: 'raw_block.pdf',
                metadata: {
                  canonicalDomain: '02_Finance_Legal',
                  subLabel: 'Finance/Bills',
                  title: 'Blocked',
                  docDate: '2026-12-06',
                },
              },
            })
          : null,
      setProperty: () => {
        throw new Error('quota err')
      },
    }
    expect(
      mod.completeFileFilingAndTagging_(
        blockedMoveFile,
        {
          canonicalDomain: '02_Finance_Legal',
          subLabel: 'Finance/Bills',
          title: 'Blocked',
          docDate: '2026-12-06',
        },
        'raw_block.pdf',
        retryConfig,
        {
          DriveApp: { getFolderById: () => houseRoot },
          Drive: { Files: { update: jest.fn() } },
        },
        failWriteProps
      )
    ).toBe(false)
    expect(blockedMoveFile.moveTo).not.toHaveBeenCalled()

    // Root/scope lookup failure during in-place filing propagates instead of tagging unnormalized file
    const subTaxDir = {
      getId: () => 'sub-tax-id',
      getName: () => 'Taxes',
      getParents: () => iter([commDir]),
    }
    const unnormalizedSubFile = {
      getId: () => 'sub-err-1',
      getName: () => 'raw_sub.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([subTaxDir]),
      setName: jest.fn(),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        unnormalizedSubFile,
        {
          canonicalDomain: '07_Community_NonProfit',
          title: 'Err',
          docDate: '2026-12-06',
        },
        'raw_sub.pdf',
        {
          canonicalDomains: ['07_Community_NonProfit'],
          driveRootFolderId: 'house-root',
        },
        {
          DriveApp: {
            getFolderById: () => {
              throw new Error('transient drive root error')
            },
          },
          Drive: { Files: { update: jest.fn() } },
        },
        propsMock
      )
    ).toBe(false)
    expect(unnormalizedSubFile.setDescription).not.toHaveBeenCalled()
    expect(unnormalizedSubFile.setName).not.toHaveBeenCalled()

    // Protected direct domain root refuses auto-file while excluded System_Archives keeps tagging-only recovery
    const workProtectedDir = {
      getId: () => 'work-prot-id',
      getName: () => '06_Work_Career',
      getParents: () => iter([houseRoot]),
    }
    const protectedWorkFile = {
      getId: () => 'prot-work-1',
      getName: () => 'offer.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([workProtectedDir]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.autoFileInboxItem(
        protectedWorkFile,
        { canonicalDomain: '06_Work_Career', title: 'Offer' },
        {
          canonicalDomains: ['06_Work_Career'],
          protectedExcludedFolders: ['06_Work_Career'],
          driveRootFolderId: 'house-root',
        },
        { DriveApp: { getFolderById: () => houseRoot } }
      )
    ).toEqual({ moved: false, reason: 'excluded-folder' })
    expect(
      mod.executeDriveFilingOrInPlaceRename_(
        protectedWorkFile,
        { canonicalDomain: '06_Work_Career', title: 'Offer' },
        {
          canonicalDomains: ['06_Work_Career'],
          protectedExcludedFolders: ['06_Work_Career'],
          driveRootFolderId: 'house-root',
        },
        { DriveApp: { getFolderById: () => houseRoot } }
      )
    ).toEqual({
      moved: false,
      renamed: false,
      reason: 'ineligible-for-in-place-rename',
    })
    const sysArchDir = {
      getId: () => 'sys-arch-id',
      getName: () => 'System_Archives',
      getParents: () => iter([commDir]),
    }
    const sysArchPendingFile = {
      getId: () => 'sys-pend-1',
      getName: () => '2026-12-06 - Ops - Alert.pdf',
      getMimeType: () => 'application/pdf',
      getLastUpdated: () => oldDate,
      getParents: () => iter([sysArchDir]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    expect(
      mod.completeFileFilingAndTagging_(
        sysArchPendingFile,
        { canonicalDomain: '07_Community_NonProfit', title: 'Alert' },
        '2026-12-06 - Ops - Alert.pdf',
        {
          canonicalDomains: ['07_Community_NonProfit'],
          excludedFolders: ['System_Archives'],
        },
        {
          DriveApp: { getFolderById: () => houseRoot },
          Drive: { Files: { update: jest.fn() } },
        },
        propsMock
      )
    ).toBe(true)
    expect(sysArchPendingFile.setName).not.toHaveBeenCalled()
    expect(sysArchPendingFile.moveTo).not.toHaveBeenCalled()
    expect(sysArchPendingFile.setDescription).toHaveBeenCalled()

    // Boundary rechecks in trashIfExactMd5DuplicateInFolder_ (trashed / moved parent / excluded folder)
    const liveOtherDir = { getId: () => 'other-dir', getName: () => 'Taxes' }
    const movedMidCheckFile = {
      getId: () => 'dup-moved-1',
      getName: () => 'moved.pdf',
      getParents: () => iter([liveOtherDir]),
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(
        movedMidCheckFile,
        'orig-dir',
        {
          Drive: {
            Files: {
              get: () => ({
                id: 'dup-moved-1',
                md5Checksum: md5Dry,
                size: '42',
                parents: ['orig-dir'],
                trashed: false,
              }),
              list: () => ({
                files: [{ id: 'twin-other', md5Checksum: md5Dry, size: '42' }],
              }),
            },
          },
        },
        { expectedParentId: 'orig-dir' }
      )
    ).toBe(false)
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(
        movedMidCheckFile,
        'orig-dir',
        {
          Drive: {
            Files: {
              get: () => ({
                id: 'dup-moved-1',
                md5Checksum: md5Dry,
                size: '42',
                parents: ['other-dir'],
                trashed: false,
              }),
              list: () => ({
                files: [{ id: 'twin-other', md5Checksum: md5Dry, size: '42' }],
              }),
            },
          },
        },
        { expectedParentId: 'orig-dir' }
      )
    ).toBe(false)
    const excludedMidCheckFile = {
      getId: () => 'dup-excl-1',
      getName: () => 'excl.pdf',
      getParents: () =>
        iter([
          {
            getId: () => 'sys-arch-id',
            getName: () => 'System_Archives',
            getParents: () => iter([]),
          },
        ]),
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(
        excludedMidCheckFile,
        'sys-arch-id',
        {
          Drive: {
            Files: {
              get: () => ({
                id: 'dup-excl-1',
                md5Checksum: md5Dry,
                size: '42',
                trashed: false,
              }),
              list: () => ({
                files: [{ id: 'twin-other', md5Checksum: md5Dry, size: '42' }],
              }),
            },
          },
        },
        {
          expectedParentId: 'sys-arch-id',
          config: { excludedFolders: ['System_Archives'] },
        }
      )
    ).toBe(false)
    expect(movedMidCheckFile.setTrashed).not.toHaveBeenCalled()
    expect(excludedMidCheckFile.setTrashed).not.toHaveBeenCalled()

    // Boundary check aborts when final verify after 2nd twin scan detects trashed=true
    let finalGetCalls = 0
    const finalRaceFile = {
      getId: () => 'dup-final-race',
      getName: () => 'race.pdf',
      getParents: () =>
        iter([{ getId: () => 'orig-dir', getName: () => 'Bills' }]),
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(
        finalRaceFile,
        'orig-dir',
        {
          Drive: {
            Files: {
              get: () => {
                finalGetCalls++
                return {
                  id: 'dup-final-race',
                  md5Checksum: md5Dry,
                  size: '42',
                  parents: ['orig-dir'],
                  trashed: finalGetCalls >= 3,
                }
              },
              list: () => ({
                files: [{ id: 'twin-other', md5Checksum: md5Dry, size: '42' }],
              }),
            },
          },
        },
        { expectedParentId: 'orig-dir' }
      )
    ).toBe(false)
    expect(finalRaceFile.setTrashed).not.toHaveBeenCalled()

    // Post-recheck changed twin stops MD5 trashing
    let twinListCalls = 0
    const twinChangedFile = {
      getId: () => 'dup-race-1',
      getName: () => 'dup.pdf',
      setTrashed: jest.fn(),
    }
    expect(
      mod.trashIfExactMd5DuplicateInFolder_(twinChangedFile, 'fld-race', {
        Drive: {
          Files: {
            get: () => ({ id: 'dup-race-1', md5Checksum: md5Dry, size: '42' }),
            list: () => {
              twinListCalls++
              return {
                files:
                  twinListCalls === 1
                    ? [{ id: 'twin-other', md5Checksum: md5Dry, size: '42' }]
                    : [],
              }
            },
          },
        },
      })
    ).toBe(false)
    expect(twinChangedFile.setTrashed).not.toHaveBeenCalled()

    // Loose upload slot reservation & same-folder 00_Inbox dedup
    delete runnerProps.DRIVE_INGESTER_CONTINUATION_TOKEN
    delete runnerProps.DRIVE_INGESTER_PENDING_TAGGING
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      geminiModels: ['gemini-3.1-flash-lite'],
      canonicalDomains: ['02_Finance_Legal'],
      inboxFolderName: '00_Inbox',
      noteLogSharding: 'quarterly',
      cleanupDryRun: false,
      maxCleanupTrashPerRun: 10,
      cleanupMinAgeMinutes: 2,
      ingestTabularContent: false,
    })
    let rootParent = rootDir
    const tenInboxPdfs = Array.from({ length: 10 }, (_, idx) => {
      let curParent = inboxFolder
      return {
        getId: () => 'burst-inb-' + idx,
        getName: () => 'burst_' + idx + '.pdf',
        getMimeType: () => 'application/pdf',
        getSize: () => 50,
        getBlob: () => ({ getBytes: () => [idx] }),
        getLastUpdated: () => oldDate,
        getUrl: () => 'https://drive.google.com/file/d/burst-' + idx,
        isTrashed: () => false,
        getDescription: () => '',
        setDescription: jest.fn(),
        getParents: () => iter([curParent]),
        moveTo: jest.fn((d) => {
          curParent = d
        }),
        setName: jest.fn(),
        setTrashed: jest.fn(),
      }
    })
    const loosePriorityPdf = {
      getId: () => 'loose-priority-1',
      getName: () => 'loose_priority.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 50,
      getBlob: () => ({ getBytes: () => [99] }),
      getLastUpdated: () => oldDate,
      getUrl: () => 'https://drive.google.com/file/d/loose-priority-1',
      isTrashed: () => false,
      getDescription: () => '',
      setDescription: jest.fn(),
      getParents: () => iter([rootParent]),
      moveTo: jest.fn((d) => {
        rootParent = d
      }),
      setName: jest.fn(),
      setTrashed: jest.fn(),
    }
    const inboxDupTwinA = {
      getId: () => 'inb-same-a',
      getName: () => 'same_a.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 42,
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([inboxFolder]),
      setTrashed: jest.fn(),
    }
    global.Drive = {
      Files: {
        get: jest.fn((id) =>
          id === 'inb-same-a'
            ? { id, md5Checksum: md5Dry, size: '42' }
            : { id, md5Checksum: '', size: '0' }
        ),
        list: jest.fn(({ q }) =>
          String(q).includes("'inb-fld'")
            ? { files: [{ id: 'inb-same-b', md5Checksum: md5Dry, size: '42' }] }
            : { files: [] }
        ),
        update: jest.fn(),
      },
    }
    inboxFolder.searchFiles = jest.fn(() =>
      iter([inboxDupTwinA, ...tenInboxPdfs])
    )
    global.DriveApp.searchFiles = jest.fn((q) =>
      String(q).includes("'root-fld'") ? iter([loosePriorityPdf]) : iter([])
    )
    processDriveFilesWithAiIngester()
    expect(inboxDupTwinA.setTrashed).toHaveBeenCalledWith(true)
    expect(loosePriorityPdf.moveTo).toHaveBeenCalled()
    expect(tenInboxPdfs[8].moveTo).toHaveBeenCalled()
    expect(tenInboxPdfs[9].moveTo).not.toHaveBeenCalled()

    // Combined Pass 1 priority inspection cap (50) prevents inbox tail from pushing total past 50
    const firstEightPdfs = Array.from({ length: 8 }, (_, idx) => {
      let p = inboxFolder
      return {
        getId: () => 'cap-inb-' + idx,
        getName: () => 'cap_' + idx + '.pdf',
        getMimeType: () => 'application/pdf',
        getSize: () => 50,
        getBlob: () => ({ getBytes: () => [idx] }),
        getLastUpdated: () => oldDate,
        getUrl: () => 'https://drive.google.com/file/d/cap-' + idx,
        isTrashed: () => false,
        getDescription: () => '',
        setDescription: jest.fn(),
        getParents: () => iter([p]),
        moveTo: jest.fn((d) => {
          p = d
        }),
        setName: jest.fn(),
      }
    })
    const ninthTailPdf = {
      getId: () => 'cap-tail-9',
      getName: () => 'tail.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 50,
      getLastUpdated: () => oldDate,
      getDescription: () => '[AI_INDEXED]',
      getParents: () => iter([inboxFolder]),
      moveTo: jest.fn(),
    }
    const fortyTwoSkippedLoose = Array.from({ length: 42 }, (_, idx) => ({
      getId: () => 'loose-skip-' + idx,
      getName: () => 'skip_' + idx + '.pdf',
      getMimeType: () => 'application/pdf',
      getDescription: () => '[AI_INDEXED]',
      getParents: () => iter([rootDir]),
    }))
    inboxFolder.searchFiles = jest.fn(() =>
      iter([...firstEightPdfs, ninthTailPdf])
    )
    global.DriveApp.searchFiles = jest.fn((q) =>
      String(q).includes("'root-fld'") ? iter(fortyTwoSkippedLoose) : iter([])
    )
    const logSpyCap = jest.spyOn(console, 'log')
    processDriveFilesWithAiIngester()
    expect(logSpyCap).toHaveBeenCalledWith(
      expect.stringContaining('Inspected 50 file(s), Tagged 8 document(s).')
    )
    logSpyCap.mockRestore()

    // Fresh per-candidate scope verification prevents stale cached canonical folder from cleaning moved folder
    let finParentDir = rootDir
    const dynamicFinDir = {
      getId: () => 'dyn-fin-id',
      getName: () => '02_Finance_Legal',
      getParents: () => iter([finParentDir]),
      getFoldersByName: () => iter([]),
    }
    const externalOtherRoot = {
      getId: () => 'external-root',
      getName: () => 'External_Shared',
      getParents: () => iter([]),
    }
    const movedSubDir = {
      getId: () => 'moved-sub-id',
      getName: () => 'Taxes',
      getParents: () => iter([dynamicFinDir]),
    }
    const cand1 = {
      getId: () => 'dyn-c1',
      getName: () => '2026-12-06 - Acme - First.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 50,
      getLastUpdated: () => oldDate,
      getDescription: () => '[AI_INDEXED]',
      getParents: () => iter([movedSubDir]),
      setTrashed: jest.fn(),
    }
    const cand2 = {
      getId: () => 'dyn-c2',
      getName: () => 'stale_zero.pdf',
      getMimeType: () => 'application/pdf',
      getSize: () => 0,
      getLastUpdated: () => oldDate,
      getDescription: () => '',
      getParents: () => iter([movedSubDir]),
      setTrashed: jest.fn(),
    }
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'key-123',
      canonicalDomains: ['02_Finance_Legal'],
      driveRootFolderId: 'root-fld',
      inboxFolderName: '00_Inbox',
      cleanupMinAgeMinutes: 2,
    })
    inboxFolder.searchFiles = jest.fn(() => iter([]))
    global.DriveApp.searchFiles = jest.fn((q) => {
      if (String(q).includes("'root-fld'")) return iter([])
      return {
        idx: 0,
        hasNext() {
          return this.idx < 2
        },
        next() {
          if (this.idx === 1) finParentDir = externalOtherRoot
          return this.idx++ === 0 ? cand1 : cand2
        },
        getContinuationToken: () => 'tok',
      }
    })
    processDriveFilesWithAiIngester()
    expect(cand2.setTrashed).not.toHaveBeenCalled()
  })
})

describe('off-list canonicalDomain fails closed (#728)', () => {
  const impls = {
    'src/index.js': require('../src/index'),
    'code.gs': require('../code.gs'),
  }
  const HOUSEHOLD = [
    '01_Household',
    '02_Finance_Legal',
    '03_Vehicles',
    '04_Family_Health',
    '05_Tech_Infrastructure',
    '06_Work_Career',
    '07_Community_NonProfit',
  ]
  const mkIter = (list) => {
    let i = 0
    return { hasNext: () => i < list.length, next: () => list[i++] }
  }
  const invalidWarnings = () =>
    console.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.startsWith('[invalid-domain]'))

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  describe.each(Object.keys(impls))('%s', (name) => {
    const {
      resolveTargetDomainForFiling_,
      reconcileMetadataWithDirectDomain_,
      findAutoFileDestinationId_,
      autoFileInboxItem: autoFile,
      getNotePathForDomain: notePath,
    } = impls[name]

    test('off-list domain resolves to empty string and warns with raw domain and file', () => {
      const res = resolveTargetDomainForFiling_(
        { canonicalDomain: '99_Unknown', originalName: 'scan-001.pdf' },
        { canonicalDomains: ['02_Finance_Legal', '01_Household'] },
        '',
        'scan-001.pdf'
      )
      expect(res).toBe('')
      expect(res).not.toBe('02_Finance_Legal')
      expect(res).not.toBe('01_Household')
      const warnings = invalidWarnings()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('"99_Unknown"')
      expect(warnings[0]).toContain('scan-001.pdf')
    })

    test('off-list domain with no config never falls back to 01_Household', () => {
      expect(
        resolveTargetDomainForFiling_({ canonicalDomain: 'nope' }, {}, '')
      ).toBe('')
      expect(resolveTargetDomainForFiling_(null, undefined)).toBe('')
      expect(invalidWarnings()).toHaveLength(2)
      expect(invalidWarnings()[1]).toContain('(unknown file)')
    })

    test('file label falls back to metadata originalName then title', () => {
      const cfg = { canonicalDomains: ['01_Household'] }
      resolveTargetDomainForFiling_(
        { canonicalDomain: 'x', originalName: 'orig.txt' },
        cfg
      )
      resolveTargetDomainForFiling_({ canonicalDomain: 'x', title: 'T1' }, cfg)
      expect(invalidWarnings()[0]).toContain('orig.txt')
      expect(invalidWarnings()[1]).toContain('T1')
    })

    test('valid directDomainParent still takes precedence over an off-list domain', () => {
      expect(
        resolveTargetDomainForFiling_(
          { canonicalDomain: '99_Unknown' },
          { canonicalDomains: ['01_Household', '03_Vehicles'] },
          '03_Vehicles'
        )
      ).toBe('03_Vehicles')
      expect(invalidWarnings()).toHaveLength(0)
    })

    test('in-list domain resolves unchanged without a warning', () => {
      expect(
        resolveTargetDomainForFiling_(
          { canonicalDomain: '03_Vehicles' },
          { canonicalDomains: HOUSEHOLD },
          ''
        )
      ).toBe('03_Vehicles')
      expect(invalidWarnings()).toHaveLength(0)
    })

    test('reconcile leaves metadata untouched when no valid domain resolves', () => {
      const meta = { canonicalDomain: '99_Unknown', subLabel: 'Misc' }
      expect(
        reconcileMetadataWithDirectDomain_(meta, 'NotAllowed', {
          canonicalDomains: ['01_Household'],
        })
      ).toBe(meta)
    })

    test('findAutoFileDestinationId_ returns empty and skips Drive lookups for an off-list domain', () => {
      const driveApp = {
        getRootFolder: jest.fn(),
        getFolderById: jest.fn(),
      }
      expect(
        findAutoFileDestinationId_(
          { canonicalDomain: '99_Unknown', subLabel: 'X' },
          '',
          { canonicalDomains: ['01_Household'] },
          driveApp
        )
      ).toBe('')
      expect(driveApp.getRootFolder).not.toHaveBeenCalled()
      expect(driveApp.getFolderById).not.toHaveBeenCalled()
    })

    test('autoFileInboxItem leaves an off-list inbox file in place without renaming', () => {
      const householdDir = {
        getName: () => '01_Household',
        getFoldersByName: jest.fn(() => mkIter([])),
        createFolder: jest.fn(),
      }
      const getRootFolder = jest.fn(() => ({
        getFoldersByName: () => mkIter([householdDir]),
        createFolder: jest.fn(() => householdDir),
      }))
      const file = {
        getName: () => 'scan-002.txt',
        getMimeType: () => 'text/plain',
        getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
        getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
        setName: jest.fn(),
        moveTo: jest.fn(),
      }
      const res = autoFile(
        file,
        { canonicalDomain: '99_Unknown', title: 'Scan', organization: ['Org'] },
        { canonicalDomains: ['01_Household'] },
        { DriveApp: { getRootFolder } }
      )
      expect(res).toEqual({ moved: false, reason: 'invalid-domain' })
      expect(file.moveTo).not.toHaveBeenCalled()
      expect(file.setName).not.toHaveBeenCalled()
      expect(householdDir.createFolder).not.toHaveBeenCalled()
      const warnings = invalidWarnings()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('"99_Unknown"')
      expect(warnings[0]).toContain('scan-002.txt')
    })

    test('getNotePathForDomain warns for an unknown domain and returns no path', () => {
      expect(notePath('99_Unknown', '', '2026-10-15', 'quarterly')).toBeNull()
      const warnings = console.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.startsWith('[getNotePathForDomain]'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('"99_Unknown"')
      expect(invalidWarnings()).toHaveLength(0)
    })

    test('household note paths are unchanged in index, quarterly and monthly modes', () => {
      HOUSEHOLD.forEach((d) => {
        expect(notePath(d, '', '2026-10-15', 'index')).toBe(d + '/index.md')
        expect(notePath(d, '', '2026-10-15', 'quarterly')).toBe(
          d + '/activity/2026-Q4.md'
        )
        expect(notePath(d, '', '2026-10-15', 'monthly')).toBe(
          d + '/activity/2026-10.md'
        )
      })
      expect(invalidWarnings()).toHaveLength(0)
    })
  })

  test('completeFileFilingAndTagging_ does not tag a stale pending entry with an off-list domain', () => {
    const { completeFileFilingAndTagging_ } = require('../code.gs')
    const propStore = {}
    const props = {
      getProperty: (k) => propStore[k] || null,
      setProperty: (k, v) => {
        propStore[k] = String(v)
      },
      deleteProperty: (k) => {
        delete propStore[k]
      },
    }
    const file = {
      getId: () => 'stale-1',
      getName: () => 'stale.txt',
      getMimeType: () => 'text/plain',
      getLastUpdated: () => new Date('2026-10-10T12:00:00Z'),
      getParents: () => mkIter([{ getName: () => '00_Inbox' }]),
      setName: jest.fn(),
      moveTo: jest.fn(),
      setDescription: jest.fn(),
      getDescription: () => '',
    }
    impls['code.gs'].writePendingTaggingMap_(props, {
      'stale-1': {
        originalName: 'stale.txt',
        metadata: { canonicalDomain: '99_Unknown', title: 'Stale' },
      },
    })
    expect(
      impls['code.gs'].readPendingTaggingMap_(props)['stale-1']
    ).toBeDefined()
    const res = completeFileFilingAndTagging_(
      file,
      { canonicalDomain: '99_Unknown', title: 'Stale' },
      'stale.txt',
      { canonicalDomains: ['01_Household'] },
      {
        DriveApp: { getRootFolder: jest.fn() },
        Utilities: { formatDate: () => '2026-10-10' },
      },
      props
    )
    expect(res).toBe(false)
    expect(file.moveTo).not.toHaveBeenCalled()
    expect(file.setName).not.toHaveBeenCalled()
    expect(file.setDescription).not.toHaveBeenCalled()
    expect(
      impls['code.gs'].readPendingTaggingMap_(props)['stale-1']
    ).toBeUndefined()
  })

  test('processDriveFilesWithAiIngester leaves an off-list answer in 00_Inbox without GitHub append', () => {
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    const propStore = {}
    global.getDriveIngesterConfig = () => ({
      geminiApiKey: 'test-key',
      githubToken: 'tok',
      canonicalDomains: HOUSEHOLD,
      inboxFolderName: '00_Inbox',
    })
    global.appendMarkdownEntryToGitHubRepo = jest.fn(() => true)
    global.LockService = {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
    }
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => propStore[k] || null,
        setProperty: (k, v) => {
          propStore[k] = v
        },
        deleteProperty: (k) => {
          delete propStore[k]
        },
      }),
    }
    global.MimeType = { GOOGLE_DOCS: 'gdoc', PLAIN_TEXT: 'text/plain' }
    global.Utilities = {
      sleep: jest.fn(),
      formatDate: jest.fn(() => '2026-10-15'),
    }
    global.UrlFetchApp = {
      fetch: jest.fn(() =>
        makeResponse(
          200,
          geminiBody(
            JSON.stringify({
              canonicalDomain: '99_Unknown',
              subLabel: 'Misc',
              docDate: '2026-10-15',
              organization: ['Org'],
              title: 'Mystery',
              tags: ['misc'],
              people: [],
              summary: 'Synthetic summary',
            })
          )
        )
      ),
    }
    const inboxDir = { getId: () => 'inbox-id', getName: () => '00_Inbox' }
    const householdDir = {
      getId: () => 'house-id',
      getName: () => '01_Household',
      getFoldersByName: () => mkIter([]),
      createFolder: jest.fn(),
      getParents: () => mkIter([]),
    }
    const rootDir = {
      getFoldersByName: (n) =>
        mkIter(
          n === '00_Inbox'
            ? [inboxDir]
            : n === '01_Household'
              ? [householdDir]
              : []
        ),
      createFolder: jest.fn(),
    }
    const file = {
      getId: () => 'mystery-1',
      getName: () => 'raw_mystery.txt',
      setName: jest.fn(),
      moveTo: jest.fn(),
      getParents: () => mkIter([inboxDir]),
      getMimeType: () => 'text/plain',
      getBlob: () => ({ getDataAsString: () => 'synthetic text' }),
      getLastUpdated: () => new Date('2026-10-15T12:00:00Z'),
      getUrl: () => 'https://drive.google.com/file/d/mystery-1',
      isTrashed: () => false,
      getDescription: () => '',
      setDescription: jest.fn(),
    }
    global.Drive = { Files: { update: jest.fn() } }
    let searchCount = 0
    global.DriveApp = {
      getRootFolder: () => rootDir,
      getFileById: (id) => (id === 'mystery-1' ? file : null),
      searchFiles: () => {
        searchCount++
        return searchCount === 1 ? mkIter([file]) : mkIter([])
      },
    }

    processDriveFilesWithAiIngester()

    expect(global.UrlFetchApp.fetch).toHaveBeenCalled()
    expect(file.moveTo).not.toHaveBeenCalled()
    expect(file.setName).not.toHaveBeenCalled()
    expect(file.setDescription).not.toHaveBeenCalled()
    expect(global.Drive.Files.update).not.toHaveBeenCalled()
    expect(householdDir.createFolder).not.toHaveBeenCalled()
    expect(global.appendMarkdownEntryToGitHubRepo).not.toHaveBeenCalled()
    const warnings = invalidWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('"99_Unknown"')
    expect(warnings[0]).toContain('raw_mystery.txt')
    delete global.appendMarkdownEntryToGitHubRepo
  })
})

describe('off-list domain on in-place rename path fails closed (#728 review)', () => {
  const mkIter = (list) => {
    let i = 0
    return { hasNext: () => i < list.length, next: () => list[i++] }
  }
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  for (const [label, mod] of [
    ['src/index.js', require('../src/index')],
    ['code.gs', require('../code.gs')],
  ]) {
    it(`${label}: file under a domain subfolder with off-list metadata returns invalid-domain`, () => {
      const root = {
        getId: () => 'root',
        getName: () => 'House',
        getParents: () => mkIter([]),
      }
      const domainDir = {
        getId: () => 'd',
        getName: () => '07_Community_NonProfit',
        getParents: () => mkIter([root]),
      }
      const subDir = {
        getId: () => 's',
        getName: () => 'Taxes',
        getParents: () => mkIter([domainDir]),
      }
      const file = {
        getId: () => 'f1',
        getName: () => 'raw.pdf',
        getMimeType: () => 'application/pdf',
        getLastUpdated: () => new Date('2026-12-06'),
        getParents: () => mkIter([subDir]),
        setName: jest.fn(),
      }
      const result = mod.executeDriveFilingOrInPlaceRename_(
        file,
        { canonicalDomain: '99_Unknown', title: 'X', docDate: '2026-12-06' },
        {
          canonicalDomains: ['07_Community_NonProfit'],
          driveRootFolderId: 'root',
        },
        { DriveApp: { getFolderById: () => root } }
      )
      expect(result.reason).toBe('invalid-domain')
      expect(file.setName).not.toHaveBeenCalled()
    })
  }
})

describe('optional responseSchema for allowlisted models (#736)', () => {
  const { getDriveIngesterConfig } = require('../config.gs')
  const registry = require('../domain-profiles.gs')
  const impls = {
    'src/index.js': require('../src/index'),
    'code.gs': require('../code.gs'),
  }
  const HOUSEHOLD = registry.getDomainProfileFolders(
    registry.DEFAULT_DOMAIN_PROFILE
  )
  const CHAIN = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemma-4-31b-it']

  const recordingFetch = (responder) => {
    const calls = []
    return {
      calls,
      UrlFetchApp: {
        fetch: (url, options) => {
          calls.push({ url, options })
          return responder(calls.length - 1)
        },
      },
    }
  }
  const modelOf = (url) => url.split('/models/')[1].split(':')[0]
  const failAll = () => makeResponse(500, 'err')

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
    delete global.PropertiesService
  })

  describe('config.gs SCHEMA_ENFORCED_MODELS', () => {
    test('defaults to an empty allowlist', () => {
      global.PropertiesService = {
        getScriptProperties: () => ({ getProperty: () => null }),
      }
      expect(getDriveIngesterConfig().schemaEnforcedModels).toEqual([])
    })

    test('parses comma-separated exact model IDs, trimming blanks', () => {
      global.PropertiesService = {
        getScriptProperties: () => ({
          getProperty: (k) =>
            k === 'SCHEMA_ENFORCED_MODELS'
              ? ' gemini-2.5-flash , ,gemini-2.5-pro '
              : null,
        }),
      }
      expect(getDriveIngesterConfig().schemaEnforcedModels).toEqual([
        'gemini-2.5-flash',
        'gemini-2.5-pro',
      ])
    })
  })

  describe.each(Object.keys(impls))('%s', (name) => {
    const mod = impls[name]

    test('schema builder enum equals the active profile domains', () => {
      const schema = mod.buildGeminiResponseSchema_()
      expect(schema.type).toBe('OBJECT')
      expect(schema.properties.canonicalDomain).toEqual({
        type: 'STRING',
        enum: HOUSEHOLD,
      })
      expect(schema.required).toContain('canonicalDomain')
      expect(schema.required).toEqual(
        expect.arrayContaining(['people', 'tags', 'summary'])
      )
      // Fresh copy each call so callers cannot mutate the registry.
      expect(
        mod.buildGeminiResponseSchema_().properties.canonicalDomain.enum
      ).not.toBe(schema.properties.canonicalDomain.enum)
      for (const key of ['people', 'organization', 'tags']) {
        expect(schema.properties[key]).toEqual({
          type: 'ARRAY',
          items: { type: 'STRING' },
        })
      }
    })

    test('schema builder uses an explicitly passed profile', () => {
      const custom = { domains: [{ folder: 'Alpha' }, { folder: 'Beta' }] }
      const schema = mod.buildGeminiResponseSchema_(custom)
      expect(schema.properties.canonicalDomain.enum).toEqual(['Alpha', 'Beta'])
    })

    test('analyzeDocumentWithAi sends the selected profile domains in the request schema enum', () => {
      // This test verifies the caller (analyzeDocumentWithAi) passes the selected
      // profile to the schema builder, ensuring the request uses the profile's
      // domains rather than a default. It mocks registry resolution for a synthetic
      // profile and asserts the captured Gemini request schema enum reflects that profile.
      const household = registry.getDomainProfile(
        registry.DEFAULT_DOMAIN_PROFILE
      )
      const synthetic = {
        ...household,
        domains: [{ folder: 'Alpha' }, { folder: 'Beta' }],
      }
      const original = registry.getDomainProfile
      jest
        .spyOn(registry, 'getDomainProfile')
        .mockImplementation((n) =>
          n === 'synthetic' ? synthetic : original(n)
        )
      const rec = recordingFetch(failAll)
      mod.analyzeDocumentWithAi(
        'doc.txt',
        'synthetic text',
        {
          domainProfile: 'synthetic',
          canonicalDomains: ['Alpha', 'Beta'],
          geminiModels: ['gemini-2.5-flash'],
          geminiApiKey: 'k',
          schemaEnforcedModels: ['gemini-2.5-flash'],
        },
        { UrlFetchApp: rec.UrlFetchApp, Utilities: { sleep: jest.fn() } }
      )
      expect(rec.calls).toHaveLength(1)
      const body = JSON.parse(rec.calls[0].options.payload)
      expect(
        body.generationConfig.responseSchema.properties.canonicalDomain.enum
      ).toEqual(['Alpha', 'Beta'])
    })

    test('allowlist match is exact, never inferred from the model name', () => {
      const cfg = { schemaEnforcedModels: ['gemini-2.5-flash'] }
      expect(mod.isSchemaEnforcedModel_('gemini-2.5-flash', cfg)).toBe(true)
      expect(mod.isSchemaEnforcedModel_('gemini-2.5-flash-lite', cfg)).toBe(
        false
      )
      expect(mod.isSchemaEnforcedModel_('gemini-2.5-pro', cfg)).toBe(false)
      expect(mod.isSchemaEnforcedModel_('gemini-2.5-flash', {})).toBe(false)
      expect(
        mod.isSchemaEnforcedModel_('gemini-2.5-flash', {
          schemaEnforcedModels: 'gemini-2.5-flash',
        })
      ).toBe(false)
      expect(mod.isSchemaEnforcedModel_('gemini-2.5-flash', undefined)).toBe(
        false
      )
    })

    test('allowlisted endpoints carry responseSchema; others are byte-identical to no allowlist', () => {
      const baseline = recordingFetch(failAll)
      mod.analyzeDocumentWithAi(
        'doc.txt',
        'synthetic text',
        { canonicalDomains: HOUSEHOLD, geminiModels: CHAIN, geminiApiKey: 'k' },
        { UrlFetchApp: baseline.UrlFetchApp, Utilities: { sleep: jest.fn() } }
      )
      const enforced = recordingFetch(failAll)
      mod.analyzeDocumentWithAi(
        'doc.txt',
        'synthetic text',
        {
          canonicalDomains: HOUSEHOLD,
          geminiModels: CHAIN,
          geminiApiKey: 'k',
          schemaEnforcedModels: ['gemini-2.5-flash'],
        },
        { UrlFetchApp: enforced.UrlFetchApp, Utilities: { sleep: jest.fn() } }
      )

      expect(baseline.calls.map((c) => modelOf(c.url))).toEqual(CHAIN)
      expect(enforced.calls.map((c) => modelOf(c.url))).toEqual(CHAIN)

      // Default (empty allowlist): no generationConfig anywhere.
      for (const call of baseline.calls) {
        expect(JSON.parse(call.options.payload).generationConfig).toBe(
          undefined
        )
      }

      // Allowlisted gemini-2.5-flash: JSON mime + domain enum.
      const flash = JSON.parse(enforced.calls[0].options.payload)
      expect(flash.generationConfig.responseMimeType).toBe('application/json')
      expect(
        flash.generationConfig.responseSchema.properties.canonicalDomain.enum
      ).toEqual(HOUSEHOLD)
      expect(flash.contents).toEqual(
        JSON.parse(baseline.calls[0].options.payload).contents
      )

      // Non-allowlisted models: byte-identical options to the default run.
      for (const i of [1, 2]) {
        expect(enforced.calls[i].options).toStrictEqual(
          baseline.calls[i].options
        )
        expect(enforced.calls[i].url).toBe(baseline.calls[i].url)
      }
    })

    test('allowlisted model still goes through extractJsonSubstring and post-hoc domain validation', () => {
      const { UrlFetchApp, calls } = recordingFetch(() =>
        makeResponse(
          200,
          geminiBody(
            'Here you go:\n```json\n{"canonicalDomain":"99_Unknown","title":"T"}\n```'
          )
        )
      )
      const config = {
        canonicalDomains: HOUSEHOLD,
        geminiModels: ['gemini-2.5-flash'],
        geminiApiKey: 'k',
        schemaEnforcedModels: ['gemini-2.5-flash'],
      }
      const metadata = mod.analyzeDocumentWithAi('doc.txt', 'x', config, {
        UrlFetchApp,
        Utilities: { sleep: jest.fn() },
      })
      expect(calls).toHaveLength(1)
      expect(
        JSON.parse(calls[0].options.payload).generationConfig.responseSchema
      ).toBeDefined()
      expect(metadata).toEqual({ canonicalDomain: '99_Unknown', title: 'T' })
      expect(
        mod.resolveTargetDomainForFiling_(metadata, config, '', 'doc.txt')
      ).toBe('')
      expect(
        console.warn.mock.calls.some((c) =>
          String(c[0]).startsWith('[invalid-domain]')
        )
      ).toBe(true)
    })

    test('falls back from allowlisted model to non-allowlisted one with a plain request', () => {
      const { UrlFetchApp, calls } = recordingFetch((i) =>
        i === 0
          ? makeResponse(500, 'err')
          : makeResponse(200, geminiBody('{"canonicalDomain":"03_Vehicles"}'))
      )
      const metadata = mod.analyzeDocumentWithAi(
        'doc.txt',
        'x',
        {
          canonicalDomains: HOUSEHOLD,
          geminiModels: ['gemini-2.5-flash', 'gemma-4-31b-it'],
          geminiApiKey: 'k',
          schemaEnforcedModels: ['gemini-2.5-flash'],
        },
        { UrlFetchApp, Utilities: { sleep: jest.fn() } }
      )
      expect(metadata).toEqual({ canonicalDomain: '03_Vehicles' })
      expect(calls.map((c) => modelOf(c.url))).toEqual([
        'gemini-2.5-flash',
        'gemma-4-31b-it',
      ])
      expect(
        JSON.parse(calls[0].options.payload).generationConfig
      ).toBeDefined()
      expect(JSON.parse(calls[1].options.payload)).toEqual({
        contents: JSON.parse(calls[0].options.payload).contents,
      })
    })
  })
})

describe('domain profile binding (issue #732)', () => {
  const { getDriveIngesterConfig } = require('../config.gs')
  const registry = require('../domain-profiles.gs')
  const HOUSEHOLD_DOMAINS = registry.getDomainProfileFolders('household')
  const originalProps = global.PropertiesService
  const withProps = (values) => {
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(values, k) ? values[k] : null,
      }),
    }
  }
  const BUSINESS = {
    name: 'business',
    domains: [{ folder: 'A_Ops' }, { folder: 'B_Sales' }],
    notePathPrefix: 'business/',
  }

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
    global.PropertiesService = originalProps
  })

  describe('config.gs profile resolution', () => {
    test('defaults to household when DOMAIN_PROFILE is unset or blank', () => {
      for (const value of [null, '', '   ']) {
        withProps({ DOMAIN_PROFILE: value })
        const config = getDriveIngesterConfig()
        expect(config.domainProfile).toBe('household')
        expect(config.domainProfileInvalid).toBe(false)
        expect(config.canonicalDomains).toStrictEqual(HOUSEHOLD_DOMAINS)
      }
      expect(console.error).not.toHaveBeenCalled()
    })

    test('DOMAIN_PROFILE property selects the profile (trimmed)', () => {
      withProps({ DOMAIN_PROFILE: '  household ' })
      const config = getDriveIngesterConfig()
      expect(config.domainProfile).toBe('household')
      expect(config.domainProfileInvalid).toBe(false)
      expect(config.canonicalDomains).toStrictEqual(HOUSEHOLD_DOMAINS)
    })

    test('unknown DOMAIN_PROFILE fails closed with [invalid-profile]', () => {
      withProps({ DOMAIN_PROFILE: 'no-such-profile' })
      const config = getDriveIngesterConfig()
      expect(config.domainProfile).toBe('no-such-profile')
      expect(config.domainProfileInvalid).toBe(true)
      expect(config.canonicalDomains).toStrictEqual([])
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('[invalid-profile]')
      )
    })
  })

  for (const [label, load] of [
    ['src/index.js', () => require('../src/index')],
    ['code.gs', () => require('../code.gs')],
  ]) {
    describe(label + ' getNotePathForDomain profile namespacing', () => {
      const { getNotePathForDomain } = load()

      test('household paths are unchanged with no, named, or object profile', () => {
        for (const profile of [
          undefined,
          null,
          'household',
          registry.getDomainProfile('household'),
        ]) {
          expect(
            getNotePathForDomain(
              '03_Vehicles',
              '',
              '2026-10-15',
              'index',
              profile
            )
          ).toBe('03_Vehicles/index.md')
          expect(
            getNotePathForDomain(
              '03_Vehicles',
              '',
              '2026-10-15',
              'quarterly',
              profile
            )
          ).toBe('03_Vehicles/activity/2026-Q4.md')
          expect(
            getNotePathForDomain(
              '03_Vehicles',
              '',
              '2026-10-15',
              'monthly',
              profile
            )
          ).toBe('03_Vehicles/activity/2026-10.md')
        }
      })

      test('non-household profile namespaces index and shard paths', () => {
        expect(
          getNotePathForDomain('A_Ops', '', '2026-10-15', 'index', BUSINESS)
        ).toBe('business/A_Ops/index.md')
        expect(
          getNotePathForDomain('A_Ops', '', '2026-10-15', 'quarterly', BUSINESS)
        ).toBe('business/A_Ops/activity/2026-Q4.md')
        expect(
          getNotePathForDomain('B_Sales', '', '2026-10-15', 'monthly', BUSINESS)
        ).toBe('business/B_Sales/activity/2026-10.md')
        expect(
          getNotePathForDomain('A_Ops', '', 'bad-date', 'quarterly', BUSINESS)
        ).toBe('business/A_Ops/index.md')
        expect(
          getNotePathForDomain(
            '03_Vehicles',
            '',
            '2026-10-15',
            'index',
            BUSINESS
          )
        ).toBeNull()
      })

      test('unknown profile name fails closed with [invalid-profile]', () => {
        expect(
          getNotePathForDomain(
            '03_Vehicles',
            '',
            '2026-10-15',
            'quarterly',
            'no-such-profile'
          )
        ).toBeNull()
        expect(console.warn).toHaveBeenCalledWith(
          expect.stringContaining('[invalid-profile]')
        )
      })
    })
  }

  describe('getReconciliationTables_', () => {
    test('returns reconciliation tables for household config', () => {
      const householdConfig = { domainProfile: 'household' }
      const tables = getReconciliationTables_(householdConfig)
      expect(tables).toHaveProperty('INGESTER_SUBLABEL_FOLDER_MAP')
      expect(tables).toHaveProperty('DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_')
      expect(tables).toHaveProperty('DOMAIN_DEFAULT_SUBLABEL_')
      expect(
        Object.keys(tables.INGESTER_SUBLABEL_FOLDER_MAP).length
      ).toBeGreaterThan(0)
    })

    test('returns reconciliation tables for business config', () => {
      const businessConfig = { domainProfile: 'business' }
      const tables = getReconciliationTables_(businessConfig)
      expect(tables).toHaveProperty('INGESTER_SUBLABEL_FOLDER_MAP')
      expect(tables).toHaveProperty('DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_')
      expect(tables).toHaveProperty('DOMAIN_DEFAULT_SUBLABEL_')
    })

    test('defaults to household for invalid profile config', () => {
      const invalidConfig = {
        domainProfile: 'no-such-profile',
        domainProfileInvalid: true,
      }
      const tables = getReconciliationTables_(invalidConfig)
      expect(tables).toHaveProperty('INGESTER_SUBLABEL_FOLDER_MAP')
      expect(
        Object.keys(tables.INGESTER_SUBLABEL_FOLDER_MAP).length
      ).toBeGreaterThan(0)
    })

    test('defaults to household when config is null', () => {
      const tables = getReconciliationTables_(null)
      expect(tables).toHaveProperty('INGESTER_SUBLABEL_FOLDER_MAP')
      expect(
        Object.keys(tables.INGESTER_SUBLABEL_FOLDER_MAP).length
      ).toBeGreaterThan(0)
    })
  })

  describe('code.gs entry points fail closed on an invalid profile', () => {
    const gas = require('../code.gs')
    const invalidConfig = {
      geminiApiKey: 'key',
      domainProfile: 'no-such-profile',
      domainProfileInvalid: true,
      canonicalDomains: [],
    }
    const originalConfig = global.getDriveIngesterConfig
    const originalLock = global.LockService
    let tryLock
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {})
      tryLock = jest.fn(() => true)
      global.LockService = {
        getScriptLock: () => ({ tryLock, releaseLock: jest.fn() }),
      }
      global.getDriveIngesterConfig = () => invalidConfig
    })
    afterEach(() => {
      global.getDriveIngesterConfig = originalConfig
      global.LockService = originalLock
    })

    test('processDriveFilesWithAiIngester files nothing', () => {
      expect(gas.processDriveFilesWithAiIngester()).toBeUndefined()
      expect(tryLock).not.toHaveBeenCalled()
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('[invalid-profile]')
      )
    })

    test('resumeQuarantinedDriveTagging files nothing', () => {
      expect(gas.resumeQuarantinedDriveTagging('g-1')).toBe(0)
      expect(tryLock).not.toHaveBeenCalled()
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('[invalid-profile]')
      )
    })
  })
})

describe('dry-run-only first run after a profile switch (#734)', () => {
  const impls = {
    'src/index.js': require('../src/index'),
    'code.gs': require('../code.gs'),
  }
  const KEY = 'DRIVE_INGESTER_PROFILE:MY_DRIVE'
  const mkProps = (initial) => {
    const store = Object.assign({}, initial)
    return {
      store,
      getProperty: jest.fn((k) =>
        Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null
      ),
      setProperty: jest.fn((k, v) => {
        store[k] = String(v)
      }),
      deleteProperty: jest.fn((k) => {
        delete store[k]
      }),
    }
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  describe.each(Object.keys(impls))('%s', (name) => {
    const {
      profileMarkerKey_,
      detectProfileSwitch_,
      applyProfileSwitchDryRun_,
      recordAppliedProfile_,
    } = impls[name]

    test('marker key is one short key per root (id, then name, then My Drive)', () => {
      expect(profileMarkerKey_({ driveRootFolderId: ' root-id ' })).toBe(
        'DRIVE_INGESTER_PROFILE:root-id'
      )
      expect(
        profileMarkerKey_({
          driveRootFolderId: '',
          driveRootFolderName: 'Filing',
        })
      ).toBe('DRIVE_INGESTER_PROFILE:Filing')
      expect(profileMarkerKey_({})).toBe(KEY)
      expect(profileMarkerKey_(null)).toBe(KEY)
    })

    test('whitespace-only root id falls back to the root name', () => {
      expect(
        profileMarkerKey_({
          driveRootFolderId: '   ',
          driveRootFolderName: ' Filing ',
        })
      ).toBe('DRIVE_INGESTER_PROFILE:Filing')
    })

    test('household upgrade with no recorded profile is not a switch', () => {
      for (const domainProfile of ['household', undefined, '  ']) {
        const props = mkProps({})
        const state = detectProfileSwitch_(props, { domainProfile })
        expect(state).toEqual({
          key: KEY,
          previousProfile: 'household',
          currentProfile: 'household',
          switched: false,
        })
      }
    })

    test('no recorded profile and a non-household profile is a switch', () => {
      const state = detectProfileSwitch_(mkProps({}), {
        domainProfile: 'business',
      })
      expect(state.switched).toBe(true)
      expect(state.previousProfile).toBe('household')
      expect(state.currentProfile).toBe('business')
    })

    test('recorded profile differing from the resolved one is a switch', () => {
      const props = mkProps({ [KEY]: ' business ' })
      const state = detectProfileSwitch_(props, { domainProfile: 'household' })
      expect(state.switched).toBe(true)
      expect(state.previousProfile).toBe('business')
      expect(state.currentProfile).toBe('household')
    })

    test('recorded profile equal to the resolved one is not a switch', () => {
      const props = mkProps({ [KEY]: 'business' })
      expect(
        detectProfileSwitch_(props, { domainProfile: 'business' }).switched
      ).toBe(false)
    })

    test('markers are per root', () => {
      const props = mkProps({ 'DRIVE_INGESTER_PROFILE:root-a': 'business' })
      expect(
        detectProfileSwitch_(props, {
          driveRootFolderId: 'root-a',
          domainProfile: 'business',
        }).switched
      ).toBe(false)
      expect(
        detectProfileSwitch_(props, {
          driveRootFolderId: 'root-b',
          domainProfile: 'business',
        }).switched
      ).toBe(true)
    })

    test('an unreadable marker fails safe to a switch', () => {
      const props = {
        getProperty: () => {
          throw new Error('quota')
        },
      }
      const state = detectProfileSwitch_(props, { domainProfile: 'household' })
      expect(state.switched).toBe(true)
      expect(state.previousProfile).toBe('[unreadable]')
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('[profile-switch]')
      )
      expect(detectProfileSwitch_(null, {}).switched).toBe(true)
    })

    test('a switch returns a dry-run config copy and logs old/new profile', () => {
      const config = { domainProfile: 'household', cleanupDryRun: false }
      const props = mkProps({ [KEY]: 'business' })
      const result = applyProfileSwitchDryRun_(props, config)
      expect(result.profileSwitch.switched).toBe(true)
      expect(result.config).not.toBe(config)
      expect(result.config.cleanupDryRun).toBe(true)
      expect(result.config.domainProfile).toBe('household')
      expect(config.cleanupDryRun).toBe(false)
      const logged = console.log.mock.calls.map((c) => String(c[0]))
      const line = logged.find((m) => m.includes('[profile-switch]'))
      expect(line).toContain('"business"')
      expect(line).toContain('"household"')
      expect(line).toContain('dry-run-only')
    })

    test('a different switch transition resets saved preview progress', () => {
      const config = { domainProfile: 'household', cleanupDryRun: false }
      const props = mkProps({
        [KEY]: 'business',
        DRIVE_INGESTER_PENDING_PREVIEW_CURSOR: 'x',
        DRIVE_INGESTER_SWITCH_TRANSITION: 'other>household',
      })
      applyProfileSwitchDryRun_(props, config)
      expect(props.getProperty('DRIVE_INGESTER_PENDING_PREVIEW_CURSOR')).toBe(
        null
      )
    })

    test('no switch returns the same config untouched and logs nothing', () => {
      const config = { domainProfile: 'household', cleanupDryRun: false }
      const result = applyProfileSwitchDryRun_(mkProps({}), config)
      expect(result.profileSwitch.switched).toBe(false)
      expect(result.config).toBe(config)
      expect(console.log).not.toHaveBeenCalled()
    })

    test('recording stores a non-household profile and clears the key for household', () => {
      const props = mkProps({})
      recordAppliedProfile_(props, {
        key: KEY,
        previousProfile: 'household',
        currentProfile: 'business',
        switched: true,
      })
      expect(props.store[KEY]).toBe('business')
      recordAppliedProfile_(props, {
        key: KEY,
        previousProfile: 'business',
        currentProfile: 'household',
        switched: true,
      })
      expect(props.deleteProperty).toHaveBeenCalledWith(KEY)
      expect(props.store).toEqual({})
    })

    test('returning to household keeps an explicit marker while another root holds a non-default one', () => {
      const props = mkProps({ 'DRIVE_INGESTER_PROFILE:root-a': 'business' })
      props.getProperties = () => props.store
      const state = detectProfileSwitch_(props, {
        driveRootFolderId: 'root-b',
        domainProfile: 'household',
      })
      expect(state.switched).toBe(true)
      recordAppliedProfile_(props, state)
      expect(props.store['DRIVE_INGESTER_PROFILE:root-b']).toBe('household')
      expect(props.store['DRIVE_INGESTER_PROFILE:root-a']).toBe('business')
      expect(
        detectProfileSwitch_(props, {
          driveRootFolderId: 'root-b',
          domainProfile: 'household',
        }).switched
      ).toBe(false)
    })

    test('an unreadable root-change check fails closed to a switch', () => {
      const props = mkProps({})
      props.getProperties = () => {
        throw new Error('quota')
      }
      const state = detectProfileSwitch_(props, {
        driveRootFolderId: 'root-b',
        domainProfile: 'household',
      })
      expect(state.switched).toBe(true)
    })

    test('recording is a no-op without a switch and tolerates write failures', () => {
      const props = mkProps({})
      recordAppliedProfile_(props, { key: KEY, switched: false })
      recordAppliedProfile_(props, null)
      expect(props.setProperty).not.toHaveBeenCalled()
      expect(props.deleteProperty).not.toHaveBeenCalled()
      const failing = {
        setProperty: () => {
          throw new Error('quota')
        },
      }
      expect(() =>
        recordAppliedProfile_(failing, {
          key: KEY,
          currentProfile: 'business',
          switched: true,
        })
      ).not.toThrow()
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('[profile-switch]')
      )
    })
  })

  describe('processDriveFilesWithAiIngester runner', () => {
    const { processDriveFilesWithAiIngester } = require('../code.gs')
    const originalGlobals = {}
    const GLOBAL_NAMES = [
      'getDriveIngesterConfig',
      'LockService',
      'PropertiesService',
      'DocumentApp',
      'MimeType',
      'UrlFetchApp',
      'DriveApp',
      'Utilities',
    ]
    const iter = (items) => {
      let i = 0
      return {
        hasNext: () => i < items.length,
        next: () => items[i++],
        getContinuationToken: () => 'next-cursor',
      }
    }
    let props
    let testFile
    beforeEach(() => {
      for (const n of GLOBAL_NAMES) originalGlobals[n] = global[n]
      global.getDriveIngesterConfig = () => ({
        geminiApiKey: 'test-key',
        githubToken: '',
        domainProfile: 'household',
        canonicalDomains: ['01_Household'],
      })
      global.LockService = {
        getScriptLock: () => ({ tryLock: () => true, releaseLock: jest.fn() }),
      }
      global.PropertiesService = { getScriptProperties: () => props }
      global.DocumentApp = {
        openById: () => ({ getBody: () => ({ getText: () => 'Body text' }) }),
      }
      global.MimeType = {
        GOOGLE_DOCS: 'application/vnd.google-apps.document',
        PLAIN_TEXT: 'text/plain',
      }
      global.Utilities = {
        sleep: jest.fn(),
        formatDate: jest.fn(() => '2026-10-13'),
      }
      global.UrlFetchApp = {
        fetch: () =>
          makeResponse(
            200,
            geminiBody(
              JSON.stringify({
                canonicalDomain: '01_Household',
                subLabel: 'General',
                title: 'Sample Doc',
                tags: ['home'],
                people: [],
                summary: 'Synthetic summary',
              })
            )
          ),
      }
      const folder = (id, folderName, parents) => ({
        getId: () => id,
        getName: () => folderName,
        getParents: () => iter(parents || []),
      })
      const sub = folder('f-sub', 'Primary_House', [
        folder('f-root', '01_Household', []),
      ])
      testFile = {
        getName: () => 'Sample Doc',
        getDescription: () => '',
        setDescription: jest.fn(),
        setName: jest.fn(),
        moveTo: jest.fn(),
        getMimeType: () => 'application/vnd.google-apps.document',
        getId: () => 'doc-734',
        getLastUpdated: () => new Date(),
        getUrl: () => 'https://drive.google.com/file/d/doc-734',
        getParents: () => iter([sub]),
      }
      global.DriveApp = {
        searchFiles: jest.fn(() => iter([testFile])),
        continueFileIterator: jest.fn(),
      }
    })
    afterEach(() => {
      for (const n of GLOBAL_NAMES) global[n] = originalGlobals[n]
    })

    const switchLogs = () =>
      console.log.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('[profile-switch]'))

    test('first run after a switch is dry-run-only, then the next run is live', () => {
      props = mkProps({ [KEY]: 'business' })
      processDriveFilesWithAiIngester()
      expect(testFile.setDescription).not.toHaveBeenCalled()
      expect(testFile.setName).not.toHaveBeenCalled()
      expect(testFile.moveTo).not.toHaveBeenCalled()
      expect(switchLogs()).toHaveLength(1)
      expect(switchLogs()[0]).toContain('"business"')
      expect(switchLogs()[0]).toContain('"household"')
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('[DRY_RUN]')
      )
      // The dry-run run leaves the sweep cursor alone.
      expect(props.store.DRIVE_INGESTER_CONTINUATION_TOKEN).toBeUndefined()
      // The new profile (household) is recorded by clearing the marker.
      expect(props.store[KEY]).toBeUndefined()

      console.log.mockClear()
      processDriveFilesWithAiIngester()
      expect(switchLogs()).toHaveLength(0)
      expect(testFile.setDescription).toHaveBeenCalledWith(
        expect.stringContaining('[AI_INDEXED]')
      )
    })

    test('household upgrade with no recorded profile runs live and writes no marker', () => {
      props = mkProps({})
      processDriveFilesWithAiIngester()
      expect(switchLogs()).toHaveLength(0)
      expect(testFile.setDescription).toHaveBeenCalledWith(
        expect.stringContaining('[AI_INDEXED]')
      )
      expect(props.setProperty).not.toHaveBeenCalledWith(KEY, expect.anything())
      expect(props.deleteProperty).not.toHaveBeenCalledWith(KEY)
    })

    test('a switch preview sweeps from the start with its own token and records only after a full pass', () => {
      props = mkProps({
        [KEY]: 'business',
        DRIVE_INGESTER_CONTINUATION_TOKEN: 'live-token',
      })
      global.DriveApp.searchFiles = jest.fn(() => {
        const it = iter([testFile])
        it.hasNext = () => true
        return it
      })
      processDriveFilesWithAiIngester()
      expect(global.DriveApp.continueFileIterator).not.toHaveBeenCalled()
      expect(props.store.DRIVE_INGESTER_SWITCH_TREE_TOKEN).toBe('next-cursor')
      expect(props.store.DRIVE_INGESTER_CONTINUATION_TOKEN).toBe('live-token')
      expect(props.store[KEY]).toBe('business')

      global.DriveApp.continueFileIterator = jest.fn(() => iter([]))
      processDriveFilesWithAiIngester()
      expect(global.DriveApp.continueFileIterator).toHaveBeenCalledWith(
        'next-cursor'
      )
      expect(props.store.DRIVE_INGESTER_SWITCH_TREE_TOKEN).toBeUndefined()
      expect(props.store[KEY]).toBeUndefined()
    })

    test('a run that throws does not record the profile, so the next run stays dry', () => {
      props = mkProps({ [KEY]: 'business' })
      global.DriveApp.searchFiles = jest.fn(() => {
        throw new Error('drive down')
      })
      processDriveFilesWithAiIngester()
      expect(props.store[KEY]).toBe('business')
    })
  })
})

describe('dry-run preview of pending tagging queue (#734 review)', () => {
  describe.each(['../src/index.js', '../code.gs'])('%s', (modPath) => {
    test('logs intended pending filing without mutating queue or state', () => {
      const { processPendingTagging_, recordPendingTagging_ } = require(modPath)
      const readMap = require(modPath).readPendingTaggingMap_
      const store = {}
      const props = {
        getProperty: (k) =>
          Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
        setProperty: jest.fn((k, v) => {
          store[k] = String(v)
        }),
        deleteProperty: jest.fn((k) => {
          delete store[k]
        }),
      }
      recordPendingTagging_(props, 'p1', 'scan.pdf', {
        canonicalDomain: '01_Household',
        title: 'Scan',
      })
      recordPendingTagging_(props, 'gone', 'x.pdf', {
        canonicalDomain: '01_Household',
        title: 'X',
      })
      const setName = jest.fn()
      const moveTo = jest.fn()
      const file = {
        getId: () => 'p1',
        getName: () => 'scan.pdf',
        getMimeType: () => 'application/pdf',
        isTrashed: () => false,
        setName,
        moveTo,
        setDescription: jest.fn(),
        getParents: () => ({ hasNext: () => false }),
      }
      const services = {
        DriveApp: {
          getFileById: jest.fn((id) => {
            if (id === 'gone') throw new Error('not found')
            return file
          }),
        },
      }
      const before = JSON.stringify(readMap(props))
      props.setProperty.mockClear()
      props.deleteProperty.mockClear()
      const cfg = { cleanupDryRun: true, canonicalDomains: ['01_Household'] }
      jest.spyOn(console, 'warn').mockImplementation(() => {})
      jest.spyOn(console, 'log').mockImplementation(() => {})
      expect(processPendingTagging_(props, cfg, services, 10)).toBe(0)
      expect(services.DriveApp.getFileById).toHaveBeenCalledWith('p1')
      expect(services.DriveApp.getFileById).toHaveBeenCalledWith('gone')
      expect(setName).not.toHaveBeenCalled()
      expect(moveTo).not.toHaveBeenCalled()
      expect(props.setProperty).not.toHaveBeenCalled()
      expect(props.deleteProperty).not.toHaveBeenCalled()
      expect(JSON.stringify(readMap(props))).toBe(before)
      jest.restoreAllMocks()
    })

    test('budget-limited preview rotates through the queue via a dedicated cursor', () => {
      const mod = require(modPath)
      const store = {}
      const props = {
        getProperty: (k) => (k in store ? store[k] : null),
        setProperty: (k, v) => {
          store[k] = String(v)
        },
        deleteProperty: (k) => {
          delete store[k]
        },
      }
      for (const id of ['a', 'b', 'c']) {
        mod.recordPendingTagging_(props, id, id + '.pdf', {
          canonicalDomain: '01_Household',
          title: id,
        })
      }
      const seen = []
      const services = {
        DriveApp: {
          getFileById: jest.fn((id) => {
            seen.push(id)
            throw new Error('skip')
          }),
        },
      }
      jest.spyOn(console, 'warn').mockImplementation(() => {})
      const cfg = { cleanupDryRun: true }
      mod.processPendingTagging_(props, cfg, services, 2)
      expect(seen).toEqual(['a', 'b'])
      expect(store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR).toBe('c')
      expect(store.DRIVE_INGESTER_PENDING_CURSOR).toBeUndefined()
      mod.processPendingTagging_(props, cfg, services, 2)
      expect(seen).toEqual(['a', 'b', 'c', 'a'])
      expect(store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR).toBe('b')
      mod.processPendingTagging_(props, cfg, services, 2)
      expect(store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR).toBeUndefined()
      jest.restoreAllMocks()
    })

    test('a failed preview holds the cursor at the failed entry, and an empty queue clears it', () => {
      const mod = require(modPath)
      const store = {}
      const props = {
        getProperty: (k) => (k in store ? store[k] : null),
        setProperty: (k, v) => {
          store[k] = String(v)
        },
        deleteProperty: (k) => {
          delete store[k]
        },
      }
      for (const id of ['a', 'b']) {
        mod.recordPendingTagging_(props, id, id + '.pdf', {
          canonicalDomain: '01_Household',
          title: id,
        })
      }
      jest.spyOn(console, 'warn').mockImplementation(() => {})
      const services = {
        DriveApp: {
          getFileById: jest.fn(() => ({
            isTrashed: () => false,
            getMimeType: () => {
              throw new Error('boom')
            },
          })),
        },
      }
      mod.processPendingTagging_(props, { cleanupDryRun: true }, services, 10)
      expect(store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR).toBe('a')

      store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR = 'stale'
      for (const k of Object.keys(store)) {
        if (k.startsWith('DRIVE_INGESTER_PENDING_TAGGING')) delete store[k]
      }
      mod.processPendingTagging_(props, { cleanupDryRun: true }, services, 10)
      expect(store.DRIVE_INGESTER_PENDING_PREVIEW_CURSOR).toBeUndefined()
      jest.restoreAllMocks()
    })

    test('preview tolerates unreadable queue, missing DriveApp, trashed and malformed entries', () => {
      const mod = require(modPath)
      jest.spyOn(console, 'warn').mockImplementation(() => {})
      expect(
        mod.processPendingTagging_(
          { getProperty: () => '{bad' },
          { cleanupDryRun: true },
          {},
          5
        )
      ).toBe(0)
      const store = {}
      const props = {
        getProperty: (k) => (k in store ? store[k] : null),
        setProperty: (k, v) => {
          store[k] = String(v)
        },
        deleteProperty: (k) => {
          delete store[k]
        },
      }
      mod.recordPendingTagging_(props, 't1', 't.pdf', { title: 'T' })
      const cfg = { cleanupDryRun: true }
      expect(mod.processPendingTagging_(props, cfg, {}, 5)).toBe(0)
      expect(mod.processPendingTagging_(props, cfg, { DriveApp: {} }, 5)).toBe(
        0
      )
      const getFileById = jest.fn(() => ({ isTrashed: () => true }))
      expect(
        mod.processPendingTagging_(props, cfg, { DriveApp: { getFileById } }, 0)
      ).toBe(0)
      expect(getFileById).toHaveBeenCalledTimes(1)
      expect(
        mod.processPendingTagging_(
          props,
          cfg,
          { DriveApp: { getFileById: () => null } },
          5
        )
      ).toBe(0)
      expect(mod.readPendingTaggingMap_(props).t1).toBeDefined()
      jest.restoreAllMocks()
    })

    test('a getFileById lookup error during preview keeps profile marker unrecorded', () => {
      const mod = require(modPath)
      const store = {}
      const props = {
        getProperty: (k) => (k in store ? store[k] : null),
        setProperty: (k, v) => {
          store[k] = String(v)
        },
        deleteProperty: (k) => {
          delete store[k]
        },
      }
      mod.recordPendingTagging_(props, 'flakyfile', 'doc.pdf', {
        canonicalDomain: '01_Household',
        title: 'Doc',
      })
      jest.spyOn(console, 'warn').mockImplementation(() => {})
      const cfg = {
        cleanupDryRun: true,
        canonicalDomains: ['01_Household'],
        domainProfile: 'household',
      }
      const services = {
        DriveApp: {
          getFileById: jest.fn(() => {
            throw new Error('Drive API transient error')
          }),
        },
      }
      mod.processPendingTagging_(props, cfg, services, 10)
      const profileKey = mod.profileMarkerKey_(cfg)
      const profileSwitch = mod.detectProfileSwitch_(props, cfg)
      expect(profileSwitch.switched).toBe(false)
      mod.recordAppliedProfile_(
        props,
        { switched: true, currentProfile: 'household', key: profileKey },
        0
      )
      expect(store[profileKey]).toBeUndefined()
      jest.restoreAllMocks()
    })
  })
})
