#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')

const BRANDING_URLS = [
  'https://combsmith.com/organizerbot/',
  'https://combsmith.com/organizerbot/privacy',
]

const CLIENT_ID_PATTERN = /^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i

function extractOAuthConfig(source) {
  // Drop /* ... */ block comments so stale declarations inside them are ignored.
  const html = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const clientMatch = html.match(
    /^\s*const\s+OAUTH_CLIENT_ID\s*=\s*['"]([^'"]+)['"]/m
  )
  const pickerDerived =
    /^\s*const\s+PICKER_APP_ID\s*=\s*OAUTH_CLIENT_ID\.split\(['"]-['"]\)\[0\]/m.test(
      html
    )
  const pickerLiteralMatch = html.match(
    /^\s*const\s+PICKER_APP_ID\s*=\s*['"]([^'"]*)['"]/m
  )

  return {
    clientId: clientMatch ? clientMatch[1] : null,
    pickerAppIdDerived: pickerDerived,
    pickerAppIdLiteral: pickerLiteralMatch ? pickerLiteralMatch[1] : null,
  }
}

function validateOAuthConfig(config, expectedClientId) {
  const errors = []
  const warnings = []

  if (!config.clientId) {
    errors.push('OAUTH_CLIENT_ID is missing from deploy/index.html.')
    return { errors, warnings }
  }

  if (!CLIENT_ID_PATTERN.test(config.clientId)) {
    errors.push(`OAUTH_CLIENT_ID has an invalid format: ${config.clientId}`)
    return { errors, warnings }
  }

  const projectNumber = config.clientId.split('-')[0]
  if (
    !config.pickerAppIdDerived &&
    config.pickerAppIdLiteral !== null &&
    config.pickerAppIdLiteral !== projectNumber
  ) {
    errors.push(
      `PICKER_APP_ID (${config.pickerAppIdLiteral}) does not match OAUTH_CLIENT_ID project number prefix (${projectNumber}).`
    )
  }

  if (expectedClientId) {
    if (config.clientId !== expectedClientId) {
      errors.push(
        `deploy/index.html OAUTH_CLIENT_ID (${config.clientId}) does not match vars.OAUTH_CLIENT_ID (${expectedClientId}).`
      )
    }
  } else {
    warnings.push(
      '::warning::vars.OAUTH_CLIENT_ID is not configured yet — skipping exact client ID comparison.'
    )
  }

  return { errors, warnings }
}

async function checkBrandingUrls(urls, fetchImpl = fetch) {
  const errors = []
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      })
      if (res.status !== 200) {
        errors.push(`Branding URL ${url} returned HTTP ${res.status}.`)
      }
    } catch (err) {
      errors.push(`Branding URL ${url} check failed: ${err.message}`)
    }
  }
  return errors
}

const ORIGIN_ERROR_PATTERN =
  /origin_mismatch|redirect_uri_mismatch|invalid_request|invalid_client|deleted_client|unauthorized_client|access_denied|disallowed_useragent/i
const ORIGIN_HTTP_ERROR_PATTERN = /\bError\s+[45]\d{2}\b/i
const GOOGLE_SIGNIN_MARKER = /accounts\.google\.com|ServiceLogin/i

function validateOriginUrl(origin) {
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return {
      parsed: null,
      error: `OAuth JS origin check failed: invalid origin URL (${origin}).`,
    }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      parsed: null,
      error: `OAuth JS origin check failed: invalid origin URL (${origin}).`,
    }
  }
  return { parsed, error: null }
}

