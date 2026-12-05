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
    const res2 = autoFileInboxItem(
      inboxFile2,
      { canonicalDomain: 'unknown', organization: ['Acme'], title: 'plain' },
      { driveRootFolderId: 'shared-root-id' },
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
