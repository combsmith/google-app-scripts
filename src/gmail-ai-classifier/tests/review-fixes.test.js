const codeMod = require('../code.gs')
const indexMod = require('../src/index.js')

const DOMAINS = [
  '01_Household',
  '02_Finance_Legal',
  '03_Vehicles',
  '04_Family_Health',
  '05_Tech_Infrastructure',
  '06_Work_Career',
  '07_Community_NonProfit',
]

const label = (name) => ({ getName: () => name })
const msg = (from, extra = {}) => ({ getFrom: () => from, ...extra })

describe.each([
  ['code.gs', codeMod],
  ['src/index.js', indexMod],
])('review fixes (%s)', (_implName, mod) => {
  describe('validateOntologicalClassification completeness', () => {
    test('rejects empty and incomplete objects', () => {
      expect(mod.validateOntologicalClassification({}, DOMAINS)).toBe(false)
      expect(
        mod.validateOntologicalClassification({ confidence: 0.9 }, DOMAINS)
      ).toBe(false)
      expect(
        mod.validateOntologicalClassification(
          { canonicalDomain: null, confidence: 0.9, category: 'Updates' },
          DOMAINS
        )
      ).toBe(false)
    })

    test('accepts a complete object with an explicitly null domain', () => {
      expect(
        mod.validateOntologicalClassification(
          {
            canonicalDomain: null,
            confidence: 0.9,
            category: 'Promotions',
            action: 'archive',
          },
          DOMAINS
        )
      ).toBe(true)
    })
  })

  describe('classifyWithGemini cache key', () => {
    test('different custom prompt rules do not share a cached result', () => {
      const obj = {
        canonicalDomain: null,
        category: 'Updates',
        action: 'archive',
        confidence: 0.9,
      }
      const store = {}
      const cache = {
        get: jest.fn((k) => store[k] || null),
        put: jest.fn((k, v) => {
          store[k] = v
        }),
      }
      const fetch = jest.fn(() => ({
        getResponseCode: () => 200,
        getContentText: () =>
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: JSON.stringify(obj) }] } },
            ],
          }),
      }))
      const services = { CacheService: cache, UrlFetchApp: { fetch } }
      mod.classifyWithGemini(
        'a@x.example',
        's',
        'b',
        { customPromptRules: 'one' },
        services
      )
      mod.classifyWithGemini(
        'a@x.example',
        's',
        'b',
        { customPromptRules: 'two' },
        services
      )
      expect(fetch).toHaveBeenCalledTimes(2)
      mod.classifyWithGemini(
        'a@x.example',
        's',
        'b',
        { customPromptRules: 'two' },
        services
      )
      expect(fetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('owner address matching', () => {
    test('does not treat a suffix-matching sender as the owner', () => {
      const thread = {
        getMessages: () => [msg('Other User <other.me@example.com>')],
      }
      expect(mod.isThreadSentOrRepliedByUser(thread, 'me@example.com')).toBe(
        false
      )
      const own = { getMessages: () => [msg('Me <ME@example.com>')] }
      expect(mod.isThreadSentOrRepliedByUser(own, 'me@example.com')).toBe(true)
    })

    test('deterministic shield ignores suffix senders', () => {
      const thread = {
        getMessages: () => [msg('Other User <other.me@example.com>')],
        getLabels: () => [],
      }
      const result = mod.deterministicRuleClassify_(
        'Other User <other.me@example.com>',
        'Invoice',
        'x',
        thread,
        { userAccountEmail: 'me@example.com', canonicalDomains: DOMAINS }
      )
      expect(!result || result.reasoning !== 'User-Sent Shield').toBe(true)
    })

    test('user-reply shield preserves existing canonical filing', () => {
      const thread = {
        getMessages: () => [msg('bank@x.example'), msg('Me <me@example.com>')],
        getLabels: () => [label('Finance/Bills'), label('Processed')],
      }
      const result = mod.deterministicRuleClassify_(
        'bank@x.example',
        'Invoice',
        'x',
        thread,
        {
          userAccountEmail: 'me@example.com',
          canonicalDomains: DOMAINS,
        }
      )
      expect(result.reasoning).toBe('User-Sent Shield')
      expect(result.canonicalDomain).toBe('02_Finance_Legal')
      expect(result.subLabel).toBe('Finance/Bills')
      expect(result.action).toBe('keep')
    })
  })

  describe('deterministic guards', () => {
    const cfg = {
      userAccountEmail: 'me@example.com',
      canonicalDomains: DOMAINS,
    }

    test('suspicious sign-in warnings stay in Primary', () => {
      const result = mod.deterministicRuleClassify_(
        'no-reply@accounts.example.com',
        'Security alert for your account: suspicious sign-in blocked',
        'Review suspicious activity',
        null,
        cfg
      )
      expect(result.category).toBe('Primary')
      expect(result.action).toBe('keep')
    })

    test('routine sign-in pings are still archived', () => {
      const result = mod.deterministicRuleClassify_(
        'no-reply@accounts.example.com',
        'Your verification code is 123456',
        'Use this code',
        null,
        cfg
      )
      expect(result.action).toBe('archive')
    })

    test('urgent school conference requests are not treated as broadcasts', () => {
      const result = mod.deterministicRuleClassify_(
        'Teacher <teacher@school.example>',
        'Urgent: attendance conference required',
        'Please reply today',
        null,
        { ...cfg, schoolDomains: 'school.example' }
      )
      expect(result.category).toBe('Primary')
      expect(result.action).toBe('keep')

      const snippetActionable = mod.deterministicRuleClassify_(
        'Teacher <teacher@school.example>',
        'Attendance update for your child',
        'Urgent: please reply today to confirm a conference about your child.',
        null,
        { ...cfg, schoolDomains: 'school.example' }
      )
      expect(snippetActionable.category).toBe('Primary')
      expect(snippetActionable.action).toBe('keep')
      expect(snippetActionable.reasoning).toBe('Teacher 1:1 Shield')
    })
  })

  describe('cleanConflictingLabels', () => {
    test('keeps unrelated user nested labels', () => {
      const personal = label('Personal/Follow-Up')
      const stale = label('Household/General')
      const thread = {
        getLabels: () => [personal, stale],
        removeLabel: jest.fn(),
      }
      mod.cleanConflictingLabels(thread, '02_Finance_Legal', 'Finance/Bills', {
        canonicalDomains: DOMAINS,
      })
      expect(thread.removeLabel).toHaveBeenCalledWith(stale)
      expect(thread.removeLabel).not.toHaveBeenCalledWith(personal)
    })
  })

  describe('retention whole-thread eligibility', () => {
    test('keeps threads with a recent or starred message', () => {
      const old = new Date(Date.now() - 3 * 365 * 24 * 3600 * 1000)
      const mk = (over) => ({
        getId: () => 't',
        getFirstMessageSubject: () => 's',
        getLabels: () => [label('Promotions')],
        getMessages: () => [msg('promo@store.example')],
        getLastMessageDate: () => old,
        moveToTrash: jest.fn(),
        ...over,
      })
      const recent = mk({ getLastMessageDate: () => new Date() })
      const starred = mk({ hasStarredMessages: () => true })
      const eligible = mk({})
      mod.purgeExpiredEmailsByRetentionPolicy(
        { userAccountEmail: 'me@example.com', canonicalDomains: DOMAINS },
        {
          GmailApp: {
            search: jest.fn((q, off) =>
              off === 0 ? [recent, starred, eligible] : []
            ),
          },
        }
      )
      expect(recent.moveToTrash).not.toHaveBeenCalled()
      expect(starred.moveToTrash).not.toHaveBeenCalled()
      expect(eligible.moveToTrash).toHaveBeenCalled()
    })
  })

  describe('Drive attachment duplicate handling', () => {
    const file = (bytes, id) => ({
      getBytes: () => bytes,
      getBlob: () => ({ getBytes: () => bytes }),
      getSize: () => bytes.length,
      getId: () => id,
      getName: () => 'invoice.pdf',
      getUrl: () => 'https://drive.example/' + id,
    })

    test('failed digests never count as duplicates', () => {
      const prev = global.Utilities
      global.Utilities = {
        DigestAlgorithm: { MD5: 'MD5' },
        computeDigest: () => {
          throw new Error('digest failed')
        },
      }
      try {
        let consumed = false
        const existing = {
          hasNext: () => !consumed,
          next: () => {
            consumed = true
            return file([4, 5, 6], 'e')
          },
        }
        expect(
          mod.isDuplicateAttachment(existing, file([1, 2, 3], 'n'), {})
        ).toBe(false)
      } finally {
        global.Utilities = prev
      }
    })
  })

  describe('config processed label', () => {
    test('default unprocessed query uses the configured processed label', () => {
      const prev = global.PropertiesService
      global.PropertiesService = {
        getScriptProperties: () => ({
          getProperty: (k) => (k === 'PROCESSED_LABEL' ? 'AI/Done' : null),
        }),
      }
      try {
        const cfg = require('../config.gs').getAiClassifierConfig()
        expect(cfg.unprocessedQuery).toContain('-label:AI/Done')
        expect(cfg.unprocessedQuery).not.toContain('-label:Processed')
      } finally {
        global.PropertiesService = prev
      }
    })
  })

  describe('config retry label', () => {
    test('default unprocessed query uses the configured retry label', () => {
      const prev = global.PropertiesService
      global.PropertiesService = {
        getScriptProperties: () => ({
          getProperty: (k) => (k === 'RETRY_LABEL' ? 'Ops/Retry' : null),
        }),
      }
      try {
        const cfg = require('../config.gs').getAiClassifierConfig()
        expect(cfg.retryLabel).toBe('Ops/Retry')
        expect(cfg.unprocessedQuery).toContain('label:Ops/Retry OR')
        expect(cfg.unprocessedQuery).not.toContain('AI/Needs-Retry')
      } finally {
        global.PropertiesService = prev
      }
    })
  })

  describe('config manual-review label', () => {
    test('default unprocessed query uses the configured manual-review label', () => {
      const prev = global.PropertiesService
      global.PropertiesService = {
        getScriptProperties: () => ({
          getProperty: (k) =>
            k === 'MANUAL_REVIEW_LABEL' ? 'Ops/Review' : null,
        }),
      }
      try {
        const cfg = require('../config.gs').getAiClassifierConfig()
        expect(cfg.manualReviewLabel).toBe('Ops/Review')
        expect(cfg.unprocessedQuery).toContain('-label:Ops/Review')
        expect(cfg.unprocessedQuery).not.toContain('AI/Manual-Review')
      } finally {
        global.PropertiesService = prev
      }
    })
  })

  describe('doesDriveFileMatchThreadAttachment_ cross-thread content match', () => {
    const att = { getSize: () => 5 }
    const file = {
      getDescription: () => 'Thread-ID: other',
      getSize: () => 5,
      getBlob: () => 'blob',
    }
    const helperFns = { getFileHash: () => 'same-hash' }

    test('rejects another thread file by default', () => {
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 'mine', helperFns)
      ).toBe(false)
    })

    test('accepts identical content from another thread for audits', () => {
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 'mine', {
          ...helperFns,
          allowCrossThreadContentMatch: true,
        })
      ).toBe(true)
    })

    test('still rejects differing content for audits', () => {
      let n = 0
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 'mine', {
          getFileHash: () => 'h' + n++,
          allowCrossThreadContentMatch: true,
        })
      ).toBe(false)
    })
  })

  describe('same-thread attachment provenance requires a content match', () => {
    const att = { getSize: () => 5 }
    const file = {
      getDescription: () => 'Thread-ID: mine',
      getSize: () => 5,
      getBlob: () => 'blob',
    }

    test('rejects a same-thread file whose content differs', () => {
      let n = 0
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 'mine', {
          getFileHash: () => 'h' + n++,
        })
      ).toBe(false)
    })

    test('accepts a same-thread file whose content matches', () => {
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 'mine', {
          getFileHash: () => 'same',
        })
      ).toBe(true)
    })
  })

  describe('isSubLabelOfDomain_', () => {
    test('only accepts sub-labels that resolve to the domain', () => {
      expect(mod.isSubLabelOfDomain_('Finance/Bills', '02_Finance_Legal')).toBe(
        true
      )
      expect(
        mod.isSubLabelOfDomain_('02_Finance_Legal/Bills', '02_Finance_Legal')
      ).toBe(true)
      expect(
        mod.isSubLabelOfDomain_('Personal/Follow-Up', '02_Finance_Legal')
      ).toBe(false)
      expect(mod.isSubLabelOfDomain_('Tech/Alerts', '02_Finance_Legal')).toBe(
        false
      )
    })
  })

  describe('manual-payment bill notices fall through to semantic classification', () => {
    const cfg = { billingSenderDomains: 'utility.example' }
    test('bill-ready with manual payment due is not archived', () => {
      expect(
        mod.deterministicRuleClassify_(
          'billing@utility.example',
          'Your bill is ready',
          'Autopay is disabled. Please pay $150 by November 1 to avoid interruption of service.',
          null,
          cfg
        )
      ).toBeNull()
    })

    test('routine bill-ready notice is still archived', () => {
      const r = mod.deterministicRuleClassify_(
        'billing@utility.example',
        'Your bill is ready',
        'Your statement is available online.',
        null,
        cfg
      )
      expect(r.category).toBe('Updates')
      expect(r.action).toBe('archive')
    })
  })

  describe('round-3 review fixes', () => {
    test('doesDriveFileMatchThreadAttachment_ rejects when hashes are unavailable', () => {
      const file = { getSize: () => 5, getBlob: () => 'blob' }
      const att = { getSize: () => 5 }
      expect(
        mod.doesDriveFileMatchThreadAttachment_(file, att, 't', {
          getFileHash: () => '',
        })
      ).toBe(false)
    })

    test('family shield matches complete addresses only', () => {
      const cfg = {
        familyEmails: 'relative@example.com',
        userAccountEmail: 'me@example.com',
        canonicalDomains: DOMAINS,
      }
      const hit = mod.deterministicRuleClassify_(
        'Relative <relative@example.com>',
        'Hello',
        'hi',
        null,
        cfg
      )
      expect(hit && hit.subLabel).toBe('Family/Correspondence')
      const miss = mod.deterministicRuleClassify_(
        'other.relative@example.com',
        'Hello',
        'hi',
        null,
        cfg
      )
      expect(miss && miss.subLabel).not.toBe('Family/Correspondence')
    })

    test('shared root folder ID is used instead of creating a private tree', () => {
      const shared = {
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: jest.fn((n) => ({
          n,
          getFoldersByName: () => ({ hasNext: () => false }),
          createFolder: jest.fn((m) => ({ m })),
        })),
      }
      const drive = {
        getRootFolder: jest.fn(),
        getFolderById: jest.fn(() => shared),
      }
      mod.ensureDriveTaxonomyFolder('02_Finance_Legal', 'Bills', drive, {
        rootFolderId: 'shared-id',
      })
      expect(drive.getFolderById).toHaveBeenCalledWith('shared-id')
      expect(drive.getRootFolder).not.toHaveBeenCalled()
    })

    describe('retention', () => {
      const old = new Date(Date.now() - 3 * 365 * 24 * 3600 * 1000)
      const mk = (id, over) => ({
        getId: () => id,
        getFirstMessageSubject: () => 's',
        getLabels: () => [label('Promotions')],
        getMessages: () => [msg('promo@store.example')],
        getLastMessageDate: () => old,
        moveToTrash: jest.fn(),
        ...over,
      })

      test('keeps mixed Promotions/Primary conversations', () => {
        const mixed = mk('mixed')
        const promo = mk('promo')
        const Gmail = {
          Users: {
            Threads: {
              get: (u, id) => ({
                messages:
                  id === 'mixed'
                    ? [
                        { labelIds: ['CATEGORY_PROMOTIONS'] },
                        { labelIds: ['CATEGORY_PERSONAL'] },
                      ]
                    : [{ labelIds: ['CATEGORY_PROMOTIONS'] }],
              }),
            },
          },
        }
        mod.purgeExpiredEmailsByRetentionPolicy(
          { userAccountEmail: 'me@example.com', canonicalDomains: DOMAINS },
          {
            Gmail,
            GmailApp: {
              search: jest.fn((q, off) => (off === 0 ? [mixed, promo] : [])),
            },
          }
        )
        expect(mixed.moveToTrash).not.toHaveBeenCalled()
        expect(promo.moveToTrash).toHaveBeenCalled()
      })

      test('persists a cursor past permanently exempt threads', () => {
        const store = {}
        const PropertiesService = {
          getScriptProperties: () => ({
            getProperty: (k) => store[k] || null,
            setProperty: (k, v) => {
              store[k] = v
            },
          }),
        }
        const exempt = Array.from({ length: 50 }, (_, i) =>
          mk('e' + i, { getLabels: () => [label('02_Finance_Legal/Bills')] })
        )
        const eligible = mk('ok')
        const search = jest.fn((q, off, size) => {
          const all = exempt.concat([eligible])
          return all.slice(off, off + size)
        })
        const run = () =>
          mod.purgeExpiredEmailsByRetentionPolicy(
            { userAccountEmail: 'me@example.com', canonicalDomains: DOMAINS },
            { PropertiesService, GmailApp: { search } }
          )
        run()
        expect(eligible.moveToTrash).toHaveBeenCalled()
        // reached the end of the results, so the cursor resets
        expect(store.RETENTION_PURGE_OFFSET).toBe('0')
      })
    })
  })

  describe('processThreadBatch attachment persistence failures', () => {
    test('removes Processed and queues retry when Drive persistence fails', () => {
      const processed = label('Processed')
      const added = []
      const removed = []
      const att = {
        getName: () => 'bill.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => 2048,
        getBytes: () => [1, 2, 3],
      }
      const thread = {
        getId: () => 't-fail',
        getMessages: () => [
          {
            getFrom: () => 'someone@example.com',
            getSubject: () => 'Invoice',
            getPlainBody: () => 'Please see attached',
            getAttachments: () => [att],
          },
        ],
        addLabel: jest.fn((l) => added.push(l.getName())),
        removeLabel: jest.fn((l) => removed.push(l.getName())),
      }
      const body = {
        canonical_label: '02_Finance_Legal/Taxes',
        confidence: 0.5,
        reasoning: 'ok',
      }
      const services = {
        GmailApp: {
          getUserLabelByName: jest.fn(() => null),
          createLabel: jest.fn((n) => label(n)),
        },
        UrlFetchApp: {
          fetch: jest.fn(() => ({
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                candidates: [
                  { content: { parts: [{ text: JSON.stringify(body) }] } },
                ],
              }),
          })),
        },
        DriveApp: {
          getRootFolder: () => {
            throw new Error('quota')
          },
        },
      }
      const results = mod.processThreadBatch(
        [thread],
        {
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
          canonicalDomains: ['02_Finance_Legal/Taxes'],
          geminiApiKey: 'k',
          modelEndpoint: 'https://example.com/m',
          autoFilterConfidenceThreshold: 0.95,
        },
        services
      )
      expect(processed.getName()).toBe('Processed')
      expect(results[0].status).toBe('attachment_persistence_failed')
      expect(removed).toContain('Processed')
      expect(added).toContain('AI/Needs-Retry')
    })
  })

  describe('shared deduplicated attachments during realignment', () => {
    test('recordDriveFileCoOwner_ appends a new thread once', () => {
      let desc = 'Thread-ID: a'
      const file = {
        getDescription: () => desc,
        setDescription: jest.fn((d) => {
          desc = d
        }),
      }
      mod.recordDriveFileCoOwner_(file, 'b')
      mod.recordDriveFileCoOwner_(file, 'b')
      expect(file.setDescription).toHaveBeenCalledTimes(1)
      expect(desc).toBe('Thread-ID: a\nThread-ID: b')
      expect(mod.isDriveFileSharedWithOtherThreads_(file, 'a')).toBe(true)
      expect(
        mod.isDriveFileSharedWithOtherThreads_(
          { description: 'Thread-ID: a' },
          'a'
        )
      ).toBe(false)
      expect(() => mod.recordDriveFileCoOwner_(null, 'b')).not.toThrow()
      expect(() =>
        mod.recordDriveFileCoOwner_(
          {
            setDescription: () => {
              throw new Error('ro')
            },
          },
          'b'
        )
      ).not.toThrow()
    })

    test('realigning the original thread copies a shared file instead of moving it', () => {
      const shared = {
        getName: () => 'bill.pdf',
        getDescription: () => 'Thread-ID: thread-a\nThread-ID: thread-b',
        moveTo: jest.fn(),
        makeCopy: jest.fn(),
      }
      const oldFolder = {
        getName: () => 'Bills',
        getFilesByName: () => ({
          hasNext: jest.fn().mockReturnValueOnce(true).mockReturnValue(false),
          next: () => shared,
        }),
      }
      const newFolder = {
        getName: () => 'Taxes',
        getFilesByName: () => ({ hasNext: () => false }),
        createFile: jest.fn(),
      }
      const sub = {
        getFoldersByName: (n) => ({
          hasNext: () => true,
          next: () => (n === 'Taxes' ? newFolder : oldFolder),
        }),
        createFolder: (n) => (n === 'Taxes' ? newFolder : oldFolder),
      }
      const drive = {
        getRootFolder: () => ({
          getFoldersByName: () => ({ hasNext: () => true, next: () => sub }),
          createFolder: () => sub,
        }),
      }
      const att = {
        getName: () => 'bill.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => 15000,
        getBytes: () => new Uint8Array([1, 2, 3]),
      }
      const thread = {
        getId: () => 'thread-a',
        getMessages: () => [
          {
            getFrom: () => 'a@example.com',
            getSubject: () => 'Bill',
            getPlainBody: () => 'x',
            getAttachments: () => [att],
          },
        ],
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Bills')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      }
      const gmail = {
        search: jest.fn(() => [thread]),
        getUserLabelByName: jest.fn((n) => label(n)),
        createLabel: jest.fn((n) => label(n)),
      }
      mod.reclassifyThreadsByQuery(
        'q',
        { maxThreads: 5, dryRun: false },
        {
          canonicalDomains: ['02_Finance_Legal'],
          processedLabel: 'Processed',
        },
        {
          GmailApp: gmail,
          DriveApp: drive,
          classifyFn: () => ({
            canonicalDomain: '02_Finance_Legal',
            subLabel: 'Finance/Taxes',
            action: 'keep',
            category: 'Primary',
          }),
          getFileHash: () => 'h',
        }
      )
      expect(shared.makeCopy).toHaveBeenCalledWith('bill.pdf', newFolder)
      expect(shared.moveTo).not.toHaveBeenCalled()
    })

    test('ready-prescription notices stay in Primary/keep while routine refill notices archive', () => {
      const ready = mod.deterministicRuleClassify_(
        'notify@cvs.com',
        'Your prescription is ready',
        'Please pick up your prescription at the pharmacy counter.',
        null,
        {}
      )
      expect(ready).toMatchObject({
        canonicalDomain: '04_Family_Health',
        subLabel: 'Family/Health-Medical',
        category: 'Primary',
        action: 'keep',
      })

      const refill = mod.deterministicRuleClassify_(
        'notify@cvs.com',
        'Refill confirmation',
        'Your prescription refill has been confirmed.',
        null,
        {}
      )
      expect(refill).toMatchObject({
        canonicalDomain: '04_Family_Health',
        subLabel: 'Family/Health-Medical',
        category: 'Updates',
        action: 'archive',
      })
    })

    test('auditAndBackfillCanonicalAttachments records co-ownership when reusing an existing attachment', () => {
      const pdfBytes = Buffer.from('same pdf bytes', 'utf-8')
      let desc = '[AI_INDEXED] 2026-01-01\nThread-ID: thread-a'
      const existingFile = {
        getName: () => 'statement.pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        getDescription: () => desc,
        setDescription: jest.fn((next) => {
          desc = next
        }),
        getBlob: () => ({ getBytes: () => pdfBytes }),
      }
      const makeIter = (items) => {
        let idx = 0
        return {
          hasNext: () => idx < items.length,
          next: () => items[idx++],
        }
      }
      const targetFolder = {
        getName: () => 'Bills',
        getFilesByName: () => makeIter([existingFile]),
        searchFiles: () => makeIter([]),
        getFiles: () => makeIter([]),
      }
      const domainFolder = {
        getFoldersByName: () => makeIter([targetFolder]),
        createFolder: () => targetFolder,
      }
      const drive = {
        getRootFolder: () => ({
          getFoldersByName: () => makeIter([domainFolder]),
          createFolder: () => domainFolder,
        }),
      }
      const att = {
        getName: () => 'statement.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
      }
      const threadB = {
        getId: () => 'thread-b',
        getFirstMessageSubject: () => 'Statement copy',
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Bills')],
        getMessages: () => [
          {
            getFrom: () => 'billing@example.com',
            getSubject: () => 'Statement copy',
            getAttachments: () => [att],
          },
        ],
      }
      const gmail = {
        search: jest.fn(() => [threadB]),
        getUserLabels: () => [label('Finance/Bills'), label('AI/Needs-Retry')],
      }

      const report = mod.auditAndBackfillCanonicalAttachments(
        { dryRun: false, maxThreads: 10 },
        { canonicalDomains: ['02_Finance_Legal'] },
        {
          GmailApp: gmail,
          DriveApp: drive,
        }
      )

      expect(report.alreadyStoredAndTagged).toBe(1)
      expect(
        mod.isDriveFileSharedWithOtherThreads_(existingFile, 'thread-a')
      ).toBe(true)

      // Also verify untagged existing file with prior Thread-ID provenance
      desc = 'Thread-ID: thread-a'
      const report2 = mod.auditAndBackfillCanonicalAttachments(
        { dryRun: false, maxThreads: 10 },
        {
          canonicalDomains: ['02_Finance_Legal'],
          driveRootFolderId: 'shared-1',
        },
        {
          GmailApp: gmail,
          DriveApp: {
            ...drive,
            getFolderById: () => ({
              getFoldersByName: () => makeIter([domainFolder]),
              createFolder: () => domainFolder,
            }),
          },
        }
      )
      expect(report2.alreadyStoredUntagged).toBe(1)
      expect(
        mod.isDriveFileSharedWithOtherThreads_(existingFile, 'thread-a')
      ).toBe(true)
    })

    test('auditEmailClassifications paginates beyond the first 50 matches and persists continuation cursor', () => {
      const makeCompliantThread = (i) => ({
        getId: () => 't-ok-' + i,
        getFirstMessageSubject: () => 'Statement ' + i,
        getMessages: () => [{ getFrom: () => 'billing@example.com' }],
        getLabels: () => [
          label('Processed'),
          label('02_Finance_Legal'),
          label('Finance/Bills'),
        ],
      })
      const orphanThread = {
        getId: () => 't-orphan-51',
        getFirstMessageSubject: () => 'Important unfiled conversation',
        getMessages: () => [{ getFrom: () => 'person@example.com' }],
        getLabels: () => [label('Processed')],
      }
      const allThreads = Array.from({ length: 50 }, (_, i) =>
        makeCompliantThread(i)
      ).concat([orphanThread])

      const search = jest.fn((_q, start, max) =>
        allThreads.slice(start, start + max)
      )
      const store = {}
      const props = {
        getProperty: (k) => store[k] || null,
        setProperty: (k, v) => {
          store[k] = v
        },
      }

      const report = mod.auditEmailClassifications(
        {
          processedLabel: 'Processed',
          canonicalDomains: ['02_Finance_Legal'],
        },
        {
          GmailApp: { search },
          PropertiesService: { getScriptProperties: () => props },
        }
      )

      expect(search).toHaveBeenCalledTimes(2)
      expect(report.scannedCount).toBe(51)
      expect(report.flaggedCount).toBe(1)
      expect(report.findings[0].flags).toEqual(
        expect.arrayContaining([
          expect.stringContaining('MISSING_CANONICAL_DOMAIN'),
        ])
      )
      expect(store.AUDIT_CLASSIFICATIONS_OFFSET).toBe('0')

      // Also verify continuation cursor across runs when auditMaxPages is 1
      const r1 = mod.auditEmailClassifications(
        {
          processedLabel: 'Processed',
          canonicalDomains: ['02_Finance_Legal'],
          auditMaxPages: 1,
        },
        {
          GmailApp: { search },
          PropertiesService: { getScriptProperties: () => props },
        }
      )
      expect(r1.scannedCount).toBe(50)
      expect(r1.flaggedCount).toBe(0)
      expect(store.AUDIT_CLASSIFICATIONS_OFFSET).toBe('50')

      const r2 = mod.auditEmailClassifications(
        {
          processedLabel: 'Processed',
          canonicalDomains: ['02_Finance_Legal'],
          auditMaxPages: 1,
        },
        {
          GmailApp: { search },
          PropertiesService: { getScriptProperties: () => props },
        }
      )
      expect(r2.scannedCount).toBe(1)
      expect(r2.flaggedCount).toBe(1)
      expect(store.AUDIT_CLASSIFICATIONS_OFFSET).toBe('0')

      // Also verify wrap-around when stored offset is past the end of results
      store.AUDIT_CLASSIFICATIONS_OFFSET = '500'
      const r3 = mod.auditEmailClassifications(
        {
          processedLabel: 'Processed',
          canonicalDomains: ['02_Finance_Legal'],
        },
        {
          GmailApp: { search },
          PropertiesService: { getScriptProperties: () => props },
        }
      )
      expect(r3.scannedCount).toBe(51)
      expect(store.AUDIT_CLASSIFICATIONS_OFFSET).toBe('0')
    })

    test('processEmailsWithAiClassifier covers secondary sweep cursor, taxonomy label retry/escalation, and inbox restoration', () => {
      const store = { SECONDARY_SWEEP_OFFSET: '30' }
      const props = {
        getProperty: (k) => store[k] || null,
        setProperty: (k, v) => {
          store[k] = v
        },
      }
      const cacheStore = { retry_count_t_escalate: '4' }
      const cache = {
        get: (k) => cacheStore[k] || null,
        put: (k, v) => {
          cacheStore[k] = v
        },
        remove: (k) => {
          delete cacheStore[k]
        },
      }

      const makeThread = (
        id,
        subject,
        from,
        inInbox = false,
        extraLabels = []
      ) => ({
        getId: () => id,
        getFirstMessageSubject: () => subject,
        getMessages: () => [
          {
            getFrom: () => from,
            getSubject: () => subject,
            getPlainBody: () => 'body',
            getAttachments: () => [],
          },
        ],
        getLabels: () => extraLabels.map((n) => label(n)),
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
        moveToArchive: jest.fn(),
        moveToInbox: jest.fn(),
        isInInbox: () => inInbox,
      })

      // 1. Secondary sweep wrap-around and cursor persistence
      const sweepThread = makeThread(
        't-sweep',
        'Offer Letter',
        'hr@company.example',
        true,
        ['AI/Needs-Retry']
      )
      const searchSweep = jest.fn((q, offset) => {
        if (q.includes('in:inbox is:unread')) {
          return offset > 0 ? [] : [sweepThread]
        }
        return []
      })
      mod.processEmailsWithAiClassifier(
        {
          geminiApiKey: 'k',
          unprocessedQuery: 'q',
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
          manualReviewLabel: 'AI/Manual-Review',
          canonicalDomains: DOMAINS,
        },
        {
          GmailApp: {
            search: searchSweep,
            getUserLabelByName: (n) => label(n),
            createLabel: (n) => label(n),
          },
          PropertiesService: { getScriptProperties: () => props },
          CacheService: { getScriptCache: () => cache },
        }
      )
      expect(store.SECONDARY_SWEEP_OFFSET).toBe('0')

      // 2. Taxonomy label unavailable (retry < 5 and escalation >= 5) + recovered inbox restoration
      const tRetry = makeThread(
        't_retry',
        'Your verification code is 111111',
        'auth@example.com'
      )
      const tEscalate = makeThread(
        't_escalate',
        'Your verification code is 222222',
        'auth@example.com',
        false,
        ['AI/Needs-Retry']
      )
      const tRestore = makeThread(
        't_restore',
        'Your prescription is ready',
        'notify@cvs.com',
        false,
        ['AI/Needs-Retry']
      )
      mod.processEmailsWithAiClassifier(
        {
          geminiApiKey: 'k',
          unprocessedQuery: 'q',
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
          manualReviewLabel: 'AI/Manual-Review',
          canonicalDomains: DOMAINS,
        },
        {
          GmailApp: {
            search: () => [tRetry, tEscalate, tRestore],
            getUserLabelByName: (n) =>
              n === 'Tech/Security' ? null : label(n),
            createLabel: (n) => {
              if (n === 'Tech/Security') throw new Error('unavailable')
              return label(n)
            },
          },
          CacheService: { getScriptCache: () => cache },
        }
      )
      expect(tRetry.addLabel).toHaveBeenCalled()
      expect(tEscalate.addLabel).toHaveBeenCalled()
      expect(tEscalate.removeLabel).toHaveBeenCalled()
      expect(tRestore.moveToInbox).toHaveBeenCalled()
    })

    test('reclassifyThreadsByQuery queues retry when attachment persistence fails and ensureDriveTaxonomyFolder preserves held locks', () => {
      const att = {
        getName: () => 'doc.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => 4096,
        getBytes: () => Buffer.from('pdf', 'utf-8'),
      }
      const thread = {
        getId: () => 't-reclass-fail',
        getMessages: () => [
          {
            getFrom: () => 'billing@chase.com',
            getSubject: () => 'Your statement is ready',
            getPlainBody: () => 'autopay confirmation',
            getAttachments: () => [att],
          },
        ],
        getLabels: () => [label('Processed')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
        moveToArchive: jest.fn(),
      }
      mod.reclassifyThreadsByQuery(
        'q',
        { dryRun: false, maxThreads: 5 },
        {
          canonicalDomains: DOMAINS,
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
        },
        {
          GmailApp: {
            search: () => [thread],
            getUserLabelByName: (n) => label(n),
            createLabel: (n) => label(n),
          },
          DriveApp: {
            getRootFolder: () => {
              throw new Error('drive down')
            },
          },
        }
      )
      expect(thread.removeLabel).toHaveBeenCalled()
      expect(thread.addLabel).toHaveBeenCalled()

      // Lock already held by caller is not released inside ensureDriveTaxonomyFolder
      const releaseLock = jest.fn()
      const folder = {
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => folder,
      }
      mod.ensureDriveTaxonomyFolder(
        '02_Finance_Legal',
        'Bills',
        { getRootFolder: () => folder },
        {
          rootFolderName: 'Root',
          lockService: {
            getScriptLock: () => ({
              hasLock: () => true,
              tryLock: jest.fn(),
              releaseLock,
            }),
          },
        }
      )
      expect(releaseLock).not.toHaveBeenCalled()

      expect(() =>
        mod.ensureDriveTaxonomyFolder(
          '02_Finance_Legal',
          'Bills',
          {},
          { rootFolderId: 'shared-missing' }
        )
      ).toThrow('DriveApp service cannot resolve shared root folder ID')

      // Retention wrap-around when RETENTION_PURGE_OFFSET > 0 and message-level star / throw shield
      const old = new Date(Date.now() - 3 * 365 * 24 * 3600 * 1000)
      const msgStarredThread = {
        getId: () => 't-msg-star',
        getLabels: () => [label('Promotions')],
        getLastMessageDate: () => old,
        getMessages: () => [
          { getFrom: () => 'promo@store.example', isStarred: () => true },
        ],
        moveToTrash: jest.fn(),
      }
      const throwThread = {
        getId: () => 't-throw',
        getLabels: () => [label('Promotions')],
        getLastMessageDate: () => {
          throw new Error('bad date')
        },
        getMessages: () => [{ getFrom: () => 'promo@store.example' }],
        moveToTrash: jest.fn(),
      }
      const retStore = { RETENTION_PURGE_OFFSET: '200' }
      mod.purgeExpiredEmailsByRetentionPolicy(
        { userAccountEmail: 'me@example.com', canonicalDomains: DOMAINS },
        {
          PropertiesService: {
            getScriptProperties: () => ({
              getProperty: (k) => retStore[k] || null,
              setProperty: (k, v) => {
                retStore[k] = v
              },
            }),
          },
          GmailApp: {
            search: (_q, off) =>
              off > 0 ? [] : [msgStarredThread, throwThread, null],
          },
        }
      )
      expect(msgStarredThread.moveToTrash).not.toHaveBeenCalled()
      expect(throwThread.moveToTrash).not.toHaveBeenCalled()
      expect(retStore.RETENTION_PURGE_OFFSET).toBe('0')
    })
  })
})