async function checkJsOriginAllowed(clientId, origin, fetchImpl = fetch) {
  const { parsed, error } = validateOriginUrl(origin)
  if (error) return [error]
  const params = new URLSearchParams({
    client_id: clientId,
    origin: parsed.origin,
    redirect_uri: 'postmessage',
    response_type: 'token',
    scope: 'email',
    gsiwebsdk: '3',
  })
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    })
    if (res.status !== 200) {
      return [
        `OAuth JS origin check for ${parsed.origin} returned HTTP ${res.status}.`,
      ]
    }
    if (typeof res.url === 'string' && res.url.trim()) {
      let finalHost = null
      try {
        finalHost = new URL(res.url).hostname
      } catch {
        finalHost = null
      }
      if (finalHost !== 'accounts.google.com') {
        return [
          `OAuth JS origin check for ${parsed.origin} redirected to unexpected host (${res.url}).`,
        ]
      }
    }
    const body = await res.text()
    const match =
      body.match(ORIGIN_ERROR_PATTERN) || body.match(ORIGIN_HTTP_ERROR_PATTERN)
    if (match) {
      return [
        `OAuth JS origin ${parsed.origin} is rejected by client ${clientId} (${match[0].toLowerCase()}).`,
      ]
    }
    if (!GOOGLE_SIGNIN_MARKER.test(body)) {
      return [
        `OAuth JS origin check for ${parsed.origin} returned an unrecognized HTTP 200 response body.`,
      ]
    }
    return []
  } catch (err) {
    return [`OAuth JS origin check for ${parsed.origin} failed: ${err.message}`]
  }
}

function parseArgs(argv) {
  let deployHtmlPath = path.resolve(process.cwd(), 'deploy', 'index.html')
  let expectedClientId = (process.env.OAUTH_CLIENT_ID || '').trim()
  let skipNetwork = false
  const requiredOrigins = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--file' && argv[i + 1]) {
      deployHtmlPath = path.resolve(process.cwd(), argv[++i])
    } else if (arg === '--expected-client-id' && argv[i + 1]) {
      expectedClientId = argv[++i].trim()
    } else if (arg === '--require-origin') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--') || !next.trim()) {
        throw new Error('--require-origin requires a non-empty origin URL.')
      }
      requiredOrigins.push(next.trim())
      i += 1
    } else if (arg === '--skip-network') {
      skipNetwork = true
    }
  }

  return { deployHtmlPath, expectedClientId, skipNetwork, requiredOrigins }
}

async function runCheck({
  deployHtmlPath,
  expectedClientId = '',
  skipNetwork = false,
  requiredOrigins = [],
  readFile = (p) => fs.readFileSync(p, 'utf8'),
  fetchImpl = fetch,
}) {
  const html = readFile(deployHtmlPath)
  const config = extractOAuthConfig(html)
  const { errors, warnings } = validateOAuthConfig(config, expectedClientId)

  for (const origin of requiredOrigins) {
    const { error } = validateOriginUrl(origin)
    if (error) errors.push(error)
  }

  if (!skipNetwork) {
    const urlErrors = await checkBrandingUrls(BRANDING_URLS, fetchImpl)
    errors.push(...urlErrors)
    if (config.clientId && errors.every((e) => !e.includes('invalid origin'))) {
      for (const origin of requiredOrigins) {
        const originErrors = await checkJsOriginAllowed(
          config.clientId,
          origin,
          fetchImpl
        )
        errors.push(...originErrors)
      }
    }
  } else if (requiredOrigins.length > 0) {
    warnings.push(
      '::warning::--skip-network enabled — skipping live OAuth JS origin checks.'
    )
  }

  return {
    exitCode: errors.length > 0 ? 1 : 0,
    errors,
    warnings,
  }
}

async function main(
  argv,
  {
    log = console.log,
    warn = console.warn,
    error = console.error,
    run = runCheck,
  } = {}
) {
  try {
    const { exitCode, errors, warnings } = await run(parseArgs(argv))
    for (const warning of warnings) warn(warning)
    for (const err of errors) error(`ERROR: ${err}`)
    if (exitCode === 0) log('OAuth configuration check passed.')
    return exitCode
  } catch (err) {
    error(`ERROR: ${err.message}`)
    return 1
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}

module.exports = {
  BRANDING_URLS,
  extractOAuthConfig,
  validateOAuthConfig,
  checkBrandingUrls,
  validateOriginUrl,
  checkJsOriginAllowed,
  parseArgs,
  runCheck,
  main,
}
