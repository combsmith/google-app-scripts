const path = require('node:path')
const {
  PAGES_CNAME,
  TARGET_HOMEPAGE,
  OLD_SONAR_KEY,
  NEW_SONAR_KEY,
  parseArgs,
  runCutover,
  main,
} = require('../organizerbot-cutover')

const NEW_CLIENT_ID =
  '474503461026-2skhlcvo0ab9du61eer131vqdhis344e.apps.googleusercontent.com'
const LEGACY_CLIENT_ID =
  '873060687431-smmudbpd5rlogt0r7immp0u3tdqb2t3p.apps.googleusercontent.com'
const VALID_HTML = `const OAUTH_CLIENT_ID = '${NEW_CLIENT_ID}'`
const GOOGLE_OK_HTML = '<html><title>Sign in - Google Accounts</title></html>'

function jsonRes(status, body) {
  return {
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function makeEnv(overrides = {}) {
  return {
    OAUTH_CLIENT_ID: NEW_CLIENT_ID,
    GH_ADMIN_TOKEN: 'ghp_test',
    SONAR_TOKEN: 'squ_test',
    ...overrides,
  }
}

function createFetchMock({
  renamed = false,
  sonarNew = false,
  sonarOld = true,
  brandingStatus = 200,
  originBody = GOOGLE_OK_HTML,
  pr697Merged = true,
  pr699Merged = true,
  sonarAuthStatus = null,
  sonarUpdateStatus = 204,
  sonarVerifyAfter = true,
  pagesCnameStatus = 200,
  pagesHttpsStatus = 200,
  repoPatchStatus = 200,
  postVerifyStatus = 200,
  postVerifyHomepage = TARGET_HOMEPAGE,
  repoLookupFailStatus = null,
  prLookupFailStatus = null,
  sonarOtherStatus = null,
  brandingThrow = false,
} = {}) {
  let isRenamed = renamed
  let hasSonarNew = sonarNew
  const calls = []

  const fetchImpl = jest.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET'
    calls.push({ url, method, opts })

    if (
      url === 'https://combsmith.com/organizerbot/' ||
      url === 'https://combsmith.com/organizerbot/privacy'
    ) {
      if (brandingThrow) throw new Error('network down')
      return { status: brandingStatus, text: async () => 'ok' }
    }

    if (url.startsWith('https://accounts.google.com/o/oauth2/auth')) {
      return { status: 200, text: async () => originBody }
    }

    if (
      method === 'GET' &&
      url === 'https://api.github.com/repos/combsmith/organizerbot'
    ) {
      if (repoLookupFailStatus) return jsonRes(repoLookupFailStatus, {})
      if (!isRenamed) return jsonRes(404, {})
      if (postVerifyStatus !== 200) return jsonRes(postVerifyStatus, {})
      return jsonRes(200, {
        name: 'organizerbot',
        full_name: 'combsmith/organizerbot',
        homepage: postVerifyHomepage,
        description:
          'OrganizerBot — free automations for Gmail™, Google Calendar™ and Google Drive™ that run entirely in your own Google account',
      })
    }

    if (
      method === 'GET' &&
      url === 'https://api.github.com/repos/combsmith/google-app-scripts'
    ) {
      if (isRenamed) return jsonRes(404, {})
      return jsonRes(200, {
        name: 'google-app-scripts',
        full_name: 'combsmith/google-app-scripts',
        homepage: 'https://combsmith.github.io/google-app-scripts/deploy/',
        description: 'old',
      })
    }

    if (method === 'GET' && /\/pulls\/697$/.test(url)) {
      if (prLookupFailStatus) return jsonRes(prLookupFailStatus, {})
      return jsonRes(200, { merged: pr697Merged })
    }
    if (method === 'GET' && /\/pulls\/699$/.test(url)) {
      return jsonRes(200, { merged: pr699Merged })
    }

    if (url.includes('sonarcloud.io/api/components/show')) {
      if (sonarAuthStatus) return jsonRes(sonarAuthStatus, {})
      if (sonarOtherStatus) return jsonRes(sonarOtherStatus, {})
      if (url.includes(NEW_SONAR_KEY)) {
        return jsonRes(hasSonarNew ? 200 : 404, {})
      }
      if (url.includes(OLD_SONAR_KEY)) {
        return jsonRes(sonarOld ? 200 : 404, {})
      }
    }

    if (
      method === 'POST' &&
      url === 'https://sonarcloud.io/api/projects/update_key'
    ) {
      if (sonarUpdateStatus >= 200 && sonarUpdateStatus < 300) {
        hasSonarNew = sonarVerifyAfter
      }
      return jsonRes(sonarUpdateStatus, {})
    }

    if (method === 'PUT' && /\/pages$/.test(url)) {
      const payload = JSON.parse(opts.body)
      if (payload.https_enforced) return jsonRes(pagesHttpsStatus, {})
      return jsonRes(pagesCnameStatus, {})
    }

    if (
      method === 'PATCH' &&
      url.startsWith('https://api.github.com/repos/combsmith/')
    ) {
      if (repoPatchStatus >= 200 && repoPatchStatus < 300) {
        isRenamed = true
      }
      return jsonRes(repoPatchStatus, {})
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`)
  })

  return { fetchImpl, calls }
}

describe('organizerbot-cutover', () => {
  describe('parseArgs', () => {
    it('defaults to dry-run and parses flags', () => {
      expect(parseArgs([])).toEqual({
        execute: false,
        deployHtmlPath: path.resolve(process.cwd(), 'deploy', 'index.html'),
      })
      expect(parseArgs(['--execute', '--file', 'custom.html'])).toEqual({
        execute: true,
        deployHtmlPath: path.resolve(process.cwd(), 'custom.html'),
      })
      expect(parseArgs(['--execute', '--dry-run']).execute).toBe(false)
      expect(() => parseArgs(['--file'])).toThrow('--file requires')
      expect(() => parseArgs(['--bogus'])).toThrow('Unknown argument')
    })
  })

  describe('preflight failures', () => {
    it('fails when branding URLs fail or throw', async () => {
      const { fetchImpl } = createFetchMock({ brandingStatus: 503 })
      const res = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(res.exitCode).toBe(1)
      expect(res.errors.some((e) => e.includes('HTTP 503'))).toBe(true)

      const thrown = createFetchMock({ brandingThrow: true })
      const res2 = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: thrown.fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(res2.exitCode).toBe(1)
      expect(res2.errors.some((e) => e.includes('network down'))).toBe(true)
    })

    it('rejects legacy OAuth client ID and rejected JS origin', async () => {
      const { fetchImpl } = createFetchMock()
      const legacy = await runCutover({
        execute: false,
        env: makeEnv({ OAUTH_CLIENT_ID: LEGACY_CLIENT_ID }),
        fetchImpl,
        readFile: () => `const OAUTH_CLIENT_ID = '${LEGACY_CLIENT_ID}'`,
        log: jest.fn(),
      })
      expect(legacy.exitCode).toBe(1)
      expect(legacy.errors.some((e) => e.includes('legacy project'))).toBe(true)

      const badOrigin = createFetchMock({
        originBody: '<html>origin_mismatch</html>',
      })
      const res2 = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: badOrigin.fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(res2.exitCode).toBe(1)
      expect(res2.errors.some((e) => e.includes('origin_mismatch'))).toBe(true)
    })

    it('fails when tokens are missing, PRs are unmerged, or SonarCloud fails', async () => {
      const noTokens = await runCutover({
        execute: false,
        env: { OAUTH_CLIENT_ID: NEW_CLIENT_ID },
        fetchImpl: createFetchMock().fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(noTokens.exitCode).toBe(1)
      expect(noTokens.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining('GH_ADMIN_TOKEN'),
          expect.stringContaining('SONAR_TOKEN'),
        ])
      )

      const unmerged = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ pr697Merged: false }).fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(unmerged.exitCode).toBe(1)
      expect(unmerged.errors[0]).toContain('#697 is not merged')

      const prHttpErr = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ prLookupFailStatus: 500 }).fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(prHttpErr.exitCode).toBe(1)

      const badSonar = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ sonarAuthStatus: 401 }).fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(badSonar.exitCode).toBe(1)
      expect(badSonar.errors[0]).toContain('SonarCloud authentication failed')

      const missingSonar = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ sonarOld: false, sonarNew: false })
          .fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(missingSonar.exitCode).toBe(1)
      expect(missingSonar.errors[0]).toContain('Neither SonarCloud project')

      const sonarErr = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ sonarOtherStatus: 502 }).fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(sonarErr.exitCode).toBe(1)
    })

    it('fails when GitHub repo cannot be resolved', async () => {
      const lookupErr = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: createFetchMock({ repoLookupFailStatus: 500 }).fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(lookupErr.exitCode).toBe(1)
      expect(lookupErr.errors[0]).toContain('HTTP 500')

      const fetchMissing = jest.fn(async (url) => {
        if (url.startsWith('https://api.github.com/repos/')) {
          return jsonRes(404, {})
        }
        if (url.includes('sonarcloud.io')) return jsonRes(200, {})
        return { status: 200, text: async () => GOOGLE_OK_HTML }
      })
      const neither = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl: fetchMissing,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(neither.exitCode).toBe(1)
      expect(neither.errors[0]).toContain('could be resolved')
    })
  })

  describe('dry-run and execute', () => {
    it('dry-run performs zero mutations', async () => {
      const { fetchImpl, calls } = createFetchMock()
      const res = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(res.exitCode).toBe(0)
      expect(calls.every((c) => c.method === 'GET')).toBe(true)
      expect(res.actions).toHaveLength(3)
    })

    it('executes full SonarCloud, Pages, and repo rename cutover', async () => {
      const { fetchImpl, calls } = createFetchMock()
      const res = await runCutover({
        execute: true,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
        warn: jest.fn(),
      })
      expect(res.exitCode).toBe(0)
      expect(res.warnings).toEqual([])
      const sonarPost = calls.find(
        (c) =>
          c.method === 'POST' &&
          c.url === 'https://sonarcloud.io/api/projects/update_key'
      )
      expect(sonarPost.opts.body).toBe(
        `from=${encodeURIComponent(OLD_SONAR_KEY)}&to=${encodeURIComponent(NEW_SONAR_KEY)}`
      )
      const pagesPuts = calls.filter(
        (c) => c.method === 'PUT' && /\/pages$/.test(c.url)
      )
      expect(pagesPuts).toHaveLength(2)
      expect(JSON.parse(pagesPuts[0].opts.body).cname).toBe(PAGES_CNAME)
      expect(JSON.parse(pagesPuts[1].opts.body).https_enforced).toBe(true)
      const patchCall = calls.find((c) => c.method === 'PATCH')
      expect(JSON.parse(patchCall.opts.body)).toMatchObject({
        name: 'organizerbot',
        homepage: TARGET_HOMEPAGE,
      })
    })

    it('warns without failing when Pages https_enforced returns 422', async () => {
      const warn = jest.fn()
      const { fetchImpl } = createFetchMock({ pagesHttpsStatus: 422 })
      const res = await runCutover({
        execute: true,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
        warn,
      })
      expect(res.exitCode).toBe(0)
      expect(res.warnings).toHaveLength(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 422'))
    })

    it('is idempotent when already renamed and SonarCloud migrated', async () => {
      const { fetchImpl, calls } = createFetchMock({
        renamed: true,
        sonarNew: true,
        sonarOld: false,
      })
      const dry = await runCutover({
        execute: false,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(dry.exitCode).toBe(0)
      expect(dry.actions).toHaveLength(1)

      const live = await runCutover({
        execute: true,
        env: makeEnv(),
        fetchImpl,
        readFile: () => VALID_HTML,
        log: jest.fn(),
      })
      expect(live.exitCode).toBe(0)
      expect(calls.some((c) => c.method === 'POST')).toBe(false)
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
    })

    it('surfaces errors on SonarCloud, Pages, PATCH, and post-verify failures', async () => {
      for (const [opts, expected] of [
        [{ sonarUpdateStatus: 500 }, 'update_key returned HTTP 500'],
        [{ sonarVerifyAfter: false }, 'could not be verified'],
        [{ pagesCnameStatus: 403 }, 'CNAME update'],
        [{ pagesHttpsStatus: 500 }, 'https_enforced update returned HTTP 500'],
        [{ repoPatchStatus: 403 }, 'repository PATCH'],
        [{ postVerifyStatus: 500 }, 'Post-cutover verification GET'],
        [
          { postVerifyHomepage: 'https://wrong.example.com/' },
          'verification mismatch',
        ],
      ]) {
        const res = await runCutover({
          execute: true,
          env: makeEnv(),
          fetchImpl: createFetchMock(opts).fetchImpl,
          readFile: () => VALID_HTML,
          log: jest.fn(),
          warn: jest.fn(),
        })
        expect(res.exitCode).toBe(1)
        expect(res.errors[0]).toContain(expected)
      }
    })
  })

  describe('main', () => {
    it('returns exitCode and prints errors or catches throws', async () => {
      const error = jest.fn()
      const runOk = jest.fn().mockResolvedValue({
        exitCode: 0,
        errors: [],
        warnings: [],
        actions: [],
      })
      expect(
        await main(['--dry-run'], {
          error,
          log: jest.fn(),
          warn: jest.fn(),
          run: runOk,
        })
      ).toBe(0)

      const runErr = jest.fn().mockResolvedValue({
        exitCode: 1,
        errors: ['bad'],
        warnings: [],
        actions: [],
      })
      expect(
        await main([], { error, log: jest.fn(), warn: jest.fn(), run: runErr })
      ).toBe(1)
      expect(error).toHaveBeenCalledWith('ERROR: bad')

      expect(
        await main(['--unknown'], { error, log: jest.fn(), warn: jest.fn() })
      ).toBe(1)
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Unknown argument')
      )
    })
  })
})
