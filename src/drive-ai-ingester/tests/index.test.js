const {
  sanitizeDriveSegment,
  setDriveApiPropertiesSafe_,
  getFolderPathForFile,
  isExcludedDriveFile,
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
      .mockReturnValueOnce(makeResponse(200, geminiBody('no json here')))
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
    const DocumentApp = { openById: () => ({ getBody: () => body }) }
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
      'id'
    )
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
        MimeType,
        Utilities,
      })
    ).toBe(true)
    expect(file.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('Domain: 01_Household')
    )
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

    const testFile = {
      getName: () => 'My Test Doc',
      getDescription: () => '',
      setDescription: jest.fn(),
      getMimeType: () => 'application/vnd.google-apps.document',
      getId: () => 'doc123',
      getLastUpdated: () => new Date(),
      getUrl: () => 'https://drive.google.com/file/d/doc123',
    }

    const errorFile = {
      getName: () => 'Corrupt Doc',
      getDescription: () => {
        throw new Error('Corrupt metadata')
      },
    }

    let filesList = [errorFile, testFile]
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

    expect(global.DriveApp.searchFiles).toHaveBeenCalled()
    expect(testFile.setDescription).toHaveBeenCalledWith(
      expect.stringContaining('[AI_INDEXED]')
    )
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
    expect(nextVersionedDriveFilename(alwaysBusy, 'dup.pdf', 3)).toBe('dup.pdf')
  })
})