describe.each([
  ['code.gs', codeMod],
  ['src/index.js', indexMod],
])('round-4 review fixes (%s)', (_implName, mod) => {
  test('document scans with rating/star substrings stay eligible', () => {
    const img = (name) => ({ name, size: 200 * 1024 })
    expect(
      mod.evaluateAttachmentEligibility(img('operating-agreement.png')).eligible
    ).toBe(true)
    expect(
      mod.evaluateAttachmentEligibility(img('start-of-care.png')).eligible
    ).toBe(true)
    expect(
      mod.evaluateAttachmentEligibility(img('star-rating.png')).eligible
    ).toBe(false)
  })

  test('extractSenderOrg_ skips ccSLD labels like co/com so acme.co.uk yields Acme', () => {
    expect(mod.extractSenderOrg_('info@acme.co.uk')).toBe('Acme')
    expect(mod.extractSenderOrg_('info@shop.com.au')).toBe('Shop')
  })

  test('compound domain labels resolve to their root domain', () => {
    expect(
      mod.resolveCanonicalDomainFromLabels(['02_Finance_Legal/Bills'])
    ).toBe('02_Finance_Legal')
  })

  test('revertAndQueueMissedCareerEmails skips manual-review threads', () => {
    const thread = {
      getId: () => 'th-manual',
      getLabels: () => [label('AI/Manual-Review')],
      removeLabel: jest.fn(),
      addLabel: jest.fn(),
    }
    const gmail = {
      search: jest.fn(() => [thread]),
      getUserLabelByName: jest.fn((name) => label(name)),
    }
    const res = mod.revertAndQueueMissedCareerEmails(gmail, {})
    expect(res).toEqual([])
    expect(thread.addLabel).not.toHaveBeenCalled()
  })
  test('revertAndQueueMissedCareerEmails skips threads the user already replied to', () => {
    const thread = {
      getId: () => 'th-replied',
      getLabels: () => [],
      getMessages: () => [{ getFrom: () => 'Me <me@example.com>' }],
      removeLabel: jest.fn(),
      addLabel: jest.fn(),
    }
    const gmail = {
      search: jest.fn(() => [thread]),
      getUserLabelByName: jest.fn((name) => label(name)),
    }
    const res = mod.revertAndQueueMissedCareerEmails(gmail, {
      userAccountEmail: 'me@example.com',
    })
    expect(res).toEqual([])
    expect(thread.addLabel).not.toHaveBeenCalled()
  })

  test('revertAndQueueMissedCareerEmails returns [] when the search throws', () => {
    const gmail = {
      search: jest.fn(() => {
        throw new Error('search failed')
      }),
      getUserLabelByName: jest.fn((name) => label(name)),
    }
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    expect(mod.revertAndQueueMissedCareerEmails(gmail, {})).toEqual([])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
  describe('fast-path guards for actionable messages', () => {
    const classify = (sender, subject, snippet) =>
      mod.deterministicRuleClassify_(sender, subject, snippet, null, {})

    test('SaaS plan fast path still archives routine plan notices', () => {
      const res = classify(
        'noreply@cloudflare.com',
        'Your account plan has changed',
        'Plan details'
      )
      expect(res && res.subLabel).toBe('Tech/Alerts')
    })

    test('SaaS plan fast path skips actionable payment failures', () => {
      const res = classify(
        'billing@cloudflare.com',
        'Action required: account plan payment failed',
        'Update your payment method to prevent service suspension'
      )
      expect(!res || res.subLabel !== 'Tech/Alerts').toBe(true)
    })

    test('ParentSquare personal conference requests are not fast-pathed', () => {
      const res = classify(
        'Teacher via ParentSquare <no-reply@parentsquare.com>',
        'Urgent: please confirm the conference for your child',
        'Please reply'
      )
      expect(!res || res.subLabel !== 'Family/School-Student').toBe(true)
    })

    test('ParentSquare broadcasts are still routed to the school label', () => {
      const res = classify(
        'School via ParentSquare <no-reply@parentsquare.com>',
        'Weekly Newsletter',
        'This week at school'
      )
      expect(res && res.subLabel).toBe('Family/School-Student')
    })

    test('PayPal receipt rule excludes outstanding payment requests and money requests', () => {
      const reqBySubject = classify(
        'service@paypal.com',
        'Action required: payment request from Acme',
        'Please pay $150 by Friday'
      )
      expect(reqBySubject).toBeNull()

      const reqBySnippet = classify(
        'service@paypal.com',
        'PayPal transaction ($150.00 USD)',
        'Acme sent you an invoice. Please pay $150 by Friday.'
      )
      expect(reqBySnippet).toBeNull()

      const completedReceipt = classify(
        'service@paypal.com',
        'Receipt for your payment to Acme',
        'You sent a payment of $150.00 USD to Acme.'
      )
      expect(completedReceipt).toMatchObject({
        canonicalDomain: '02_Finance_Legal',
        subLabel: 'Finance/Purchases',
        category: 'Updates',
        action: 'archive',
        reasoning: 'Payment Receipt',
      })
    })

    test('previously unclassified replied threads still get semantic filing and Drive persistence while staying in Primary/keep', () => {
      const pdfBytes = Buffer.from('contractor invoice pdf', 'utf-8')
      const att = {
        getName: () => 'contractor-invoice.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length + 4096,
        getBytes: () => pdfBytes,
      }
      const addedLabels = []
      const repliedUnfiledThread = {
        getId: () => 't-contractor-replied',
        getFirstMessageSubject: () => 'Roof Repair Invoice #402',
        getMessages: () => [
          {
            getFrom: () => 'billing@roofing-contractor.example',
            getSubject: () => 'Roof Repair Invoice #402',
            getPlainBody: () => 'Please see attached invoice for roof repair.',
            getDate: () => new Date('2026-10-01T12:00:00Z'),
            getAttachments: () => [att],
          },
          {
            getFrom: () => 'Me <me@example.com>',
            getSubject: () => 'Re: Roof Repair Invoice #402',
            getPlainBody: () => 'Thanks, received!',
            getDate: () => new Date('2026-10-01T12:30:00Z'),
            getAttachments: () => [],
          },
        ],
        getLabels: () => [],
        addLabel: jest.fn((lb) => addedLabels.push(lb.getName())),
        removeLabel: jest.fn(),
        moveToArchive: jest.fn(),
        moveToTrash: jest.fn(),
      }

      const cfg = {
        geminiApiKey: 'k',
        unprocessedQuery: 'q',
        processedLabel: 'Processed',
        userAccountEmail: 'me@example.com',
        canonicalDomains: DOMAINS,
      }

      // 1. deterministicRuleClassify_ returns null so unclassified replied thread falls through to Gemini
      expect(
        mod.deterministicRuleClassify_(
          'billing@roofing-contractor.example',
          'Roof Repair Invoice #402',
          'Please see attached invoice for roof repair.',
          repliedUnfiledThread,
          cfg
        )
      ).toBeNull()

      // 2. Canonical deterministic rule on a replied thread keeps its canonical domain and shields to Primary/keep
      const repliedDeterministic = mod.deterministicRuleClassify_(
        'service@paypal.com',
        'Receipt for your payment to Acme',
        'You sent a payment of $150.00 USD to Acme.',
        repliedUnfiledThread,
        cfg
      )
      expect(repliedDeterministic).toMatchObject({
        canonicalDomain: '02_Finance_Legal',
        subLabel: 'Finance/Purchases',
        category: 'Primary',
        action: 'keep',
        reasoning: 'User-Sent Shield',
      })

      // 3. processEmailsWithAiClassifier invokes classifyFn, applies canonical label, saves attachment to Drive, and keeps in Primary
      const createdFile = {
        getId: () => 'f-invoice-1',
        getName: () => 'contractor-invoice.pdf',
        getUrl: () => 'https://drive.example/f-invoice-1',
        setDescription: jest.fn(),
      }
      const folder = {
        getName: () => 'Property',
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => folder,
        getFilesByName: () => ({ hasNext: () => false }),
        createFile: jest.fn(() => createdFile),
      }
      const classifyFn = jest.fn(() => ({
        canonicalDomain: '01_Household',
        subLabel: 'Household/Property',
        category: 'Updates',
        action: 'archive',
        confidence: 0.96,
        title: 'Roof Repair Invoice',
        summary: 'Contractor invoice for roof repair.',
      }))

      mod.processEmailsWithAiClassifier(cfg, {
        GmailApp: {
          search: (q) =>
            q.includes('in:inbox is:unread') ? [] : [repliedUnfiledThread],
          getUserLabelByName: (n) => label(n),
          createLabel: (n) => label(n),
        },
        DriveApp: {
          getRootFolder: () => folder,
        },
        classifyFn,
      })

      expect(classifyFn).toHaveBeenCalledTimes(1)
      expect(addedLabels).toContain('Household/Property')
      expect(addedLabels).toContain('Processed')
      expect(folder.createFile).toHaveBeenCalledTimes(1)
      expect(repliedUnfiledThread.moveToArchive).not.toHaveBeenCalled()
      expect(repliedUnfiledThread.moveToTrash).not.toHaveBeenCalled()
    })

    test('direct LinkedIn messages and recruiter outreach fall through to semantic classification while routine social alerts archive', () => {
      const directMessage = classify(
        'messages-noreply@linkedin.com',
        'Alice sent you a message',
        'Hi! Would you be open to discussing an engineering role next Tuesday?'
      )
      expect(directMessage).toBeNull()

      const snippetRecruiterOutreach = classify(
        'notifications@linkedin.com',
        'Alice via LinkedIn',
        'Are you available for a quick call with our hiring manager about an open role?'
      )
      expect(snippetRecruiterOutreach).toBeNull()

      const routineDigest = classify(
        'messages-noreply@linkedin.com',
        'You have 3 new notifications on LinkedIn',
        'See what your connections are sharing this week'
      )
      expect(routineDigest).toMatchObject({
        canonicalDomain: null,
        category: 'Social',
        action: 'archive',
        reasoning: 'News/Newsletter/Social',
      })
    })

    test('Family/Health-Medical maps to canonical Medical_Records subfolder', () => {
      expect(
        mod.resolveTaxonomySubfolderName(
          '04_Family_Health',
          'Family/Health-Medical'
        )
      ).toBe('Medical_Records')
      expect(
        mod.resolveTaxonomySubfolderName('04_Family_Health', 'Family/Medical')
      ).toBe('Medical_Records')
      expect(
        mod.resolveTaxonomySubfolderName('01_Household', 'Household/Supplies')
      ).toBe('Primary_House')
    })

    test('promo fast path requires retail/marketing sender evidence and excludes personal proposals', () => {
      const contractorProposal = classify(
        'contractor@example.com',
        'Revised kitchen proposal',
        'Attached is the revised proposal. I can offer a discount if you approve it by Friday. Please confirm whether to proceed.'
      )
      expect(contractorProposal).toBeNull()

      const retailPromo = classify(
        'deals@store.example.com',
        'Flash Sale: 40% Off Limited Time Offer!',
        'Shop now and save on all clearance items'
      )
      expect(retailPromo).toMatchObject({
        canonicalDomain: null,
        category: 'Promotions',
        action: 'archive',
        reasoning: 'Retail Promo',
      })
    })

    test('persistCanonicalAttachmentsToDrive catches duplicate-lookup failures and marks hadErrors', () => {
      const att = {
        getName: () => 'proposal.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => 8192,
        getBytes: () => Buffer.from('pdf', 'utf-8'),
      }
      const thread = {
        getId: () => 't-dup-throw',
        getMessages: () => [
          {
            getAttachments: () => [att],
          },
        ],
      }
      const throwingFolder = {
        getName: () => 'Primary_House',
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => throwingFolder,
        getFilesByName: () => {
          throw new Error('Drive getFilesByName failed')
        },
      }
      const res = mod.persistCanonicalAttachmentsToDrive(
        thread,
        {
          canonicalDomain: '01_Household',
          subLabel: 'Household/Property',
        },
        { canonicalDomains: DOMAINS },
        {
          DriveApp: {
            getRootFolder: () => throwingFolder,
          },
        }
      )
      expect(res.hadErrors).toBe(true)
    })

    test('processThreadBatch resolves runtime DriveApp and queues retry when Drive is unavailable for eligible attachments', () => {
      const att = {
        getName: () => 'receipt.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => 8192,
        getBytes: () => Buffer.from('pdf', 'utf-8'),
      }
      const makeBatchThread = () => ({
        getId: () => 't-batch-drive',
        getMessages: () => [
          {
            getFrom: () => 'service@paypal.com',
            getSubject: () => 'Receipt for your payment to Acme',
            getPlainBody: () => 'You sent a payment of $25.00 USD',
            getAttachments: () => [att],
          },
        ],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
        moveToArchive: jest.fn(),
      })

      const prevDrive = global.DriveApp
      try {
        // 1. When global DriveApp is absent and services.DriveApp is omitted, queues retry
        delete global.DriveApp
        const tNoDrive = makeBatchThread()
        const rNoDrive = mod.processThreadBatch(
          [tNoDrive],
          {
            processedLabel: 'Processed',
            retryLabel: 'AI/Needs-Retry',
            canonicalDomains: DOMAINS,
            autoFilterConfidenceThreshold: 0.99,
          },
          {
            GmailApp: {
              getUserLabelByName: (n) => label(n),
              createLabel: (n) => label(n),
            },
            UrlFetchApp: { fetch: jest.fn() },
            Gmail: null,
          }
        )
        expect(rNoDrive[0].status).toBe('attachment_persistence_failed')
        expect(tNoDrive.removeLabel).toHaveBeenCalled()

        // 2. When global DriveApp is available and services.DriveApp is omitted, persists attachment
        const createdFile = {
          getId: () => 'f-global-1',
          getName: () => 'receipt.pdf',
          getUrl: () => 'https://drive.example/f-global-1',
          setDescription: jest.fn(),
        }
        const folder = {
          getName: () => 'Purchases',
          getFoldersByName: () => ({ hasNext: () => false }),
          createFolder: () => folder,
          getFilesByName: () => ({ hasNext: () => false }),
          createFile: jest.fn(() => createdFile),
        }
        global.DriveApp = {
          getRootFolder: () => folder,
        }
        const tGlobalDrive = makeBatchThread()
        const rGlobalDrive = mod.processThreadBatch(
          [tGlobalDrive],
          {
            processedLabel: 'Processed',
            retryLabel: 'AI/Needs-Retry',
            canonicalDomains: DOMAINS,
            autoFilterConfidenceThreshold: 0.99,
          },
          {
            GmailApp: {
              getUserLabelByName: (n) => label(n),
              createLabel: (n) => label(n),
            },
            UrlFetchApp: { fetch: jest.fn() },
            Gmail: null,
          }
        )
        expect(rGlobalDrive[0].status).toBe('classified')
        expect(folder.createFile).toHaveBeenCalledTimes(1)
      } finally {
        global.DriveApp = prevDrive
      }
    })

    test('reclassifyThreadsByQuery realigns extracted ZIP folders/files and re-extracts relocated duplicate ZIP archives', () => {
      const zipBytes = Buffer.from('zip-bytes', 'utf-8')
      const pdfBytes = Buffer.from('agreement-pdf', 'utf-8')
      const zipAtt = {
        getName: () => 'documents.zip',
        getContentType: () => 'application/zip',
        getSize: () => zipBytes.length,
        getBytes: () => zipBytes,
      }
      const entryBlob = {
        getName: () => 'agreement.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length + 4096,
        getBytes: () => pdfBytes,
        setName: jest.fn(),
      }
      const zipFileInDrive = {
        getId: () => 'zip-1',
        getName: () => 'documents.zip',
        getUrl: () => 'https://drive.example/zip-1',
        getSize: () => zipBytes.length,
        getBytes: () => zipBytes,
        getBlob: () => ({ getBytes: () => zipBytes }),
        getDescription: () => 'Thread-ID: t-zip-realign',
        moveTo: jest.fn(),
      }
      const extractedFileInOld = {
        getId: () => 'ext-1',
        getName: () => 'agreement.pdf',
        moveTo: jest.fn(),
        makeCopy: jest.fn(),
      }
      const oldExtractedSubfolder = {
        getName: () => 'documents',
        getFiles: () => {
          let done = false
          return {
            hasNext: () => !done,
            next: () => {
              done = true
              return extractedFileInOld
            },
          }
        },
      }
      const destExtractedSubfolder = {
        getName: () => 'documents',
        getFilesByName: () => ({ hasNext: () => false }),
        createFile: jest.fn(() => ({
          getId: () => 'ext-new-1',
          getName: () => 'agreement.pdf',
          getUrl: () => 'https://drive.example/ext-new-1',
          setDescription: jest.fn(),
        })),
      }
      let zipMovedToNew = false
      zipFileInDrive.moveTo = jest.fn(() => {
        zipMovedToNew = true
      })
      const oldFolder = {
        getName: () => 'Bills',
        getFilesByName: () => {
          let done = false
          return {
            hasNext: () => !done,
            next: () => {
              done = true
              return zipFileInDrive
            },
          }
        },
        getFoldersByName: (n) => {
          let done = false
          return {
            hasNext: () => n === 'documents' && !done,
            next: () => {
              done = true
              return oldExtractedSubfolder
            },
          }
        },
      }
      const newFolder = {
        getName: () => 'Career_Interviews',
        getFilesByName: (n) => {
          let done = false
          return {
            hasNext: () => zipMovedToNew && n === 'documents.zip' && !done,
            next: () => {
              done = true
              return zipFileInDrive
            },
          }
        },
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => destExtractedSubfolder,
        createFile: jest.fn(),
      }
      const rootFolder = {
        getFoldersByName: (n) => ({
          hasNext: () => true,
          next: () => ({
            getFoldersByName: () => ({
              hasNext: () => true,
              next: () => (n === '06_Work_Career' ? newFolder : oldFolder),
            }),
            createFolder: () =>
              n === '06_Work_Career' ? newFolder : oldFolder,
          }),
        }),
        createFolder: () => rootFolder,
      }
      const thread = {
        getId: () => 't-zip-realign',
        getMessages: () => [
          {
            getFrom: () => 'hr@company.example',
            getSubject: () => 'Offer Package',
            getPlainBody: () => 'Attached documents.zip',
            getAttachments: () => [zipAtt],
          },
        ],
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Bills')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      }

      mod.reclassifyThreadsByQuery(
        'q',
        { dryRun: false, maxThreads: 5 },
        {
          canonicalDomains: DOMAINS,
          processedLabel: 'Processed',
        },
        {
          GmailApp: {
            search: () => [thread],
            getUserLabelByName: (n) => label(n),
            createLabel: (n) => label(n),
          },
          DriveApp: {
            getRootFolder: () => rootFolder,
          },
          Utilities: {
            unzip: () => [entryBlob],
          },
          classifyFn: () => ({
            canonicalDomain: '06_Work_Career',
            subLabel: 'Work/Career',
            category: 'Primary',
            action: 'keep',
          }),
          getFileHash: () => 'same-hash',
        }
      )

      expect(zipFileInDrive.moveTo).toHaveBeenCalledWith(newFolder)
      expect(extractedFileInOld.moveTo).toHaveBeenCalledWith(
        destExtractedSubfolder
      )
      expect(destExtractedSubfolder.createFile).toHaveBeenCalledWith(entryBlob)
    })

    test('duplicate renamed ZIP re-extraction uses the saved Drive archive name rather than the original attachment name', () => {
      const zipBytes = Buffer.from('renamed-zip-bytes', 'utf-8')
      const pdfBytes = Buffer.from('contract-b-pdf', 'utf-8')
      const zipAtt = {
        getName: () => 'documents.zip',
        getContentType: () => 'application/zip',
        getSize: () => zipBytes.length,
        getBytes: () => zipBytes,
        copyBlob: () => ({
          getName: () => 'documents.zip',
          getContentType: () => 'application/zip',
          getSize: () => zipBytes.length,
          getBytes: () => zipBytes,
          setName: jest.fn(),
        }),
      }
      const entryBlob = {
        getName: () => 'contract-b.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length + 4096,
        getBytes: () => pdfBytes,
        setName: jest.fn(),
      }
      const savedRenamedZip = {
        getId: () => 'zip-renamed-1',
        getName: () => 'documents_120000111.zip',
        getUrl: () => 'https://drive.example/zip-renamed-1',
        getSize: () => zipBytes.length,
        getBytes: () => zipBytes,
        getBlob: () => ({ getBytes: () => zipBytes }),
      }
      const createdSubfolders = []
      const targetFolder = {
        getName: () => 'Career_Interviews',
        getFilesByName: () => ({ hasNext: () => false }),
        searchFiles: () => {
          let done = false
          return {
            hasNext: () => !done,
            next: () => {
              done = true
              return savedRenamedZip
            },
          }
        },
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: jest.fn((n) => {
          createdSubfolders.push(n)
          return {
            getName: () => n,
            getFilesByName: () => ({ hasNext: () => false }),
            createFile: jest.fn(() => ({
              getId: () => 'ext-renamed-1',
              getName: () => 'contract-b.pdf',
              getUrl: () => 'https://drive.example/ext-renamed-1',
              setDescription: jest.fn(),
            })),
          }
        }),
      }
      const rootFolder = {
        getFoldersByName: () => ({
          hasNext: () => true,
          next: () => ({
            getFoldersByName: () => ({
              hasNext: () => true,
              next: () => targetFolder,
            }),
          }),
        }),
      }
      const thread = {
        getId: () => 't-dup-renamed-zip',
        getMessages: () => [
          {
            getAttachments: () => [zipAtt],
          },
        ],
      }

      const saved = mod.persistCanonicalAttachmentsToDrive(
        thread,
        {
          canonicalDomain: '06_Work_Career',
          subLabel: 'Work/Career',
        },
        { canonicalDomains: DOMAINS },
        {
          DriveApp: { getRootFolder: () => rootFolder },
          Utilities: { unzip: () => [entryBlob] },
          getFileHash: () => 'same-zip-hash',
        }
      )

      expect(createdSubfolders).toEqual(['documents_120000111'])
      expect(saved[0].name).toBe('documents_120000111/contract-b.pdf')
    })

    test('preserves existing canonical labels when replacement label creation fails across main, batch, and realignment paths', () => {
      const existingBills = label('Finance/Bills')
      const makeFiledThread = (id) => ({
        getId: () => id,
        getFirstMessageSubject: () => 'Employment Offer Letter',
        getMessages: () => [
          {
            getFrom: () => 'hr@company.example',
            getSubject: () => 'Employment Offer Letter',
            getPlainBody: () =>
              'We are pleased to offer you the position of Staff Engineer.',
            getAttachments: () => [],
          },
        ],
        getLabels: () => [existingBills],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      })

      const failingGmail = (threads) => ({
        search: () => threads,
        getUserLabelByName: (n) => (n === 'Work/Career' ? null : label(n)),
        createLabel: (n) => {
          if (n === 'Work/Career') throw new Error('label quota')
          return label(n)
        },
      })

      // 1. processEmailsWithAiClassifier
      const tMain = makeFiledThread('t-main-preserve')
      mod.processEmailsWithAiClassifier(
        {
          geminiApiKey: 'k',
          unprocessedQuery: 'q',
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
          manualReviewLabel: 'AI/Manual-Review',
          canonicalDomains: DOMAINS,
        },
        {
          GmailApp: failingGmail([tMain]),
        }
      )
      expect(tMain.removeLabel).not.toHaveBeenCalledWith(existingBills)

      // 2. processThreadBatch
      const tBatch = makeFiledThread('t-batch-preserve')
      const batchRes = mod.processThreadBatch(
        [tBatch],
        {
          processedLabel: 'Processed',
          canonicalDomains: DOMAINS,
        },
        {
          GmailApp: failingGmail([tBatch]),
          UrlFetchApp: { fetch: jest.fn() },
          Gmail: null,
        }
      )
      expect(batchRes[0].status).toBe('label_creation_failed')
      expect(tBatch.removeLabel).not.toHaveBeenCalledWith(existingBills)

      // 3. reclassifyThreadsByQuery
      const tReclass = makeFiledThread('t-reclass-preserve')
      mod.reclassifyThreadsByQuery(
        'q',
        { dryRun: false, maxThreads: 5 },
        {
          canonicalDomains: DOMAINS,
          processedLabel: 'Processed',
          retryLabel: 'AI/Needs-Retry',
        },
        {
          GmailApp: failingGmail([tReclass]),
        }
      )
      expect(tReclass.removeLabel).not.toHaveBeenCalledWith(existingBills)
      expect(tReclass.addLabel).toHaveBeenCalled()
    })

    test('reclassifyThreadsByQuery resolves destination filename conflicts before relocating ZIP archives and extracted folders', () => {
      const entryBytesB = Buffer.alloc(4096, 2)
      const zipBytesB = Buffer.alloc(8192, 2)
      const zipBytesA = Buffer.alloc(8192, 1)
      const entryB = {
        getName: () => 'b.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => entryBytesB.length,
        getBytes: () => entryBytesB,
        setName: jest.fn(),
      }
      const zipAttB = {
        getName: () => 'documents.zip',
        getContentType: () => 'application/zip',
        getSize: () => zipBytesB.length,
        getBytes: () => zipBytesB,
        copyBlob: () => ({
          getName: () => 'documents.zip',
          getContentType: () => 'application/zip',
          getSize: () => zipBytesB.length,
          getBytes: () => zipBytesB,
          setName: jest.fn(),
        }),
      }
      const existingZipA = {
        getId: () => 'zip-a-id',
        getName: () => 'documents.zip',
        getUrl: () => 'https://drive.google.com/file/d/zip-a-id',
        getSize: () => zipBytesA.length,
        getDescription: () => 'Thread-ID: t-other',
        getBlob: () => ({
          getBytes: () => zipBytesA,
        }),
      }
      const existingDocsFolderA = {
        getName: () => 'documents',
        getFilesByName: () => ({ hasNext: () => false }),
        createFile: jest.fn(),
      }
      let movedFolderName = 'documents'
      let movedFolderInNew = false
      const oldExtractedFolderB = {
        getName: () => movedFolderName,
        setName: (n) => {
          movedFolderName = n
        },
        moveTo: jest.fn(() => {
          movedFolderInNew = true
        }),
        getFilesByName: (n) => {
          let done = false
          return {
            hasNext: () => n === 'b.pdf' && !done,
            next: () => {
              done = true
              return {
                getName: () => 'b.pdf',
                getSize: () => entryBytesB.length,
                getBlob: () => entryB,
              }
            },
          }
        },
        createFile: jest.fn(),
      }
      let movedZipInNew = false
      const zipFileB = {
        getId: () => 'zip-b-id',
        getName: () => 'documents.zip',
        getUrl: () => 'https://drive.google.com/file/d/zip-b-id',
        getSize: () => zipBytesB.length,
        getDescription: () => 'Thread-ID: t-zip-collide',
        setDescription: jest.fn(),
        getBlob: () => zipAttB,
        moveTo: jest.fn(() => {
          movedZipInNew = true
        }),
      }
      const oldFolder = {
        getName: () => 'Bills',
        getFilesByName: (n) => {
          let done = false
          return {
            hasNext: () => !movedZipInNew && n === 'documents.zip' && !done,
            next: () => {
              done = true
              return zipFileB
            },
          }
        },
        getFoldersByName: (n) => {
          let done = false
          return {
            hasNext: () => !movedFolderInNew && n === 'documents' && !done,
            next: () => {
              done = true
              return oldExtractedFolderB
            },
          }
        },
      }
      const newFolder = {
        getName: () => 'Career_Interviews',
        getFilesByName: (n) => {
          const matches = []
          if (n === 'documents.zip') matches.push(existingZipA)
          if (movedZipInNew && zipFileB.getName() === n) matches.push(zipFileB)
          let idx = 0
          return {
            hasNext: () => idx < matches.length,
            next: () => matches[idx++],
          }
        },
        getFoldersByName: (n) => {
          const matches = []
          if (n === 'documents') matches.push(existingDocsFolderA)
          if (movedFolderInNew && oldExtractedFolderB.getName() === n) {
            matches.push(oldExtractedFolderB)
          }
          let idx = 0
          return {
            hasNext: () => idx < matches.length,
            next: () => matches[idx++],
          }
        },
        createFolder: jest.fn(),
        createFile: jest.fn(),
      }
      const rootFolder = {
        getFoldersByName: (n) => ({
          hasNext: () => true,
          next: () => ({
            getFoldersByName: () => ({
              hasNext: () => true,
              next: () => (n === '06_Work_Career' ? newFolder : oldFolder),
            }),
            createFolder: () =>
              n === '06_Work_Career' ? newFolder : oldFolder,
          }),
        }),
        createFolder: () => rootFolder,
      }
      const thread = {
        getId: () => 't-zip-collide',
        getMessages: () => [
          {
            getFrom: () => 'hr@company.example',
            getSubject: () => 'Offer Package B',
            getPlainBody: () => 'Attached documents.zip',
            getAttachments: () => [zipAttB],
          },
        ],
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Bills')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      }

      mod.reclassifyThreadsByQuery(
        'q',
        { dryRun: false, maxThreads: 5 },
        {
          canonicalDomains: DOMAINS,
          processedLabel: 'Processed',
        },
        {
          GmailApp: {
            search: () => [thread],
            getUserLabelByName: (n) => label(n),
            createLabel: (n) => label(n),
          },
          DriveApp: {
            getRootFolder: () => rootFolder,
          },
          Utilities: {
            formatDate: () => '_091500222',
            unzip: () => [entryB],
          },
          Session: {
            getScriptTimeZone: () => 'GMT',
          },
          classifyFn: () => ({
            canonicalDomain: '06_Work_Career',
            subLabel: 'Work/Career',
            category: 'Primary',
            action: 'keep',
          }),
          getFileHash: (blob) => {
            const bytes =
              typeof blob.getBytes === 'function' ? blob.getBytes() : []
            return bytes[0] === 1
              ? 'hash-a'
              : bytes.length === 8192
                ? 'hash-b'
                : 'hash-entry-b'
          },
        }
      )

      expect(zipFileB.getName()).toBe('documents (v2).zip')
      expect(oldExtractedFolderB.getName()).toBe('documents (v2)')
      expect(existingDocsFolderA.createFile).not.toHaveBeenCalled()
      expect(newFolder.createFile).not.toHaveBeenCalled()
    })

    test('policy update rule requires broadcast evidence and excludes personal attorney correspondence', () => {
      expect(
        mod.deterministicRuleClassify_(
          'lawyer@example.com',
          'Please review the arbitration clause',
          'Attached is the revised settlement agreement. Please reply today with your approval before we file it.',
          null,
          { canonicalDomains: DOMAINS }
        )
      ).toBeNull()
      expect(
        mod.deterministicRuleClassify_(
          'partner@company.com',
          'Arbitration clause discussion',
          'Let us discuss the clause tomorrow morning.',
          null,
          { canonicalDomains: DOMAINS }
        )
      ).toBeNull()
      const broadcastPolicy = mod.deterministicRuleClassify_(
        'no-reply@service.example.com',
        'Updates to our Terms of Service',
        'We are updating our terms of service effective next month.',
        null,
        { canonicalDomains: DOMAINS }
      )
      expect(broadcastPolicy).toMatchObject({
        canonicalDomain: null,
        category: 'Updates',
        action: 'archive',
      })
    })

    test('validateOntologicalClassification and classifyWithGemini reject non-string subLabel before caching', () => {
      expect(
        mod.validateOntologicalClassification(
          {
            canonicalDomain: '02_Finance_Legal',
            subLabel: ['Finance/Bills'],
            confidence: 0.95,
            category: 'Updates',
            action: 'archive',
          },
          DOMAINS
        )
      ).toBe(false)
      expect(
        mod.validateOntologicalClassification(
          {
            canonicalDomain: '02_Finance_Legal',
            subLabel: { name: 'Finance/Bills' },
            confidence: 0.95,
            category: 'Updates',
            action: 'archive',
          },
          DOMAINS
        )
      ).toBe(false)

      const cachePut = jest.fn()
      const res = mod.classifyWithGemini(
        'billing@vendor.example',
        'Invoice',
        'Amount due',
        {
          geminiApiKey: 'test-key',
          canonicalDomains: DOMAINS,
        },
        {
          CacheService: {
            getScriptCache: () => ({
              get: () => null,
              put: cachePut,
            }),
          },
          UrlFetchApp: {
            fetch: () => ({
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            text: JSON.stringify({
                              canonicalDomain: '02_Finance_Legal',
                              subLabel: ['Finance/Bills'],
                              confidence: 0.95,
                              category: 'Updates',
                              action: 'archive',
                            }),
                          },
                        ],
                      },
                    },
                  ],
                }),
            }),
          },
        }
      )
      expect(res).toBeNull()
      expect(cachePut).not.toHaveBeenCalled()
    })
  })

  describe('review thread follow-ups', () => {
    test('career/ labels resolve to the work/career domain', () => {
      expect(mod.resolveCanonicalDomainFromLabels(['Career/Employer'])).toBe(
        '06_Work_Career'
      )
    })

    test('nonprofit matcher is bypassed for actionable correspondence', () => {
      const result = mod.deterministicRuleClassify_(
        'updates@charity.example',
        'Ministry update',
        'Please confirm your volunteer shift this Saturday. Please reply today so we can finalize staffing.',
        { getMessages: () => [], getLabels: () => [] },
        {
          canonicalDomains: DOMAINS,
          customRuleMatchers: ['nonprofit'],
        }
      )
      expect(!result || result.category !== 'Updates').toBe(true)
    })

    test('processThreadBatch processes threads newest first', () => {
      const mkThread = (id, date) => ({
        getId: () => id,
        getLastMessageDate: () => new Date(date),
        getMessages: () => [],
      })
      const results = mod.processThreadBatch(
        [mkThread('old', '2024-01-01'), mkThread('new', '2025-01-01')],
        { processedLabel: 'Processed' },
        { GmailApp: { getUserLabelByName: (n) => ({ getName: () => n }) } }
      )
      expect(results.map((r) => r.threadId)).toEqual(['new', 'old'])
    })

    test('runMissedEmailsSweep builds the recovery query from configured labels', () => {
      const queries = []
      const gmail = {
        search: jest.fn((q) => {
          queries.push(q)
          return []
        }),
        getUserLabelByName: jest.fn((n) => ({ getName: () => n })),
      }
      mod.runMissedEmailsSweep(
        { retryLabel: 'Ops/Retry', processedLabel: 'Ops Done' },
        { GmailApp: gmail }
      )
      const general = queries.find(
        (q) => q.indexOf('newer_than:14d -label') > -1
      )
      expect(general).toBe(
        'label:Ops/Retry OR (newer_than:14d -label:"Ops Done" -label:AI/Manual-Review)'
      )
    })

    test('realignment restores archived Primary/keep threads to the inbox', () => {
      const moveToInbox = jest.fn()
      const thread = {
        getId: () => 'th-offer-archived',
        getMessages: () => [
          {
            getFrom: () => 'hr@employer.example',
            getSubject: () => 'Employment Agreement',
            getPlainBody: () => 'Here is your official employment agreement.',
            getDate: () => new Date(),
          },
        ],
        getLabels: () => [],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
        isInInbox: () => false,
        moveToInbox,
      }
      const gmail = {
        search: jest.fn(() => [thread]),
        getUserLabelByName: jest.fn((n) => ({ getName: () => n })),
      }
      mod.runMissedEmailsSweep({}, { GmailApp: gmail })
      expect(moveToInbox).toHaveBeenCalled()
    })

    test('ensureDriveTaxonomyFolder aborts folder creation when script lock cannot be acquired', () => {
      const createFolder = jest.fn()
      const rootFolder = {
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder,
      }
      expect(() =>
        mod.ensureDriveTaxonomyFolder(
          '02_Finance_Legal',
          'Bills',
          { getRootFolder: () => rootFolder },
          {
            lockService: {
              getScriptLock: () => ({
                hasLock: () => false,
                tryLock: () => false,
                releaseLock: jest.fn(),
              }),
            },
          }
        )
      ).toThrow('Unable to acquire script lock to create Drive folder')
      expect(createFolder).not.toHaveBeenCalled()
    })

    test('developer monitoring fast path excludes actionable billing failures while routing routine alerts', () => {
      expect(
        mod.deterministicRuleClassify_(
          'billing@vercel.com',
          'Action required: payment failed',
          'Please update your payment method to prevent service suspension.',
          null,
          { canonicalDomains: DOMAINS }
        )
      ).toBeNull()
      const routineDeploy = mod.deterministicRuleClassify_(
        'notifications@vercel.com',
        'Deployment ready for google-app-scripts',
        'Production deployment completed in 42s.',
        null,
        { canonicalDomains: DOMAINS }
      )
      expect(routineDeploy).toMatchObject({
        canonicalDomain: '05_Tech_Infrastructure',
        subLabel: 'Tech/Alerts',
        category: 'Updates',
        action: 'archive',
      })
    })
  })

  describe('PR #710 Drive v2 review fixes', () => {
    const mkIter = (list) => {
      let i = 0
      return { hasNext: () => i < list.length, next: () => list[i++] }
    }

    test('resolveScriptTimeZone_ unifies formatCanonicalAttachmentName and formatMessageDocDate_', () => {
      const msgDate = new Date('2026-01-02T02:00:00Z')
      const prevSession = global.Session
      const prevUtils = global.Utilities
      try {
        global.Session = { getScriptTimeZone: () => 'America/Chicago' }
        const fakeUtils = {
          formatDate: (d, tz) =>
            tz === 'America/Chicago'
              ? '2026-01-01'
              : d.toISOString().slice(0, 10),
        }
        // Realignment calls passing Utilities without Session still resolve global Session
        const name = mod.formatCanonicalAttachmentName(
          'statement.pdf',
          msgDate,
          'Bank <noreply@bank.example>',
          'Statement',
          { Utilities: fakeUtils }
        )
        const docDate = mod.formatMessageDocDate_(msgDate, {
          Utilities: fakeUtils,
        })
        expect(name).toBe('2026-01-01 - Bank - Statement.pdf')
        expect(docDate).toBe('2026-01-01')

        // Fallback when global Session & Utilities are unavailable
        global.Session = { getScriptTimeZone: () => '' }
        expect(
          mod.formatMessageDocDate_(msgDate, { Utilities: fakeUtils })
        ).toBe('2026-01-01')
        global.Utilities = undefined
        expect(mod.formatMessageDocDate_(msgDate, {})).toBe('2026-01-02')
        expect(
          mod.formatCanonicalAttachmentName(
            'statement.pdf',
            msgDate,
            'Bank <noreply@bank.example>',
            'Statement',
            {}
          )
        ).toBe('2026-01-02 - Bank - Statement.pdf')
      } finally {
        global.Session = prevSession
        global.Utilities = prevUtils
      }
    })

    test('collectCandidateDriveFiles_ keeps exact hits when searchFiles fails, falls back to getFiles, and matches Original-Filename across days', () => {
      const exactHit = { getName: () => '2026-12-03 - Bank - Statement.pdf' }
      const folderExactSurvivesSearchErr = {
        getFilesByName: () => mkIter([exactHit]),
        searchFiles: () => {
          throw new Error('search quota')
        },
      }
      const res1 = mod.collectCandidateDriveFiles_(
        folderExactSurvivesSearchErr,
        '2026-12-03 - Bank - Statement.pdf',
        ['statement.pdf']
      )
      expect(res1.hasNext()).toBe(true)
      expect(res1.next()).toBe(exactHit)

      // searchFiles fails -> falls back to getFiles() and finds Original-Filename match from prior day
      const priorDayFile = {
        getName: () => '2026-12-02 - Bank - Statement.pdf',
        getDescription: () =>
          '[AI_INDEXED] [AI_INDEXED:v2]\nOriginal-Filename: statement.pdf',
      }
      const unrelatedFile = {
        getName: () => 'other.pdf',
        getDescription: () => 'Original-Filename: other.pdf',
      }
      const emptyDescFile = {
        getName: () => 'empty.pdf',
        getDescription: () => '',
      }
      const folderFallbackList = {
        getFilesByName: () => mkIter([]),
        searchFiles: () => {
          throw new Error('search timeout')
        },
        getFiles: () => mkIter([priorDayFile, unrelatedFile, emptyDescFile]),
      }
      const res2 = mod.collectCandidateDriveFiles_(
        folderFallbackList,
        '2026-12-03 - Bank - Statement.pdf',
        ['statement.pdf']
      )
      const collected = []
      while (res2.hasNext()) collected.push(res2.next())
      expect(collected).toContain(priorDayFile)
      expect(collected).not.toContain(unrelatedFile)

      // Total lookup failure throws instead of reporting attachment missing
      const completelyBrokenFolder = {
        getFilesByName: () => {
          throw new Error('drive down')
        },
        searchFiles: () => {
          throw new Error('search down')
        },
        getFiles: () => {
          throw new Error('list down')
        },
      }
      expect(() =>
        mod.collectCandidateDriveFiles_(
          completelyBrokenFolder,
          '2026-12-03 - Bank - Statement.pdf',
          ['statement.pdf']
        )
      ).toThrow('list down')
    })

    test('collectCandidateDriveFiles_ propagates incomplete broader lookup failures even when getFilesByName returns empty or non-matching hits', () => {
      // Empty exact lookup + throwing searchFiles (no getFiles fallback) must throw rather than return empty
      const emptyExactSearchFail = {
        getFilesByName: () => mkIter([]),
        searchFiles: () => {
          throw new Error('search quota exhausted')
        },
      }
      expect(() =>
        mod.collectCandidateDriveFiles_(
          emptyExactSearchFail,
          '2026-12-03 - Bank - Statement.pdf',
          ['statement.pdf']
        )
      ).toThrow('search quota exhausted')

      // Empty exact lookup + failing searchFiles AND failing getFiles throws list error
      const emptyExactBothFail = {
        getFilesByName: () => mkIter([]),
        searchFiles: () => {
          throw new Error('search err')
        },
        getFiles: () => {
          throw new Error('list fallback err')
        },
      }
      expect(() =>
        mod.collectCandidateDriveFiles_(
          emptyExactBothFail,
          '2026-12-03 - Bank - Statement.pdf',
          ['statement.pdf']
        )
      ).toThrow('list fallback err')

      // Non-matching exact hit + failing searchFiles yields exact hit first, then throws when iterator continues
      const unrelatedExactHit = {
        getName: () => '2026-12-03 - Bank - Statement.pdf',
        getSize: () => 999,
      }
      const partialExactSearchFail = {
        getFilesByName: () => mkIter([unrelatedExactHit]),
        searchFiles: () => {
          throw new Error('incomplete candidate search')
        },
      }
      const partialIter = mod.collectCandidateDriveFiles_(
        partialExactSearchFail,
        '2026-12-03 - Bank - Statement.pdf',
        ['statement.pdf']
      )
      expect(() =>
        mod.isDuplicateAttachment(partialIter, Buffer.from('other-bytes'))
      ).toThrow('incomplete candidate search')
    })

    test('persistCanonicalAttachmentsToDrive deduplicates identical attachment across dates via Original-Filename and errors on version exhaustion', () => {
      const pdfBytes = Buffer.from('identical-statement-bytes', 'utf8')
      let priorDesc =
        '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nOriginal-Filename: statement.pdf\nThread-ID: th-day1'
      const priorFile = {
        getId: () => 'f-day1',
        getName: () => '2026-12-02 - Bank - Statement.pdf',
        getUrl: () => 'https://drive.example/f-day1',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        getBlob: () => ({ getBytes: () => pdfBytes }),
        getDescription: () => priorDesc,
        setDescription: jest.fn((d) => {
          priorDesc = d
        }),
      }
      const bankingFolder = {
        getName: () => 'Banking',
        getFilesByName: () => mkIter([]),
        searchFiles: (q) =>
          q.indexOf('Original-Filename:') !== -1
            ? mkIter([priorFile])
            : mkIter([]),
        createFile: jest.fn(),
      }
      const finDir = {
        getFoldersByName: () => mkIter([bankingFolder]),
        createFolder: () => bankingFolder,
      }
      const drive = {
        getRootFolder: () => ({
          getFoldersByName: () => mkIter([finDir]),
          createFolder: () => finDir,
        }),
      }
      const attDay2 = {
        getName: () => 'statement.pdf',
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        copyBlob: function () {
          return this
        },
      }
      const threadDay2 = {
        getId: () => 'th-day2',
        getFirstMessageSubject: () => 'Statement',
        getMessages: () => [
          {
            getDate: () => new Date('2026-12-03T12:00:00Z'),
            getFrom: () => 'Bank <noreply@bank.example>',
            getSubject: () => 'Statement',
            getAttachments: () => [attDay2],
          },
        ],
      }
      const saved = mod.persistCanonicalAttachmentsToDrive(
        threadDay2,
        {
          canonicalDomain: '02_Finance_Legal',
          subLabel: 'Finance/Banking',
          title: 'Statement',
        },
        {},
        { DriveApp: drive }
      )
      expect(bankingFolder.createFile).not.toHaveBeenCalled()
      expect(saved.existingFiles).toHaveLength(1)
      expect(priorDesc).toContain('Thread-ID: th-day2')

      // Version limit exhaustion throws instead of returning occupied filename
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const alwaysBusyFolder = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter([
              { getName: () => n || 'occupied.pdf', getSize: () => 9999 },
            ]),
          createFile: jest.fn(),
        }
        expect(() =>
          mod.resolveAttachmentName(alwaysBusyFolder, 'bill.pdf', null, {})
        ).toThrow('Attachment version limit exhausted for bill.pdf')

        const busyFinDir = {
          getFoldersByName: () => mkIter([alwaysBusyFolder]),
          createFolder: () => alwaysBusyFolder,
        }
        const busyDrive = {
          getRootFolder: () => ({
            getFoldersByName: () => mkIter([busyFinDir]),
            createFolder: () => busyFinDir,
          }),
        }
        const resExhausted = mod.persistCanonicalAttachmentsToDrive(
          threadDay2,
          { canonicalDomain: '02_Finance_Legal', subLabel: 'Finance/Banking' },
          {},
          { DriveApp: busyDrive }
        )
        expect(resExhausted.hadErrors).toBe(true)
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining('Attachment version limit exhausted')
        )
        expect(alwaysBusyFolder.createFile).not.toHaveBeenCalled()
      } finally {
        errSpy.mockRestore()
      }
    })

    test('auditAndBackfillCanonicalAttachments repairs missing Drive v3 properties on [AI_INDEXED] files without duplicating description', () => {
      const pdfBytes = Buffer.from('already-indexed-bytes', 'utf8')
      const setDescMissing = jest.fn()
      const fileMissingProps = {
        getId: () => 'f-no-props',
        getName: () => 'doc_missing_props.pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        getDescription: () => '[AI_INDEXED] 2026-01-01\nThread-ID: th-rep',
        setDescription: setDescMissing,
      }
      const fileAlreadyV2 = {
        getId: () => 'f-has-v2',
        getName: () => 'doc_has_v2.pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        getDescription: () => '[AI_INDEXED] [AI_INDEXED:v2]\nThread-ID: th-ok',
        setDescription: jest.fn(),
      }
      const folder = {
        getName: () => 'Banking',
        getFilesByName: (n) =>
          mkIter(
            n === 'doc_missing_props.pdf'
              ? [fileMissingProps]
              : n === 'doc_has_v2.pdf'
                ? [fileAlreadyV2]
                : []
          ),
      }
      const finDir = {
        getFoldersByName: () => mkIter([folder]),
        createFolder: () => folder,
      }
      const driveApp = {
        getRootFolder: () => ({
          getFoldersByName: () => mkIter([finDir]),
          createFolder: () => finDir,
        }),
      }
      let fNoPropsReads = 0
      const driveGet = jest.fn((id) => {
        if (id === 'f-no-props') {
          fNoPropsReads++
          if (fNoPropsReads === 1) {
            throw new Error('transient get err')
          }
          return { properties: {} }
        }
        return {
          properties: {
            ai_indexed: 'v2',
            ai_domain: '02_Finance_Legal',
            ai_sublabel: 'Finance/Banking',
          },
        }
      })
      const driveUpdate = jest.fn()

      const mkAtt = (name) => ({
        getName: () => name,
        getContentType: () => 'application/pdf',
        getSize: () => pdfBytes.length,
        getBytes: () => pdfBytes,
        copyBlob: function () {
          return this
        },
      })
      const threads = [
        {
          getId: () => 'th-rep',
          getFirstMessageSubject: () => 'Missing Props',
          labels: ['02_Finance_Legal', 'Finance/Banking'],
          getMessages: () => [
            { getAttachments: () => [mkAtt('doc_missing_props.pdf')] },
          ],
        },
        {
          getId: () => 'th-ok',
          getFirstMessageSubject: () => 'Has v2',
          labels: ['02_Finance_Legal', 'Finance/Banking'],
          getMessages: () => [
            { getAttachments: () => [mkAtt('doc_has_v2.pdf')] },
          ],
        },
      ]
      const report = mod.auditAndBackfillCanonicalAttachments(
        { dryRun: false, maxThreads: 10 },
        { canonicalDomains: ['02_Finance_Legal'] },
        {
          GmailApp: { search: () => threads },
          DriveApp: driveApp,
          Drive: { Files: { get: driveGet, update: driveUpdate } },
        }
      )
      expect(report.alreadyStoredAndTagged).toBe(2)
      expect(report.propertiesRepaired).toBe(1)
      expect(setDescMissing).not.toHaveBeenCalled()
      expect(driveUpdate).toHaveBeenCalledTimes(1)
      expect(driveUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({ ai_indexed: 'v2' }),
        }),
        'f-no-props',
        null,
        { supportsAllDrives: true }
      )
    })

    test('reclassifyThreadsByQuery relocates legacy dynamic Mortgage folder to Banking, refreshes destination metadata, and leaves shared source untouched', () => {
      const mkDesc = (d, s, extra) =>
        '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: ' +
        d +
        '\nSub-label: ' +
        s +
        '\n' +
        extra

      const mortBytes = Buffer.from('mortgage.pdf', 'utf8')
      const sharedBytes = Buffer.from('shared.pdf', 'utf8')
      const bankingFiles = []
      const taxesFiles = []
      const bankingDir = {
        getName: () => 'Banking',
        getFilesByName: (n) =>
          mkIter(bankingFiles.filter((f) => f.getName() === n)),
        createFile: jest.fn(),
      }
      const taxesDir = {
        getName: () => 'Taxes',
        getFilesByName: (n) =>
          mkIter(taxesFiles.filter((f) => f.getName() === n)),
        createFile: jest.fn(),
      }

      let movedDesc = mkDesc(
        '02_Finance_Legal',
        'Finance/Mortgage',
        'Thread-ID: th-mort'
      )
      const movedFile = {
        getId: () => 'f-mort',
        getName: () => 'mortgage.pdf',
        getSize: () => mortBytes.length,
        getBytes: () => mortBytes,
        getBlob: () => ({ getBytes: () => mortBytes }),
        getDescription: () => movedDesc,
        setDescription: jest.fn((d) => {
          movedDesc = d
        }),
        moveTo: jest.fn((dest) => {
          if (dest === bankingDir && bankingFiles.indexOf(movedFile) === -1) {
            bankingFiles.push(movedFile)
          }
        }),
      }
      let sharedSrcDesc = mkDesc(
        '02_Finance_Legal',
        'Finance/Bills',
        'Thread-ID: th-shared\nThread-ID: th-other'
      )
      let copyDesc = sharedSrcDesc
      const copyFile = {
        getId: () => 'f-shared-copy',
        getName: () => 'shared.pdf',
        getSize: () => sharedBytes.length,
        getBytes: () => sharedBytes,
        getBlob: () => ({ getBytes: () => sharedBytes }),
        getDescription: () => copyDesc,
        setDescription: jest.fn((d) => {
          copyDesc = d
        }),
      }
      const sharedFile = {
        getId: () => 'f-shared-src',
        getName: () => 'shared.pdf',
        getSize: () => sharedBytes.length,
        getBytes: () => sharedBytes,
        getBlob: () => ({ getBytes: () => sharedBytes }),
        getDescription: () => sharedSrcDesc,
        setDescription: jest.fn((d) => {
          sharedSrcDesc = d
        }),
        moveTo: jest.fn(),
        makeCopy: jest.fn((_name, dest) => {
          if (dest === taxesDir && taxesFiles.indexOf(copyFile) === -1) {
            taxesFiles.push(copyFile)
          }
          return copyFile
        }),
      }

      const mortgageDir = {
        getName: () => 'Mortgage',
        getFilesByName: (n) => mkIter(n === 'mortgage.pdf' ? [movedFile] : []),
      }
      const billsDir = {
        getName: () => 'Bills',
        getFilesByName: (n) => mkIter(n === 'shared.pdf' ? [sharedFile] : []),
      }
      const finDir = {
        getName: () => '02_Finance_Legal',
        getFoldersByName: (n) => {
          if (n === 'Mortgage') return mkIter([mortgageDir])
          if (n === 'Bills') return mkIter([billsDir])
          if (n === 'Banking') return mkIter([bankingDir])
          if (n === 'Taxes') return mkIter([taxesDir])
          return mkIter([])
        },
        createFolder: jest.fn(),
      }
      const driveApp = {
        getRootFolder: () => ({
          getFoldersByName: () => mkIter([finDir]),
          createFolder: () => finDir,
        }),
      }

      const mkAtt = (name) => ({
        getName: () => name,
        getContentType: () => 'application/pdf',
        getSize: () => Buffer.byteLength(name, 'utf8'),
        getBytes: () => Buffer.from(name, 'utf8'),
      })
      const threadMort = {
        getId: () => 'th-mort',
        getMessages: () => [
          {
            getFrom: () => 'lender@bank.example',
            getSubject: () => 'Mortgage',
            getPlainBody: () => 'x',
            getAttachments: () => [mkAtt('mortgage.pdf')],
          },
        ],
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Mortgage')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      }
      const threadShared = {
        getId: () => 'th-shared',
        getMessages: () => [
          {
            getFrom: () => 'acct@bank.example',
            getSubject: () => 'Shared',
            getPlainBody: () => 'x',
            getAttachments: () => [mkAtt('shared.pdf')],
          },
        ],
        getLabels: () => [label('02_Finance_Legal'), label('Finance/Bills')],
        addLabel: jest.fn(),
        removeLabel: jest.fn(),
      }
      const driveUpdates = []
      const gmail = {
        search: jest.fn(() => [threadMort, threadShared]),
        getUserLabelByName: jest.fn((n) => label(n)),
        createLabel: jest.fn((n) => label(n)),
      }
      mod.reclassifyThreadsByQuery(
        'q',
        { maxThreads: 5, dryRun: false },
        {
          canonicalDomains: ['02_Finance_Legal'],
          processedLabel: 'Processed',
          allowDynamicSubfolders: false,
        },
        {
          GmailApp: gmail,
          DriveApp: driveApp,
          Drive: {
            Files: {
              update: (body, id) => driveUpdates.push({ id, body }),
            },
          },
          classifyFn: (_s, subj) =>
            subj === 'Mortgage'
              ? {
                  canonicalDomain: '02_Finance_Legal',
                  subLabel: 'Finance/Banking',
                  action: 'keep',
                  category: 'Primary',
                }
              : {
                  canonicalDomain: '02_Finance_Legal',
                  subLabel: 'Finance/Taxes',
                  action: 'keep',
                  category: 'Primary',
                },
          getFileHash: () => 'h-reloc',
        }
      )

      // Legacy dynamic Mortgage folder was found and moved to Banking without creating Mortgage
      expect(finDir.createFolder).not.toHaveBeenCalled()
      expect(movedFile.moveTo).toHaveBeenCalledWith(bankingDir)
      expect(bankingDir.createFile).not.toHaveBeenCalled()
      expect(movedDesc).toContain('Sub-label: Finance/Banking')
      expect(driveUpdates).toContainEqual({
        id: 'f-mort',
        body: {
          properties: {
            ai_domain: '02_Finance_Legal',
            ai_sublabel: 'Finance/Banking',
          },
        },
      })

      // Shared file copied to Taxes: copy metadata updated, source metadata untouched, no re-upload
      expect(sharedFile.makeCopy).toHaveBeenCalledWith('shared.pdf', taxesDir)
      expect(taxesDir.createFile).not.toHaveBeenCalled()
      expect(copyDesc).toContain('Sub-label: Finance/Taxes')
      expect(sharedSrcDesc).toContain('Sub-label: Finance/Bills')
      expect(driveUpdates).toContainEqual({
        id: 'f-shared-copy',
        body: {
          properties: {
            ai_domain: '02_Finance_Legal',
            ai_sublabel: 'Finance/Taxes',
          },
        },
      })

      // Direct helper safety checks
      mod.refreshRelocatedFileClassification_(null, 'd', 's', {})
      mod.refreshRelocatedFileClassification_(
        {
          getDescription: () => {
            throw new Error('ro')
          },
          setDescription: () => {},
        },
        'd',
        's',
        {}
      )
    })

    test('preserves co-owner attribution, repairs stale v2 sublabels, fails closed on persistent Files.get error, checks pre-override source, and refreshes same-folder sublabels', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const bytes = Buffer.from('same-bytes', 'utf8')
        // 1. Co-owner property repair preserves original uploader th-A and repairs stale v2 sublabel on non-shared file
        let coOwnedDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Banking\nOrg: OrigBank\nDoc-Date: 2026-11-01\nThread-ID: th-A\nOriginal-Filename: raw.pdf'
        const coOwnedFile = {
          getId: () => 'f-co',
          getName: () => '2026-11-01 - OrigBank - Statement.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => coOwnedDesc,
          setDescription: jest.fn((d) => {
            coOwnedDesc = d
          }),
        }
        let staleV2Desc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Taxes\nOrg: IRS\nDoc-Date: 2026-11-05\nThread-ID: th-solo'
        const staleV2File = {
          getId: () => 'f-stale-v2',
          getName: () => '2026-11-05 - IRS - Return.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => staleV2Desc,
          setDescription: jest.fn((d) => {
            staleV2Desc = d
          }),
        }
        const failingReadFile = {
          getId: () => 'f-err',
          getName: () => 'err.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => '[AI_INDEXED] 2026-11-01\nThread-ID: th-err',
          setDescription: jest.fn(),
        }
        const bankingDir = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(n === coOwnedFile.getName() ? [coOwnedFile] : []),
          searchFiles: (q) =>
            mkIter(
              q && q.indexOf('Original-Filename:') !== -1 ? [coOwnedFile] : []
            ),
        }
        const taxesDir = {
          getName: () => 'Taxes',
          getFilesByName: (n) =>
            mkIter(n === 'err.pdf' ? [failingReadFile] : []),
        }
        const finRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Banking' ? [bankingDir] : n === 'Taxes' ? [taxesDir] : []
            ),
          createFolder: () => bankingDir,
        }
        const updates = []
        const driveGetMock = jest.fn((id) => {
          if (id === 'f-err') throw new Error('persistent read err')
          if (id === 'f-co') return { properties: { ai_indexed: 'v1' } }
          return {
            properties: {
              ai_indexed: 'v2',
              ai_domain: '02_Finance_Legal',
              ai_sublabel: 'Finance/Banking',
            },
          }
        })
        const driveApi = {
          Files: {
            get: driveGetMock,
            update: jest.fn((body, id) => updates.push({ id, body })),
          },
        }
        // Co-owner thread B matching file uploaded by th-A: th-A / OrigBank / 2026-11-01 preserved
        mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 10 },
          { canonicalDomains: ['02_Finance_Legal'] },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-B',
                  getFirstMessageSubject: () => 'Copy',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getFrom: () => 'ThreadB <b@other.example>',
                      getDate: () => new Date('2026-12-03T12:00:00Z'),
                      getAttachments: () => [
                        {
                          getName: () => 'raw.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-err',
                  getFirstMessageSubject: () => 'Err',
                  labels: ['02_Finance_Legal', 'Finance/Taxes'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'err.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([finRoot]),
                createFolder: () => finRoot,
              }),
            },
            Drive: driveApi,
          }
        )
        expect(updates).toHaveLength(1)
        expect(updates[0]).toEqual({
          id: 'f-co',
          body: {
            properties: {
              ai_indexed: 'v2',
              ai_domain: '02_Finance_Legal',
              ai_sublabel: 'Finance/Banking',
              ai_org: 'OrigBank',
              ai_doc_date: '2026-11-01',
              ai_thread_id: 'th-A',
              ai_orig_name: 'raw.pdf',
            },
          },
        })

        // Persistent follow-up save repairs stale v2 ai_sublabel on non-shared moved file
        const taxesV2Dir = {
          getName: () => 'Taxes',
          getFilesByName: () => mkIter([staleV2File]),
          createFile: jest.fn(),
        }
        mod.persistCanonicalAttachmentsToDrive(
          {
            getId: () => 'th-solo',
            getFirstMessageSubject: () => 'Return',
            getMessages: () => [
              {
                getFrom: () => 'IRS <irs@irs.gov>',
                getDate: () => new Date('2026-11-05T12:00:00Z'),
                getAttachments: () => [
                  {
                    getName: () => 'Return.pdf',
                    getContentType: () => 'application/pdf',
                    getSize: () => bytes.length,
                    getBytes: () => bytes,
                  },
                ],
              },
            ],
          },
          { canonicalDomain: '02_Finance_Legal', subLabel: 'Finance/Taxes' },
          {},
          {
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () =>
                  mkIter([
                    {
                      getFoldersByName: () => mkIter([taxesV2Dir]),
                      createFolder: () => taxesV2Dir,
                    },
                  ]),
                createFolder: () => ({
                  getFoldersByName: () => mkIter([taxesV2Dir]),
                  createFolder: () => taxesV2Dir,
                }),
              }),
            },
            Drive: driveApi,
          }
        )
        expect(updates).toContainEqual({
          id: 'f-stale-v2',
          body: {
            properties: expect.objectContaining({
              ai_indexed: 'v2',
              ai_sublabel: 'Finance/Taxes',
            }),
          },
        })

        // 2. Pre-override folder lookup + same-folder sublabel refresh (non-shared refreshed, shared preserved)
        const preOverrideSrc = []
        const customDst = []
        const primaryFiles = []
        let preFileDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Banking\nThread-ID: th-pre'
        const preFile = {
          getId: () => 'f-pre',
          getName: () => 'pre.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => preFileDesc,
          setDescription: jest.fn((d) => {
            preFileDesc = d
          }),
          moveTo: jest.fn((dest) => {
            if (dest === taxesRelocDir) taxesRelocFiles.push(preFile)
          }),
        }
        preOverrideSrc.push(preFile)

        let sameSoloDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 01_Household\nSub-label: Household/Property\nThread-ID: th-same-solo'
        const sameSoloFile = {
          getId: () => 'f-same-solo',
          getName: () => 'same-solo.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => sameSoloDesc,
          setDescription: jest.fn((d) => {
            sameSoloDesc = d
          }),
        }
        let sameSharedDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 01_Household\nSub-label: Household/Property\nThread-ID: th-same-shared\nThread-ID: th-coowner'
        const sameSharedFile = {
          getId: () => 'f-same-shared',
          getName: () => 'same-shared.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => sameSharedDesc,
          setDescription: jest.fn((d) => {
            sameSharedDesc = d
          }),
        }
        primaryFiles.push(sameSoloFile, sameSharedFile)

        const taxesRelocFiles = []
        const bankingPreDir = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(preOverrideSrc.filter((f) => f.getName() === n)),
        }
        const customBankDir = {
          getName: () => 'Custom_Bank',
          getFilesByName: () => mkIter(customDst),
        }
        const taxesRelocDir = {
          getName: () => 'Taxes',
          getFilesByName: (n) =>
            mkIter(taxesRelocFiles.filter((f) => f.getName() === n)),
          createFile: jest.fn(),
        }
        const primaryHouseDir = {
          getName: () => 'Primary_House',
          getFilesByName: (n) =>
            mkIter(primaryFiles.filter((f) => f.getName() === n)),
          createFile: jest.fn(),
        }
        const domFin = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Banking'
                ? [bankingPreDir]
                : n === 'Custom_Bank'
                  ? [customBankDir]
                  : n === 'Taxes'
                    ? [taxesRelocDir]
                    : []
            ),
          createFolder: () => taxesRelocDir,
        }
        const domHouse = {
          getFoldersByName: (n) =>
            mkIter(n === 'Primary_House' ? [primaryHouseDir] : []),
          createFolder: () => primaryHouseDir,
        }
        const mkRelocThread = (id, subj, attName, d, s) => ({
          getId: () => id,
          getMessages: () => [
            {
              getFrom: () => 'a@example.com',
              getSubject: () => subj,
              getPlainBody: () => 'x',
              getAttachments: () => [
                {
                  getName: () => attName,
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
          getLabels: () => [label(d), label(s)],
          addLabel: jest.fn(),
          removeLabel: jest.fn(),
        })
        const sameUpdates = []
        mod.reclassifyThreadsByQuery(
          'q',
          { maxThreads: 5, dryRun: false },
          {
            canonicalDomains: ['01_Household', '02_Finance_Legal'],
            customSublabelFolderMap: { 'finance/banking': 'Custom_Bank' },
            processedLabel: 'Processed',
          },
          {
            GmailApp: {
              search: () => [
                mkRelocThread(
                  'th-pre',
                  'Pre',
                  'pre.pdf',
                  '02_Finance_Legal',
                  'Finance/Banking'
                ),
                mkRelocThread(
                  'th-same-solo',
                  'SameSolo',
                  'same-solo.pdf',
                  '01_Household',
                  'Household/Property'
                ),
                mkRelocThread(
                  'th-same-shared',
                  'SameShared',
                  'same-shared.pdf',
                  '01_Household',
                  'Household/Property'
                ),
              ],
              getUserLabelByName: (n) => label(n),
              createLabel: (n) => label(n),
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: (n) =>
                  mkIter(
                    n === '02_Finance_Legal'
                      ? [domFin]
                      : n === '01_Household'
                        ? [domHouse]
                        : []
                  ),
                createFolder: (n) =>
                  n === '02_Finance_Legal' ? domFin : domHouse,
              }),
            },
            Drive: {
              Files: {
                update: (body, id) => sameUpdates.push({ id, body }),
              },
            },
            classifyFn: (_s, subj) =>
              subj === 'Pre'
                ? {
                    canonicalDomain: '02_Finance_Legal',
                    subLabel: 'Finance/Taxes',
                    action: 'keep',
                    category: 'Primary',
                  }
                : {
                    canonicalDomain: '01_Household',
                    subLabel: 'Household/Travel',
                    action: 'keep',
                    category: 'Primary',
                  },
            getFileHash: () => 'h-same',
          }
        )
        expect(preFile.moveTo).toHaveBeenCalledWith(taxesRelocDir)
        expect(taxesRelocDir.createFile).not.toHaveBeenCalled()
        expect(sameSoloDesc).toContain('Sub-label: Household/Travel')
        expect(sameSharedDesc).toContain('Sub-label: Household/Property')
        expect(sameUpdates).toContainEqual({
          id: 'f-same-solo',
          body: {
            properties: {
              ai_domain: '01_Household',
              ai_sublabel: 'Household/Travel',
            },
          },
        })
        expect(
          sameUpdates.find((u) => u.id === 'f-same-shared')
        ).toBeUndefined()
      } finally {
        warnSpy.mockRestore()
      }
    })

    test('hardens duplicate repair lock/errors, historical dynamic folder lookup, UTF-8 sublabel comparison, and per-attachment backfill lookup failures', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const bytes = Buffer.from('content-123', 'utf8')
        const mkIter = (arr) => {
          let i = 0
          return { hasNext: () => i < arr.length, next: () => arr[i++] }
        }

        // 1. withDriveAttachmentLock_ acquire/release, re-entrancy via hasLock & error tolerance, and tryLock contention/throw
        const mockLock = {
          tryLock: jest.fn(() => true),
          releaseLock: jest.fn(() => {
            throw new Error('release error ignored')
          }),
        }
        expect(
          mod.withDriveAttachmentLock_(
            { lockService: { getScriptLock: () => mockLock } },
            () =>
              mod.withDriveAttachmentLock_(
                { lockService: { getScriptLock: () => mockLock } },
                () => 'ok'
              )
          )
        ).toBe('ok')
        expect(mockLock.tryLock).toHaveBeenCalledTimes(1)
        expect(mockLock.releaseLock).toHaveBeenCalledTimes(1)

        const reentrantLock = {
          hasLock: () => true,
          tryLock: jest.fn(),
          releaseLock: jest.fn(),
        }
        expect(
          mod.withDriveAttachmentLock_(
            { LockService: { getScriptLock: () => reentrantLock } },
            () => 'reentrant'
          )
        ).toBe('reentrant')
        expect(reentrantLock.tryLock).not.toHaveBeenCalled()

        const failingLock = {
          hasLock: () => {
            throw new Error('hasLock fail')
          },
          tryLock: () => {
            throw new Error('lock timeout')
          },
        }
        expect(() =>
          mod.withDriveAttachmentLock_(
            { LockService: { getScriptLock: () => failingLock } },
            () => 'never'
          )
        ).toThrow('Unable to acquire script lock')

        // 2. persistCanonicalAttachmentsToDrive keeps verified duplicate if duplicateFile.getDescription() throws
        const throwDescDup = {
          getId: () => 'dup-throw-desc',
          getName: () => 'dup.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getUrl: () => 'https://drive.google.com/file/d/dup-throw-desc',
          getDescription: () => {
            throw new Error('transient description read failure')
          },
          setDescription: jest.fn(),
        }
        const bankingDupDir = {
          getName: () => 'Banking',
          getFilesByName: (n) => mkIter(n === 'dup.pdf' ? [throwDescDup] : []),
        }
        const finDupRoot = {
          getFoldersByName: () => mkIter([bankingDupDir]),
          createFolder: () => bankingDupDir,
        }
        const dupSaved = mod.persistCanonicalAttachmentsToDrive(
          {
            getId: () => 'th-dup-desc-err',
            getFirstMessageSubject: () => 'Statement',
            getMessages: () => [
              {
                getAttachments: () => [
                  {
                    getName: () => 'dup.pdf',
                    getContentType: () => 'application/pdf',
                    getSize: () => bytes.length,
                    getBytes: () => bytes,
                  },
                ],
              },
            ],
          },
          { canonicalDomain: '02_Finance_Legal', subLabel: 'Finance/Banking' },
          {},
          {
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([finDupRoot]),
                createFolder: () => finDupRoot,
              }),
            },
            getFileHash: () => 'same-hash',
          }
        )
        expect(dupSaved.hadErrors).toBeFalsy()
        expect(dupSaved).toHaveLength(0)
        expect(dupSaved.existingFiles).toHaveLength(1)
        expect(dupSaved.existingFiles[0]).toEqual(
          expect.objectContaining({ id: 'dup-throw-desc', name: 'dup.pdf' })
        )

        // 3. repairIndexedFileProperties_ compares UTF-8 byte-truncated ai_sublabel & uses live description
        const longSublabel = 'Finance/' + 'VeryLongSublabelSegment-'.repeat(6)
        const truncatedExpected = mod.truncateUtf8ByBytes
          ? mod.truncateUtf8ByBytes(longSublabel, 109)
          : Buffer.from(longSublabel, 'utf8').subarray(0, 109).toString('utf8')
        const longFileUpdates = []
        let liveFileDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: ' +
          longSublabel +
          '\nThread-ID: th-1'
        const longSubFile = {
          getId: () => 'f-long-sub',
          getDescription: () => liveFileDesc,
        }
        const resUnchanged = mod.repairIndexedFileProperties_(
          longSubFile,
          'stale desc',
          { ai_domain: '02_Finance_Legal', ai_sublabel: longSublabel },
          'th-1',
          {
            Drive: {
              Files: {
                get: () => ({
                  properties: {
                    ai_indexed: 'v2',
                    ai_domain: '02_Finance_Legal',
                    ai_sublabel: truncatedExpected,
                  },
                }),
                update: (body, id) => longFileUpdates.push({ id, body }),
              },
            },
          }
        )
        expect(resUnchanged).toBe('unchanged')
        expect(longFileUpdates).toHaveLength(0)

        // Live description-read failure aborts repair without overwriting current Drive classification
        const failDescUpdateSpy = jest.fn()
        const resThrowDesc = mod.repairIndexedFileProperties_(
          {
            getId: () => 'f-throw-desc-repair',
            getDescription: jest
              .fn()
              .mockImplementationOnce(() => {
                throw new Error('desc read err')
              })
              .mockReturnValue(
                '[AI_INDEXED]\nDomain: 01_Household\nSub-label: Household/Travel\nThread-ID: th-orig'
              ),
          },
          '[AI_INDEXED]\nDomain: 01_Household\nSub-label: Household/Property\nThread-ID: th-orig\nThread-ID: th-two',
          {
            ai_domain: '01_Household',
            ai_sublabel: 'Household/Property',
          },
          'th-orig',
          {
            Drive: {
              Files: {
                get: () => ({
                  properties: {
                    ai_indexed: 'v2',
                    ai_domain: '01_Household',
                    ai_sublabel: 'Household/Travel',
                  },
                }),
                update: failDescUpdateSpy,
              },
            },
          }
        )
        expect(resThrowDesc).toBe('error')
        expect(failDescUpdateSpy).not.toHaveBeenCalled()

        // Plain file.description fallback when getDescription is absent
        const plainDescUpdateSpy = jest.fn()
        expect(
          mod.repairIndexedFileProperties_(
            {
              getId: () => 'f-plain-desc',
              description:
                '[AI_INDEXED]\nDomain: 01_Household\nSub-label: Household/Property\nThread-ID: th-orig',
            },
            '',
            { ai_domain: '01_Household', ai_sublabel: 'Household/Property' },
            'th-orig',
            {
              Drive: {
                Files: {
                  get: () => ({ properties: { ai_indexed: 'v1' } }),
                  update: plainDescUpdateSpy,
                },
              },
            }
          )
        ).toBe('repaired')
        expect(plainDescUpdateSpy).toHaveBeenCalled()

        // 4. reclassifyThreadsByQuery searches historical dynamic folder ('Mortgage') ignoring current map override
        const mortgageFiles = []
        const movedTaxesFiles = []
        let mortgageFileDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-mort'
        const mortgageDoc = {
          getId: () => 'f-mort',
          getName: () => 'mortgage.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => mortgageFileDesc,
          setDescription: jest.fn((d) => {
            mortgageFileDesc = d
          }),
          moveTo: jest.fn((dest) => {
            if (dest === taxesDestDir) movedTaxesFiles.push(mortgageDoc)
          }),
        }
        mortgageFiles.push(mortgageDoc)
        const mortDir = {
          getName: () => 'Mortgage',
          getFilesByName: (n) =>
            mkIter(mortgageFiles.filter((f) => f.getName() === n)),
        }
        const taxesDestDir = {
          getName: () => 'Taxes',
          getFilesByName: (n) =>
            mkIter(movedTaxesFiles.filter((f) => f.getName() === n)),
          createFile: jest.fn(),
        }
        const finDomainDir = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Mortgage' ? [mortDir] : n === 'Taxes' ? [taxesDestDir] : []
            ),
          createFolder: () => taxesDestDir,
        }
        mod.reclassifyThreadsByQuery(
          'q',
          { maxThreads: 2, dryRun: false },
          {
            canonicalDomains: ['02_Finance_Legal'],
            customSublabelFolderMap: { 'finance/mortgage': 'Home_Loans' },
            allowDynamicSubfolders: false,
            processedLabel: 'Processed',
          },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-mort',
                  getMessages: () => [
                    {
                      getFrom: () => 'lender@example.com',
                      getSubject: () => 'Escrow',
                      getPlainBody: () => 'x',
                      getAttachments: () => [
                        {
                          getName: () => 'mortgage.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                  getLabels: () => [
                    { getName: () => '02_Finance_Legal' },
                    { getName: () => 'Finance/Mortgage' },
                  ],
                  addLabel: jest.fn(),
                  removeLabel: jest.fn(),
                },
              ],
              getUserLabelByName: (n) => ({ getName: () => n }),
              createLabel: (n) => ({ getName: () => n }),
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([finDomainDir]),
                createFolder: () => finDomainDir,
              }),
            },
            Drive: { Files: { update: jest.fn() } },
            classifyFn: () => ({
              canonicalDomain: '02_Finance_Legal',
              subLabel: 'Finance/Taxes',
              action: 'keep',
              category: 'Primary',
            }),
            getFileHash: () => 'h-mort',
          }
        )
        expect(mortgageDoc.moveTo).toHaveBeenCalledWith(taxesDestDir)
        expect(taxesDestDir.createFile).not.toHaveBeenCalled()

        // 5. auditAndBackfillCanonicalAttachments reports LOOKUP_ERROR per failing attachment and continues batch
        const backfillErrFolder = {
          getName: () => 'Taxes',
          getFilesByName: () => mkIter([]),
          searchFiles: () => {
            throw new Error('search timeout')
          },
          getFiles: () => {
            throw new Error('listing timeout')
          },
          createFile: jest.fn(),
        }
        const okStoredFile = {
          getId: () => 'ok-stored-1',
          getName: () => 'ok.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Banking\nThread-ID: th-ok',
          setDescription: jest.fn(),
        }
        const okBankingDir = {
          getName: () => 'Banking',
          getFilesByName: (n) => mkIter(n === 'ok.pdf' ? [okStoredFile] : []),
          createFile: jest.fn(),
        }
        const finAuditRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Taxes'
                ? [backfillErrFolder]
                : n === 'Banking'
                  ? [okBankingDir]
                  : []
            ),
          createFolder: () => okBankingDir,
        }
        const auditReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 10 },
          { canonicalDomains: ['02_Finance_Legal'] },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-lookup-err',
                  getFirstMessageSubject: () => 'BrokenLookup',
                  labels: ['02_Finance_Legal', 'Finance/Taxes'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'err.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-ok',
                  getFirstMessageSubject: () => 'Works',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'ok.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([finAuditRoot]),
                createFolder: () => finAuditRoot,
              }),
            },
            // Contention during repair on ok-stored-1 is logged non-fatally
            LockService: {
              getScriptLock: () => ({
                tryLock: () => false,
                releaseLock: jest.fn(),
              }),
            },
          }
        )
        expect(backfillErrFolder.createFile).not.toHaveBeenCalled()
        expect(
          auditReport.items.find((i) => i.status === 'LOOKUP_ERROR')
        ).toEqual(
          expect.objectContaining({
            fileName: 'err.pdf',
            error: 'listing timeout',
          })
        )
        expect(
          auditReport.items.find(
            (i) => i.status === 'ALREADY_STORED_AND_TAGGED'
          )
        ).toBeDefined()

        // 6. Codex P2: Drive API requests pass supportsAllDrives=true & audit/backfill checks legacy folders before uploading
        const filesGetCalls = []
        const filesUpdateCalls = []
        const legacyMortgageFiles = []
        const bankingBackfillFiles = []
        const mkMortFile = (id, name, desc, withMakeCopy) => {
          let curName = name
          const f = {
            getId: () => id,
            getName: () => curName,
            setName: jest.fn((n) => {
              curName = n
            }),
            getSize: () => bytes.length,
            getBytes: () => bytes,
            getBlob: () => ({ getBytes: () => bytes }),
            getDescription: () => desc,
            setDescription: jest.fn(),
            moveTo: jest.fn((dest) => {
              const idx = legacyMortgageFiles.indexOf(f)
              if (idx !== -1) legacyMortgageFiles.splice(idx, 1)
              if (dest === bankingTargetDir) bankingBackfillFiles.push(f)
            }),
          }
          if (withMakeCopy) {
            f.makeCopy = jest.fn()
          }
          return f
        }
        const ownedMortFile = mkMortFile(
          'f-mort-owned',
          'mort-owned.pdf',
          '[AI_INDEXED] 2026-10-01\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-mort-owned',
          false
        )
        const collidingBankFile = {
          getId: () => 'f-bank-clash',
          getName: () => 'mort-owned.pdf',
          getSize: () => bytes.length + 5,
          getBytes: () => Buffer.from('different-content-bytes', 'utf8'),
          getBlob: () => ({
            getBytes: () => Buffer.from('different-content-bytes', 'utf8'),
          }),
          getDescription: () => '',
        }
        const sharedMortFile = mkMortFile(
          'f-mort-shared',
          'mort-shared.pdf',
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-mort-shared\nThread-ID: th-co',
          true
        )
        legacyMortgageFiles.push(ownedMortFile, sharedMortFile)
        bankingBackfillFiles.push(collidingBankFile)

        const mortLegacyDir = {
          getName: () => 'Mortgage',
          getFilesByName: (n) =>
            mkIter(legacyMortgageFiles.filter((f) => f.getName() === n)),
        }
        const bankingTargetDir = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(bankingBackfillFiles.filter((f) => f.getName() === n)),
          createFile: jest.fn(),
        }
        const finLegacyRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Mortgage'
                ? [mortLegacyDir]
                : n === 'Banking'
                  ? [bankingTargetDir]
                  : []
            ),
          createFolder: () => bankingTargetDir,
        }
        const mortThreadOwned = {
          getId: () => 'th-mort-owned',
          getFirstMessageSubject: () => 'Mortgage',
          labels: ['02_Finance_Legal', 'Finance/Mortgage'],
          getMessages: () => [
            {
              getAttachments: () => [
                {
                  getName: () => 'mort-owned.pdf',
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
        }
        const mortThreadShared = {
          getId: () => 'th-mort-shared',
          getFirstMessageSubject: () => 'Shared Mortgage',
          labels: ['02_Finance_Legal', 'Finance/Mortgage'],
          getMessages: () => [
            {
              getAttachments: () => [
                {
                  getName: () => 'mort-shared.pdf',
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
        }
        const legacyServices = {
          GmailApp: {
            search: () => [mortThreadOwned, mortThreadShared],
          },
          DriveApp: {
            getRootFolder: () => ({
              getFoldersByName: () => mkIter([finLegacyRoot]),
              createFolder: () => finLegacyRoot,
            }),
          },
          Drive: {
            Files: {
              get: (id, opts) => {
                filesGetCalls.push({ id, opts })
                return { properties: { ai_indexed: 'v1' } }
              },
              update: (body, id, media, opts) => {
                filesUpdateCalls.push({ id, body, media, opts })
              },
            },
          },
        }
        const dryLegacyReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: true, maxThreads: 5 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          legacyServices
        )
        expect(dryLegacyReport.missingFromDrive).toBe(0)
        expect(dryLegacyReport.alreadyStoredAndTagged).toBe(2)
        expect(dryLegacyReport.items[0].subfolder).toBe('Mortgage')
        expect(bankingTargetDir.createFile).not.toHaveBeenCalled()

        const liveLegacyReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          legacyServices
        )
        expect(liveLegacyReport.missingFromDrive).toBe(0)
        expect(liveLegacyReport.alreadyStoredAndTagged).toBe(2)
        expect(bankingTargetDir.createFile).not.toHaveBeenCalled()
        expect(ownedMortFile.setName).toHaveBeenCalledWith(
          'mort-owned (v2).pdf'
        )
        expect(ownedMortFile.moveTo).toHaveBeenCalledWith(bankingTargetDir)
        expect(liveLegacyReport.items[0].subfolder).toBe('Banking')
        expect(sharedMortFile.moveTo).not.toHaveBeenCalled()
        expect(liveLegacyReport.items[1].subfolder).toBe('Mortgage')
        expect(filesGetCalls[0].opts).toEqual({
          fields: 'properties',
          supportsAllDrives: true,
        })
        expect(filesUpdateCalls[0].media).toBeNull()
        expect(filesUpdateCalls[0].opts).toEqual({ supportsAllDrives: true })

        // 7. Codex P2 (PRRT_kwDORFz9wc6_29vQ): auditClassifications checks legacy folders before flagging MISSING_DRIVE_ATTACHMENT
        const legacyAuditIndexedFile = {
          getId: () => 'audit-mort-1',
          getName: () => 'audit-mort.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-audit-indexed',
        }
        const legacyAuditUntaggedFile = {
          getId: () => 'audit-mort-2',
          getName: () => 'audit-untagged.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => 'Thread-ID: th-audit-untagged',
        }
        const auditMortDir = {
          getName: () => 'Mortgage',
          getFilesByName: (n) =>
            mkIter(
              n === 'audit-mort.pdf'
                ? [legacyAuditIndexedFile]
                : n === 'audit-untagged.pdf'
                  ? [legacyAuditUntaggedFile]
                  : []
            ),
        }
        const auditBankingDir = {
          getName: () => 'Banking',
          getFilesByName: () => mkIter([]),
        }
        const auditFinRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Mortgage'
                ? [auditMortDir]
                : n === 'Banking'
                  ? [auditBankingDir]
                  : []
            ),
        }
        const auditLegacyDriveApp = {
          getRootFolder: () => ({
            getFoldersByName: (n) =>
              mkIter(n === '02_Finance_Legal' ? [auditFinRoot] : []),
          }),
        }
        const auditIndexedReport = mod.auditClassifications(
          [
            {
              getId: () => 'th-audit-indexed',
              getFirstMessageSubject: () => 'Mortgage Statement',
              getLabels: () => [
                label('02_Finance_Legal'),
                label('Finance/Mortgage'),
              ],
              getMessages: () => [
                {
                  getPlainBody: () => 'statement',
                  getAttachments: () => [
                    {
                      getName: () => 'audit-mort.pdf',
                      getContentType: () => 'application/pdf',
                      getSize: () => bytes.length,
                      getBytes: () => bytes,
                    },
                  ],
                },
              ],
            },
          ],
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
            driveApp: auditLegacyDriveApp,
          }
        )
        expect(auditIndexedReport.flaggedCount).toBe(0)

        const auditUntaggedReport = mod.auditClassifications(
          [
            {
              getId: () => 'th-audit-untagged',
              getFirstMessageSubject: () => 'Untagged Mortgage Doc',
              getLabels: () => [
                label('02_Finance_Legal'),
                label('Finance/Mortgage'),
              ],
              getMessages: () => [
                {
                  getPlainBody: () => 'statement',
                  getAttachments: () => [
                    {
                      getName: () => 'audit-untagged.pdf',
                      getContentType: () => 'application/pdf',
                      getSize: () => bytes.length,
                      getBytes: () => bytes,
                    },
                  ],
                },
              ],
            },
          ],
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
            driveApp: auditLegacyDriveApp,
          }
        )
        expect(auditUntaggedReport.flaggedCount).toBe(1)
        expect(auditUntaggedReport.findings[0].flags).toEqual([
          expect.stringContaining('UNTAGGED_DRIVE_ATTACHMENT'),
        ])

        // 8. Codex P2 (PRRT_kwDORFz9wc6_29vV): relocating legacy ZIP also relocates companion extracted folder
        const zipLegacyFiles = []
        const zipBankFiles = []
        let bundleName = 'bundle.zip'
        const legacyZipFile = {
          getId: () => 'f-zip-legacy',
          getName: () => bundleName,
          setName: jest.fn((n) => {
            bundleName = n
          }),
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-zip-mort',
          setDescription: jest.fn(),
          moveTo: jest.fn(() => {
            const idx = zipLegacyFiles.indexOf(legacyZipFile)
            if (idx !== -1) zipLegacyFiles.splice(idx, 1)
            zipBankFiles.push(legacyZipFile)
          }),
        }
        const collidingBankZip = {
          getId: () => 'f-zip-bank-clash',
          getName: () => 'bundle.zip',
          getSize: () => bytes.length + 5,
          getBytes: () => Buffer.from('different-zip-bytes', 'utf8'),
          getBlob: () => ({
            getBytes: () => Buffer.from('different-zip-bytes', 'utf8'),
          }),
          getDescription: () => '',
        }
        zipLegacyFiles.push(legacyZipFile)
        zipBankFiles.push(collidingBankZip)

        let extractedFolderName = 'bundle'
        const extractedSubfolder = {
          getName: () => extractedFolderName,
          setName: jest.fn((n) => {
            extractedFolderName = n
          }),
          moveTo: jest.fn(),
        }
        const zipMortDir = {
          getName: () => 'Mortgage',
          getFilesByName: (n) =>
            mkIter(zipLegacyFiles.filter((f) => f.getName() === n)),
          getFoldersByName: (n) =>
            mkIter(n === 'bundle' ? [extractedSubfolder] : []),
        }
        const zipBankDir = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(zipBankFiles.filter((f) => f.getName() === n)),
          createFile: jest.fn(),
        }
        const zipFinRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Mortgage'
                ? [zipMortDir]
                : n === 'Banking'
                  ? [zipBankDir]
                  : []
            ),
          createFolder: () => zipBankDir,
        }
        const zipBackfillReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-zip-mort',
                  getFirstMessageSubject: () => 'Bundle',
                  labels: ['02_Finance_Legal', 'Finance/Mortgage'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'bundle.zip',
                          getContentType: () => 'application/zip',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([zipFinRoot]),
                createFolder: () => zipFinRoot,
              }),
            },
            Drive: {
              Files: {
                get: () => ({
                  properties: {
                    ai_indexed: 'v2',
                    ai_domain: '02_Finance_Legal',
                    ai_sublabel: 'Finance/Mortgage',
                  },
                }),
                update: jest.fn(),
              },
            },
          }
        )
        expect(zipBackfillReport.missingFromDrive).toBe(0)
        expect(zipBackfillReport.alreadyStoredAndTagged).toBe(1)
        expect(legacyZipFile.setName).toHaveBeenCalledWith('bundle (v2).zip')
        expect(legacyZipFile.moveTo).toHaveBeenCalledWith(zipBankDir)
        expect(extractedSubfolder.setName).toHaveBeenCalledWith('bundle (v2)')
        expect(extractedSubfolder.moveTo).toHaveBeenCalledWith(zipBankDir)
        expect(zipBankDir.createFile).not.toHaveBeenCalled()

        // 9. Newly mapped v2 sublabels (Household/Deliveries -> Deliveries->Maintenance, Family/EOB -> EOB->Insurance_EOBs)
        //    plus preV2Routing canonical check (Vehicles/Insurance & newly added canonical folders)
        expect(
          mod.resolveTaxonomySubfolderName(
            '01_Household',
            'Household/Deliveries',
            {
              preV2Routing: true,
              allowDynamicSubfolders: true,
            }
          )
        ).toBe('Deliveries')
        expect(
          mod.resolveTaxonomySubfolderName(
            '03_Vehicles',
            'Vehicles/Insurance',
            {
              preV2Routing: true,
            }
          )
        ).toBe('Insurance')
        expect(
          mod.resolveTaxonomySubfolderName(
            '03_Vehicles',
            'Vehicles/Tractors_Trailers',
            { preV2Routing: true, allowDynamicSubfolders: true }
          )
        ).toBe('Tractors_Trailers')
        expect(
          mod.resolveTaxonomySubfolderName(
            '03_Vehicles',
            'Vehicles/UnmappedIns',
            { preV2Routing: true, allowDynamicSubfolders: false }
          )
        ).toBe('Maintenance')
        expect(
          mod.resolveTaxonomySubfolderName(
            '03_Vehicles',
            'Vehicles/Insurance',
            {
              preV2Routing: true,
              customSublabelFolderMap: null,
            }
          )
        ).toBe('Insurance')

        let deliveryMovedTo = null
        let eobMovedTo = null
        const delFile = {
          getId: () => 'f-del-legacy',
          getName: () => 'delivery.pdf',
          setName: jest.fn(),
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 01_Household\nSub-label: Household/Deliveries\nThread-ID: th-del',
          setDescription: jest.fn(),
          moveTo: (f) => {
            deliveryMovedTo = f
          },
        }
        const eobFile = {
          getId: () => 'f-eob-legacy',
          getName: () => 'eob.pdf',
          setName: jest.fn(),
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 04_Family_Health\nSub-label: Family/EOB\nThread-ID: th-eob',
          setDescription: jest.fn(),
          moveTo: (f) => {
            eobMovedTo = f
          },
        }
        const delLegacyDir = {
          getName: () => 'Deliveries',
          getFilesByName: (n) => mkIter(n === 'delivery.pdf' ? [delFile] : []),
          getFiles: () => mkIter([delFile]),
        }
        const maintDestDir = {
          getName: () => 'Maintenance',
          getFilesByName: (n) =>
            mkIter(
              deliveryMovedTo === maintDestDir && n === 'delivery.pdf'
                ? [delFile]
                : []
            ),
          getFiles: () =>
            mkIter(deliveryMovedTo === maintDestDir ? [delFile] : []),
          createFile: jest.fn(),
        }
        const eobLegacyDir = {
          getName: () => 'EOB',
          getFilesByName: (n) => mkIter(n === 'eob.pdf' ? [eobFile] : []),
          getFiles: () => mkIter([eobFile]),
        }
        const insEobDestDir = {
          getName: () => 'Insurance_EOBs',
          getFilesByName: (n) =>
            mkIter(
              eobMovedTo === insEobDestDir && n === 'eob.pdf' ? [eobFile] : []
            ),
          getFiles: () => mkIter(eobMovedTo === insEobDestDir ? [eobFile] : []),
          createFile: jest.fn(),
        }
        const housePreV2Root = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Deliveries'
                ? [delLegacyDir]
                : n === 'Maintenance'
                  ? [maintDestDir]
                  : []
            ),
          createFolder: () => maintDestDir,
        }
        const famPreV2Root = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'EOB'
                ? [eobLegacyDir]
                : n === 'Insurance_EOBs'
                  ? [insEobDestDir]
                  : []
            ),
          createFolder: () => insEobDestDir,
        }
        const preV2DriveApp = {
          getRootFolder: () => ({
            getFoldersByName: (n) =>
              mkIter(
                n === '01_Household'
                  ? [housePreV2Root]
                  : n === '04_Family_Health'
                    ? [famPreV2Root]
                    : []
              ),
            createFolder: (n) =>
              n === '01_Household' ? housePreV2Root : famPreV2Root,
          }),
        }
        const lbl = (name) => ({ getName: () => name })
        const delThread = {
          getId: () => 'th-del',
          getFirstMessageSubject: () => 'Delivery Notice',
          labels: ['01_Household', 'Household/Deliveries'],
          getLabels: () => [lbl('01_Household'), lbl('Household/Deliveries')],
          addLabel: jest.fn(),
          removeLabel: jest.fn(),
          getMessages: () => [
            {
              getFrom: () => 'Carrier <noreply@carrier.example>',
              getSubject: () => 'Delivery Notice',
              getPlainBody: () => 'delivered',
              getAttachments: () => [
                {
                  getName: () => 'delivery.pdf',
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
        }
        const eobThread = {
          getId: () => 'th-eob',
          getFirstMessageSubject: () => 'EOB Notice',
          labels: ['04_Family_Health', 'Family/EOB'],
          getLabels: () => [lbl('04_Family_Health'), lbl('Family/EOB')],
          addLabel: jest.fn(),
          removeLabel: jest.fn(),
          getMessages: () => [
            {
              getFrom: () => 'Insurer <claims@insurer.example>',
              getSubject: () => 'EOB Notice',
              getPlainBody: () => 'eob ready',
              getAttachments: () => [
                {
                  getName: () => 'eob.pdf',
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
        }
        // auditClassifications finds historical Deliveries/ & EOB/ files before relocation
        const preMoveAudit = mod.auditClassifications([delThread, eobThread], {
          driveApp: preV2DriveApp,
        })
        expect(preMoveAudit.flaggedCount).toBe(0)

        // auditAndBackfillCanonicalAttachments finds & relocates them to Maintenance & Insurance_EOBs without uploading duplicates
        const preV2Backfill = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 10 },
          {
            canonicalDomains: ['01_Household', '04_Family_Health'],
            allowDynamicSubfolders: false,
          },
          {
            GmailApp: { search: () => [delThread, eobThread] },
            DriveApp: preV2DriveApp,
            Drive: {
              Files: {
                get: () => ({ properties: { ai_indexed: 'v2' } }),
                update: jest.fn(),
              },
            },
          }
        )
        expect(preV2Backfill.alreadyStoredAndTagged).toBe(2)
        expect(maintDestDir.createFile).not.toHaveBeenCalled()
        expect(insEobDestDir.createFile).not.toHaveBeenCalled()
        expect(deliveryMovedTo).toBe(maintDestDir)
        expect(eobMovedTo).toBe(insEobDestDir)

        // reclassifyThreadsByQuery relocates fresh Deliveries/ & EOB/ legacy attachments across route changes
        deliveryMovedTo = null
        eobMovedTo = null
        mod.reclassifyThreadsByQuery(
          'q',
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['01_Household', '04_Family_Health'],
            processedLabel: 'Processed',
            retryLabel: 'AI/Needs-Retry',
          },
          {
            GmailApp: {
              search: () => [delThread, eobThread],
              getUserLabelByName: (n) => lbl(n),
            },
            DriveApp: preV2DriveApp,
            classifyFn: (_s, subj) =>
              subj.includes('Delivery')
                ? {
                    canonicalDomain: '01_Household',
                    subLabel: 'Household/Deliveries',
                    action: 'archive',
                    category: 'Updates',
                  }
                : {
                    canonicalDomain: '04_Family_Health',
                    subLabel: 'Family/EOB',
                    action: 'archive',
                    category: 'Updates',
                  },
          }
        )
        expect(deliveryMovedTo).toBe(maintDestDir)
        expect(eobMovedTo).toBe(insEobDestDir)

        // 10. Orphaned ZIP companion-folder retry when ZIP already moved in prior run + shared guard
        let orphanCompanionMovedTo = null
        const orphanCompanion = {
          getName: () => 'bundle',
          setName: jest.fn(),
          moveTo: (f) => {
            orphanCompanionMovedTo = f
          },
        }
        const sharedCompanion = {
          getName: () => 'sharedpkg',
          setName: jest.fn(),
          moveTo: jest.fn(),
        }
        const alreadyMovedZip = {
          getId: () => 'z-orphan',
          getName: () => 'bundle (v2).zip',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-z1\nOriginal-Filename: bundle.zip',
          setDescription: jest.fn(),
        }
        const activeZipStillInLegacy = {
          getId: () => 'z-active',
          getName: () => 'sharedpkg.zip',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () =>
            '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Mortgage\nThread-ID: th-z2\nThread-ID: th-other',
          setDescription: jest.fn(),
        }
        const legacyZipDir2 = {
          getName: () => 'Mortgage',
          getFilesByName: (n) =>
            mkIter(n === 'sharedpkg.zip' ? [activeZipStillInLegacy] : []),
          getFiles: () => mkIter([]),
          getFoldersByName: (n) =>
            mkIter(
              n === 'bundle'
                ? [orphanCompanion]
                : n === 'sharedpkg'
                  ? [sharedCompanion]
                  : []
            ),
        }
        const bankZipDir2 = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(
              n === 'bundle.zip' || n === 'bundle (v2).zip'
                ? [alreadyMovedZip]
                : n === 'sharedpkg.zip'
                  ? [activeZipStillInLegacy]
                  : []
            ),
          getFiles: () => mkIter([alreadyMovedZip, activeZipStillInLegacy]),
          getFoldersByName: () => mkIter([]),
          createFolder: jest.fn(),
        }
        const finZipRoot2 = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'Mortgage'
                ? [legacyZipDir2]
                : n === 'Banking'
                  ? [bankZipDir2]
                  : []
            ),
          createFolder: () => bankZipDir2,
        }
        mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-z1',
                  getFirstMessageSubject: () => 'Bundle 1',
                  labels: ['02_Finance_Legal', 'Finance/Mortgage'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'bundle.zip',
                          getContentType: () => 'application/zip',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-z2',
                  getFirstMessageSubject: () => 'Bundle 2',
                  labels: ['02_Finance_Legal', 'Finance/Mortgage'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'sharedpkg.zip',
                          getContentType: () => 'application/zip',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([finZipRoot2]),
                createFolder: () => finZipRoot2,
              }),
            },
            Drive: {
              Files: {
                get: () => ({ properties: { ai_indexed: 'v2' } }),
                update: jest.fn(),
              },
            },
          }
        )
        expect(orphanCompanion.setName).toHaveBeenCalledWith('bundle (v2)')
        expect(orphanCompanionMovedTo).toBe(bankZipDir2)
        expect(sharedCompanion.moveTo).not.toHaveBeenCalled()

        // 11. Backfill lock contention, live-description switch inside lock, TAG_ERROR, legacy-folder LOOKUP_ERROR boundary, and locked recheck
        let liveLockHeld = 0
        let raceGetDescInsideLockCalls = 0
        let raceGetDescOutsideLockCalls = 0
        let concurrentDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: Finance/Banking\nThread-ID: th-race-idx'
        const raceIndexedFile = {
          getId: () => 'f-race-indexed',
          getName: () => 'race.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: jest.fn(() => {
            if (liveLockHeld > 0) {
              raceGetDescInsideLockCalls++
              return concurrentDesc
            }
            raceGetDescOutsideLockCalls++
            return ''
          }),
          setDescription: jest.fn((d) => {
            concurrentDesc = d
          }),
        }
        let untaggedLiveDesc = 'Concurrent human note'
        const raceUntaggedFile = {
          getId: () => 'f-race-untag',
          getName: () => 'note.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: jest.fn(() =>
            liveLockHeld > 0 ? untaggedLiveDesc : ''
          ),
          setDescription: jest.fn((d) => {
            untaggedLiveDesc = d
          }),
        }
        const nonWritableFile = {
          getId: () => 'f-nowrite',
          getName: () => 'nowrite.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => '',
        }
        let delayedCreated = false
        const createdConcurrentFile = {
          getId: () => 'f-concurrent-created',
          getName: () => 'created.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => '',
          setDescription: jest.fn(),
        }
        const liveBankDir = {
          getName: () => 'Banking',
          getFilesByName: (n) => {
            if (n === 'race.pdf') return mkIter([raceIndexedFile])
            if (n === 'note.pdf') return mkIter([raceUntaggedFile])
            if (n === 'nowrite.pdf') return mkIter([nonWritableFile])
            if (n === 'created.pdf') {
              // First check (initial lookup) misses; second check (inside lock!) sees createdConcurrentFile!
              const hit = delayedCreated ? [createdConcurrentFile] : []
              delayedCreated = true
              return mkIter(hit)
            }
            return mkIter([])
          },
          getFiles: () => mkIter([]),
          createFile: jest.fn(),
        }
        const lockLiveRoot = {
          getFoldersByName: (n) => {
            if (n === 'CustomLegacy') {
              throw new Error('legacy getFoldersByName outage')
            }
            return mkIter(n === 'Banking' ? [liveBankDir] : [])
          },
          createFolder: () => liveBankDir,
        }
        const liveReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 10 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-legacy-err',
                  getFirstMessageSubject: () => 'Legacy Err',
                  labels: ['02_Finance_Legal', 'Finance/CustomLegacy'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'legacy.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-race-idx',
                  getFirstMessageSubject: () => 'Race Idx',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'race.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-race-untag',
                  getFirstMessageSubject: () => 'Race Untag',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'note.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-nowrite',
                  getFirstMessageSubject: () => 'NoWrite',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'nowrite.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-recheck',
                  getFirstMessageSubject: () => 'Recheck',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'created.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([lockLiveRoot]),
                createFolder: () => lockLiveRoot,
              }),
            },
            Drive: {
              Files: {
                get: () => ({ properties: { ai_indexed: 'v1' } }),
                update: jest.fn(),
              },
            },
            LockService: {
              getScriptLock: () => ({
                tryLock: () => {
                  liveLockHeld++
                  return true
                },
                releaseLock: () => {
                  liveLockHeld = Math.max(0, liveLockHeld - 1)
                },
              }),
            },
          }
        )
        expect(liveBankDir.createFile).not.toHaveBeenCalled()
        expect(raceGetDescOutsideLockCalls).toBe(0)
        expect(raceGetDescInsideLockCalls).toBeGreaterThan(0)
        expect(
          liveReport.items.find((i) => i.fileName === 'legacy.pdf')
        ).toEqual(expect.objectContaining({ status: 'LOOKUP_ERROR' }))
        // race.pdf switched cleanly to repair path instead of writing duplicate [AI_INDEXED] tag!
        expect(raceIndexedFile.setDescription).not.toHaveBeenCalled()
        expect(liveReport.items.find((i) => i.fileName === 'race.pdf')).toEqual(
          expect.objectContaining({ status: 'ALREADY_STORED_AND_TAGGED' })
        )
        expect(untaggedLiveDesc).toContain('Concurrent human note')
        expect(untaggedLiveDesc).toContain('[AI_INDEXED:v2]')
        expect(
          liveReport.items.find((i) => i.fileName === 'nowrite.pdf')
        ).toEqual(expect.objectContaining({ status: 'TAG_ERROR' }))
        expect(
          liveReport.items.find((i) => i.fileName === 'created.pdf')
        ).toEqual(expect.objectContaining({ status: 'TAGGED_EXISTING' }))

        // Lock contention on untagged existing file -> TAG_ERROR (never TAGGED_EXISTING);
        // Lock contention on missing new file -> BACKFILL_ERROR
        const contendedUntaggedFile = {
          getId: () => 'f-lock-fail-untag',
          getName: () => 'contend.pdf',
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => {
            throw new Error('desc unavailable')
          },
          setDescription: jest.fn(),
        }
        const contendBankDir = {
          getName: () => 'Banking',
          getFilesByName: (n) =>
            mkIter(n === 'contend.pdf' ? [contendedUntaggedFile] : []),
          getFiles: () => mkIter([]),
          createFile: jest.fn(),
        }
        const contendRoot = {
          getFoldersByName: (n) =>
            mkIter(n === 'Banking' ? [contendBankDir] : []),
          createFolder: () => contendBankDir,
        }
        const contendReport = mod.auditAndBackfillCanonicalAttachments(
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['02_Finance_Legal'],
            allowDynamicSubfolders: false,
          },
          {
            GmailApp: {
              search: () => [
                {
                  getId: () => 'th-c-untag',
                  getFirstMessageSubject: () => 'Contend Untag',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'contend.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
                {
                  getId: () => 'th-c-new',
                  getFirstMessageSubject: () => 'Contend New',
                  labels: ['02_Finance_Legal', 'Finance/Banking'],
                  getMessages: () => [
                    {
                      getAttachments: () => [
                        {
                          getName: () => 'newcontend.pdf',
                          getContentType: () => 'application/pdf',
                          getSize: () => bytes.length,
                          getBytes: () => bytes,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([contendRoot]),
                createFolder: () => contendBankDir,
              }),
            },
            LockService: {
              getScriptLock: () => ({
                tryLock: () => false,
                releaseLock: jest.fn(),
              }),
            },
          }
        )
        expect(contendReport.taggedCount).toBe(0)
        expect(
          contendReport.items.find((i) => i.fileName === 'contend.pdf')
        ).toEqual(expect.objectContaining({ status: 'TAG_ERROR' }))
        expect(
          contendReport.items.find((i) => i.fileName === 'newcontend.pdf')
        ).toEqual(expect.objectContaining({ status: 'BACKFILL_ERROR' }))

        // 12. Codex P2 (PRRT_kwDORFz9wc6_4Evg): clearing sublabel on reclassification or repair sends ai_sublabel: null to Drive API
        let customMovedTo = null
        let customDesc =
          '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 08_Custom\nSub-label: 08_Custom/OldSub\nThread-ID: th-custom'
        const customFile = {
          getId: () => 'f-custom-clear',
          getName: () => 'doc.pdf',
          setName: jest.fn(),
          getSize: () => bytes.length,
          getBytes: () => bytes,
          getBlob: () => ({ getBytes: () => bytes }),
          getDescription: () => customDesc,
          setDescription: jest.fn((d) => {
            customDesc = d
          }),
          moveTo: (f) => {
            customMovedTo = f
          },
        }
        const customOldDir = {
          getName: () => 'OldSub',
          getFilesByName: (n) => mkIter(n === 'doc.pdf' ? [customFile] : []),
          getFiles: () => mkIter([customFile]),
        }
        const customGenDir = {
          getName: () => 'General',
          getFilesByName: () => mkIter([]),
          getFiles: () => mkIter([]),
          createFile: jest.fn(),
        }
        const customRoot = {
          getFoldersByName: (n) =>
            mkIter(
              n === 'OldSub'
                ? [customOldDir]
                : n === 'General'
                  ? [customGenDir]
                  : []
            ),
          createFolder: () => customGenDir,
        }
        const clearSubUpdates = []
        const customLbl = (name) => ({ getName: () => name })
        const customThread = {
          getId: () => 'th-custom',
          getFirstMessageSubject: () => 'Domain Only',
          getLabels: () => [
            customLbl('08_Custom'),
            customLbl('08_Custom/OldSub'),
          ],
          addLabel: jest.fn(),
          removeLabel: jest.fn(),
          getMessages: () => [
            {
              getFrom: () => 'Sender <noreply@example.com>',
              getSubject: () => 'Domain Only',
              getPlainBody: () => 'body',
              getAttachments: () => [
                {
                  getName: () => 'doc.pdf',
                  getContentType: () => 'application/pdf',
                  getSize: () => bytes.length,
                  getBytes: () => bytes,
                },
              ],
            },
          ],
        }
        mod.reclassifyThreadsByQuery(
          'q',
          { dryRun: false, maxThreads: 5 },
          {
            canonicalDomains: ['08_Custom'],
            processedLabel: 'Processed',
            retryLabel: 'AI/Needs-Retry',
          },
          {
            GmailApp: {
              search: () => [customThread],
              getUserLabelByName: (n) => customLbl(n),
            },
            DriveApp: {
              getRootFolder: () => ({
                getFoldersByName: () => mkIter([customRoot]),
                createFolder: () => customRoot,
              }),
            },
            Drive: {
              Files: {
                update: (body, id) => {
                  clearSubUpdates.push({ id, body })
                },
              },
            },
            classifyFn: () => ({
              canonicalDomain: '08_Custom',
              subLabel: null,
              action: 'archive',
              category: 'Updates',
            }),
          }
        )
        expect(customMovedTo).toBe(customGenDir)
        expect(customDesc).toContain('Sub-label: \n')
        expect(clearSubUpdates).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 'f-custom-clear',
              body: {
                properties: {
                  ai_domain: '08_Custom',
                  ai_sublabel: null,
                },
              },
            }),
          ])
        )

        // repairIndexedFileProperties_ also deletes stale existing.ai_sublabel when description cleared it or domain-only thread repairs it,
        // while preserving existing.ai_sublabel on legacy v1 shared files that have no Sub-label: line
        const repairClearUpdates = []
        expect(
          mod.repairIndexedFileProperties_(
            {
              getId: () => 'f-repair-clear',
              getDescription: () =>
                '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: \nThread-ID: th-orig',
            },
            '',
            { ai_domain: '02_Finance_Legal', ai_sublabel: '' },
            'th-orig',
            {
              Drive: {
                Files: {
                  get: () => ({
                    properties: {
                      ai_indexed: 'v2',
                      ai_domain: '02_Finance_Legal',
                      ai_sublabel: 'Finance/Banking',
                    },
                  }),
                  update: (body, id) => {
                    repairClearUpdates.push({ id, body })
                  },
                },
              },
            }
          )
        ).toBe('repaired')
        expect(repairClearUpdates[0].body.properties.ai_sublabel).toBeNull()

        const legacyKeepUpdates = []
        expect(
          mod.repairIndexedFileProperties_(
            {
              getId: () => 'f-legacy-keep',
              getDescription: () =>
                '[AI_INDEXED]\nDomain: 02_Finance_Legal\nThread-ID: th-orig\nThread-ID: th-two',
            },
            '',
            { ai_domain: '02_Finance_Legal', ai_sublabel: '' },
            'th-orig',
            {
              Drive: {
                Files: {
                  get: () => ({
                    properties: {
                      ai_indexed: 'v1',
                      ai_domain: '02_Finance_Legal',
                      ai_sublabel: 'Finance/Taxes',
                    },
                  }),
                  update: (body, id) => {
                    legacyKeepUpdates.push({ id, body })
                  },
                },
              },
            }
          )
        ).toBe('repaired')
        expect(legacyKeepUpdates[0].body.properties.ai_sublabel).toBe(
          'Finance/Taxes'
        )

        const sharedClearUpdates = []
        expect(
          mod.repairIndexedFileProperties_(
            {
              getId: () => 'f-shared-clear',
              getDescription: () =>
                '[AI_INDEXED] [AI_INDEXED:v2]\nDomain: 02_Finance_Legal\nSub-label: \nThread-ID: th-orig\nThread-ID: th-two',
            },
            '',
            { ai_domain: '02_Finance_Legal', ai_sublabel: '' },
            'th-orig',
            {
              Drive: {
                Files: {
                  get: () => ({
                    properties: {
                      ai_indexed: 'v2',
                      ai_domain: '02_Finance_Legal',
                      ai_sublabel: 'Finance/Banking',
                    },
                  }),
                  update: (body, id) => {
                    sharedClearUpdates.push({ id, body })
                  },
                },
              },
            }
          )
        ).toBe('repaired')
        expect(sharedClearUpdates[0].body.properties.ai_sublabel).toBeNull()
      } finally {
        warnSpy.mockRestore()
        logSpy.mockRestore()
      }
    })
  })
})
