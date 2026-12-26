const path = require('path')
const {
  BRANDING_URLS,
  extractOAuthConfig,
  validateOAuthConfig,
  checkBrandingUrls,
  checkJsOriginAllowed,
  runCheck,
  parseArgs,
  main,
} = require('../check-oauth-config')

describe('check-oauth-config', () => {
  const SAMPLE_CLIENT_ID =
    '873060687431-smmudbpd5rlogt0r7immp0u3tdqb2t3p.apps.googleusercontent.com'

  describe('extractOAuthConfig', () => {
    it('extracts OAUTH_CLIENT_ID and derived PICKER_APP_ID', () => {
      const html = `
        const OAUTH_CLIENT_ID =
          '${SAMPLE_CLIENT_ID}'
        const PICKER_APP_ID = OAUTH_CLIENT_ID.split('-')[0]
      `
      expect(extractOAuthConfig(html)).toEqual({
        clientId: SAMPLE_CLIENT_ID,
        pickerAppIdDerived: true,
        pickerAppIdLiteral: null,
      })
    })

    it('extracts literal PICKER_APP_ID when present', () => {
      const html = `
        const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'
        const PICKER_APP_ID = '873060687431'
      `
      expect(extractOAuthConfig(html)).toEqual({
        clientId: SAMPLE_CLIENT_ID,
        pickerAppIdDerived: false,
        pickerAppIdLiteral: '873060687431',
      })
    })

    it('returns null clientId when OAUTH_CLIENT_ID is absent', () => {
      expect(extractOAuthConfig('<html></html>')).toEqual({
        clientId: null,
        pickerAppIdDerived: false,
        pickerAppIdLiteral: null,
      })
    })
  })

  describe('validateOAuthConfig', () => {
    it('accepts valid derived config without expected client id and emits warning', () => {
      const res = validateOAuthConfig(
        {
          clientId: SAMPLE_CLIENT_ID,
          pickerAppIdDerived: true,
          pickerAppIdLiteral: null,
        },
        ''
      )
      expect(res.errors).toEqual([])
      expect(res.warnings).toHaveLength(1)
      expect(res.warnings[0]).toContain('OAUTH_CLIENT_ID')
    })

    it('accepts matching expected client id and literal picker id', () => {
      const res = validateOAuthConfig(
        {
          clientId: SAMPLE_CLIENT_ID,
          pickerAppIdDerived: false,
          pickerAppIdLiteral: '873060687431',
        },
        SAMPLE_CLIENT_ID
      )
      expect(res.errors).toEqual([])
      expect(res.warnings).toEqual([])
    })

    it('accepts config when PICKER_APP_ID is absent', () => {
      const res = validateOAuthConfig(
        {
          clientId: SAMPLE_CLIENT_ID,
          pickerAppIdDerived: false,
          pickerAppIdLiteral: null,
        },
        SAMPLE_CLIENT_ID
      )
      expect(res.errors).toEqual([])
    })

    it('fails when OAUTH_CLIENT_ID is missing or malformed', () => {
      expect(
        validateOAuthConfig(
          {
            clientId: null,
            pickerAppIdDerived: false,
            pickerAppIdLiteral: null,
          },
          ''
        ).errors[0]
      ).toContain('missing')

      expect(
        validateOAuthConfig(
          {
            clientId: 'not-a-valid-client-id',
            pickerAppIdDerived: false,
            pickerAppIdLiteral: null,
          },
          ''
        ).errors[0]
      ).toContain('invalid')
    })

    it('fails when literal PICKER_APP_ID does not match project number prefix', () => {
      const res = validateOAuthConfig(
        {
          clientId: SAMPLE_CLIENT_ID,
          pickerAppIdDerived: false,
          pickerAppIdLiteral: '999999999999',
        },
        SAMPLE_CLIENT_ID
      )
      expect(res.errors).toHaveLength(1)
      expect(res.errors[0]).toContain('PICKER_APP_ID')
    })

    it('fails when expected client id differs from deploy/index.html', () => {
      const res = validateOAuthConfig(
        {
          clientId: SAMPLE_CLIENT_ID,
          pickerAppIdDerived: true,
          pickerAppIdLiteral: null,
        },
        '123456789012-other.apps.googleusercontent.com'
      )
      expect(res.errors).toHaveLength(1)
      expect(res.errors[0]).toContain('does not match')
    })
  })

  describe('checkBrandingUrls', () => {
    it('passes when all branding URLs return HTTP 200', async () => {
      const fetchImpl = jest.fn().mockResolvedValue({ status: 200 })
      const errors = await checkBrandingUrls(BRANDING_URLS, fetchImpl)
      expect(errors).toEqual([])
      expect(fetchImpl).toHaveBeenCalledTimes(BRANDING_URLS.length)
    })

    it('reports non-200 status and network errors', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce({ status: 404 })
        .mockRejectedValueOnce(new Error('network down'))
      const errors = await checkBrandingUrls(BRANDING_URLS, fetchImpl)
      expect(errors).toHaveLength(2)
      expect(errors[0]).toContain('HTTP 404')
      expect(errors[1]).toContain('network down')
    })
  })

  describe('parseArgs', () => {
    it('parses flags and defaults cleanly', () => {
      const saved = process.env.OAUTH_CLIENT_ID
      delete process.env.OAUTH_CLIENT_ID
      try {
        expect(parseArgs([])).toEqual({
          deployHtmlPath: path.resolve(process.cwd(), 'deploy', 'index.html'),
          expectedClientId: '',
          skipNetwork: false,
          requiredOrigins: [],
        })
      } finally {
        if (saved !== undefined) process.env.OAUTH_CLIENT_ID = saved
      }
      expect(
        parseArgs([
          '--file',
          'custom.html',
          '--expected-client-id',
          SAMPLE_CLIENT_ID,
          '--skip-network',
          '--require-origin',
          'https://organizerbot.combsmith.com',
          '--require-origin',
          'https://combsmith.github.io',
        ])
      ).toEqual({
        deployHtmlPath: path.resolve(process.cwd(), 'custom.html'),
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: true,
        requiredOrigins: [
          'https://organizerbot.combsmith.com',
          'https://combsmith.github.io',
        ],
      })
    })
    it('rejects empty, missing, or flag-like --require-origin values', () => {
      expect(() => parseArgs(['--require-origin'])).toThrow(
        '--require-origin requires'
      )
      expect(() => parseArgs(['--require-origin', ''])).toThrow(
        '--require-origin requires'
      )
      expect(() => parseArgs(['--require-origin', '--skip-network'])).toThrow(
        '--require-origin requires'
      )
    })
  })

  describe('extractOAuthConfig anchoring', () => {
    it('ignores commented-out OAUTH_CLIENT_ID', () => {
      const html = `// const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'`
      expect(extractOAuthConfig(html).clientId).toBeNull()
    })

    it('ignores block-commented OAUTH_CLIENT_ID declarations', () => {
      const html = `/*\nconst OAUTH_CLIENT_ID = '999-old.apps.googleusercontent.com'\n*/\nconst OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'`
      expect(extractOAuthConfig(html).clientId).toBe(SAMPLE_CLIENT_ID)
    })

    it('captures malformed PICKER_APP_ID and fails validation', () => {
      const html = `const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'\nconst PICKER_APP_ID = 'not-a-number'`
      const config = extractOAuthConfig(html)
      expect(config.pickerAppIdLiteral).toBe('not-a-number')
      expect(validateOAuthConfig(config, '').errors[0]).toContain(
        'PICKER_APP_ID'
      )
    })
  })

  describe('main', () => {
    const io = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() })

    it('returns 0 and logs on success', async () => {
      const o = io()
      const run = jest
        .fn()
        .mockResolvedValue({ exitCode: 0, errors: [], warnings: ['w'] })
      expect(await main([], { ...o, run })).toBe(0)
      expect(o.warn).toHaveBeenCalledWith('w')
      expect(o.log).toHaveBeenCalledWith('OAuth configuration check passed.')
    })

    it('returns 1 and reports errors', async () => {
      const o = io()
      const run = jest
        .fn()
        .mockResolvedValue({ exitCode: 1, errors: ['bad'], warnings: [] })
      expect(await main([], { ...o, run })).toBe(1)
      expect(o.error).toHaveBeenCalledWith('ERROR: bad')
      expect(o.log).not.toHaveBeenCalled()
    })

    it('returns 1 when the check throws', async () => {
      const o = io()
      const run = jest.fn().mockRejectedValue(new Error('boom'))
      expect(await main([], { ...o, run })).toBe(1)
      expect(o.error).toHaveBeenCalledWith('ERROR: boom')
    })
  })

  describe('runCheck', () => {
    it('skips network checks when skipNetwork is true and returns 0 when valid', async () => {
      const readFile = () => `const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'`
      const fetchImpl = jest.fn()
      const result = await runCheck({
        deployHtmlPath: 'deploy/index.html',
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: true,
        readFile,
        fetchImpl,
      })
      expect(result.exitCode).toBe(0)
      expect(result.errors).toEqual([])
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('returns exitCode 1 on branding URL failure', async () => {
      const readFile = () => `const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'`
      const fetchImpl = jest.fn().mockResolvedValue({ status: 503 })
      const result = await runCheck({
        deployHtmlPath: 'deploy/index.html',
        expectedClientId: '',
        skipNetwork: false,
        readFile,
        fetchImpl,
      })
      expect(result.exitCode).toBe(1)
      expect(result.warnings).toHaveLength(1)
      expect(result.errors).toHaveLength(2)
    })

    it('checks requiredOrigins when skipNetwork is false and skips them when true', async () => {
      const readFile = () => `const OAUTH_CLIENT_ID = '${SAMPLE_CLIENT_ID}'`
      const fetchImpl = jest.fn(async (url) => {
        if (url.startsWith('https://accounts.google.com/o/oauth2/v2/auth')) {
          return {
            status: 200,
            text: async () => '<html>origin_mismatch</html>',
          }
        }
        return { status: 200, text: async () => 'ok' }
      })
      const checked = await runCheck({
        deployHtmlPath: 'deploy/index.html',
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: false,
        requiredOrigins: ['https://organizerbot.combsmith.com'],
        readFile,
        fetchImpl,
      })
      expect(checked.exitCode).toBe(1)
      expect(checked.errors).toHaveLength(1)
      expect(checked.errors[0]).toContain('origin_mismatch')

      const skippedFetch = jest.fn()
      const skipped = await runCheck({
        deployHtmlPath: 'deploy/index.html',
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: true,
        requiredOrigins: ['https://organizerbot.combsmith.com'],
        readFile,
        fetchImpl: skippedFetch,
      })
      expect(skipped.exitCode).toBe(0)
      expect(skipped.warnings.some((w) => w.includes('--skip-network'))).toBe(
        true
      )
      expect(skippedFetch).not.toHaveBeenCalled()

      const badSkipped = await runCheck({
        deployHtmlPath: 'deploy/index.html',
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: true,
        requiredOrigins: [''],
        readFile,
        fetchImpl: skippedFetch,
      })
      expect(badSkipped.exitCode).toBe(1)
      expect(badSkipped.errors[0]).toContain('invalid origin URL')
    })
  })

  describe('checkJsOriginAllowed', () => {
    it('returns no errors when Google accepts the JS origin', async () => {
      const fetchImpl = jest.fn().mockResolvedValue({
        status: 200,
        text: async () =>
          '<html><a href="https://accounts.google.com/">Sign in</a></html>',
      })
      const errors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        fetchImpl
      )
      expect(errors).toEqual([])
      const reqUrl = new URL(fetchImpl.mock.calls[0][0])
      expect(reqUrl.origin).toBe('https://accounts.google.com')
      expect(reqUrl.pathname).toBe('/o/oauth2/v2/auth')
      expect(reqUrl.searchParams.get('client_id')).toBe(SAMPLE_CLIENT_ID)
      expect(reqUrl.searchParams.get('origin')).toBe(
        'https://organizerbot.combsmith.com'
      )
      expect(reqUrl.searchParams.get('redirect_uri')).toBe('postmessage')
    })

    it('reports the actual matched error type from the response body', async () => {
      for (const type of ['redirect_uri_mismatch', 'invalid_request']) {
        const f = jest.fn().mockResolvedValue({
          status: 200,
          text: async () => `<div>Error 400: ${type.toUpperCase()}</div>`,
        })
        const errors = await checkJsOriginAllowed(
          SAMPLE_CLIENT_ID,
          'https://organizerbot.combsmith.com',
          f
        )
        expect(errors).toHaveLength(1)
        expect(errors[0]).toContain(`(${type})`)
        expect(errors[0]).not.toContain('origin_mismatch')
      }
    })

    it('reports origin_mismatch, non-200 status, invalid URL, and fetch failure', async () => {
      const mismatchFetch = jest.fn().mockResolvedValue({
        status: 200,
        text: async () => '<div>Error 400: origin_mismatch</div>',
      })
      const mismatchErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        mismatchFetch
      )
      expect(mismatchErrors).toHaveLength(1)
      expect(mismatchErrors[0]).toContain('origin_mismatch')

      const statusFetch = jest.fn().mockResolvedValue({
        status: 500,
        text: async () => 'err',
      })
      const statusErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        statusFetch
      )
      expect(statusErrors[0]).toContain('HTTP 500')

      const invalidErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'not-a-url',
        jest.fn()
      )
      expect(invalidErrors[0]).toContain('invalid origin URL')

      const rejectFetch = jest.fn().mockRejectedValue(new Error('timeout'))
      const rejectErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        rejectFetch
      )
      expect(rejectErrors[0]).toContain('timeout')
    })

    it('rejects non-http(s) origin protocols', async () => {
      const errors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'ftp://organizerbot.combsmith.com',
        jest.fn()
      )
      expect(errors[0]).toContain('invalid origin URL')
    })

    it('rejects invalid_client, deleted_client, Error 4xx/5xx, and unrecognized 200 bodies', async () => {
      for (const errToken of [
        'invalid_client',
        'deleted_client',
        'unauthorized_client',
        'access_denied',
        'disallowed_useragent',
        'Error 401',
      ]) {
        const f = jest.fn().mockResolvedValue({
          status: 200,
          text: async () =>
            `<html><title>Sign in - Google Accounts</title><div>${errToken}</div></html>`,
        })
        const errors = await checkJsOriginAllowed(
          SAMPLE_CLIENT_ID,
          'https://organizerbot.combsmith.com',
          f
        )
        expect(errors).toHaveLength(1)
        expect(errors[0].toLowerCase()).toContain(errToken.toLowerCase())
      }

      const unrecognized = jest.fn().mockResolvedValue({
        status: 200,
        text: async () => 'plain text surprise',
      })
      const unrecErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        unrecognized
      )
      expect(unrecErrors).toHaveLength(1)
      expect(unrecErrors[0]).toContain('unrecognized HTTP 200')

      const genericHtml = jest.fn().mockResolvedValue({
        status: 200,
        text: async () => '<html><body>Generic non-Google page</body></html>',
      })
      const htmlErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        genericHtml
      )
      expect(htmlErrors).toHaveLength(1)
      expect(htmlErrors[0]).toContain('unrecognized HTTP 200')

      const captivePortal = jest.fn().mockResolvedValue({
        status: 200,
        url: 'https://captive.example.com/login',
        text: async () =>
          '<html><a href="https://accounts.google.com/">Continue</a></html>',
      })
      const captiveErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        captivePortal
      )
      expect(captiveErrors).toHaveLength(1)
      expect(captiveErrors[0]).toContain('unexpected host')

      const badResUrl = jest.fn().mockResolvedValue({
        status: 200,
        url: 'not-a-valid-url',
        text: async () =>
          '<html><a href="https://accounts.google.com/">Continue</a></html>',
      })
      const badResUrlErrors = await checkJsOriginAllowed(
        SAMPLE_CLIENT_ID,
        'https://organizerbot.combsmith.com',
        badResUrl
      )
      expect(badResUrlErrors).toHaveLength(1)
      expect(badResUrlErrors[0]).toContain('unexpected host')
    })
  })
})
