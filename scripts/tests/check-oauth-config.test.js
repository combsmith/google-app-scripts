const path = require('path')
const {
  BRANDING_URLS,
  extractOAuthConfig,
  validateOAuthConfig,
  checkBrandingUrls,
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
        ])
      ).toEqual({
        deployHtmlPath: path.resolve(process.cwd(), 'custom.html'),
        expectedClientId: SAMPLE_CLIENT_ID,
        skipNetwork: true,
      })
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
  })
})
