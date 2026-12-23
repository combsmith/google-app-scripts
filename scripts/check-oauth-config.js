#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')

const BRANDING_URLS = [
  'https://combsmith.com/organizerbot/',
  'https://combsmith.com/organizerbot/privacy',
]

const CLIENT_ID_PATTERN = /^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i

function extractOAuthConfig(html) {
  const clientMatch = html.match(
    /const\s+OAUTH_CLIENT_ID\s*=\s*['"]([^'"]+)['"]/
  )
  const pickerDerived =
    /const\s+PICKER_APP_ID\s*=\s*OAUTH_CLIENT_ID\.split\(['"]-['"]\)\[0\]/.test(
      html
    )
  const pickerLiteralMatch = html.match(
    /const\s+PICKER_APP_ID\s*=\s*['"](\d+)['"]/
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

function parseArgs(argv) {
  let deployHtmlPath = path.resolve(process.cwd(), 'deploy', 'index.html')
  let expectedClientId = (process.env.OAUTH_CLIENT_ID || '').trim()
  let skipNetwork = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--file' && argv[i + 1]) {
      deployHtmlPath = path.resolve(process.cwd(), argv[++i])
    } else if (arg === '--expected-client-id' && argv[i + 1]) {
      expectedClientId = argv[++i].trim()
    } else if (arg === '--skip-network') {
      skipNetwork = true
    }
  }

  return { deployHtmlPath, expectedClientId, skipNetwork }
}

async function runCheck({
  deployHtmlPath,
  expectedClientId = '',
  skipNetwork = false,
  readFile = (p) => fs.readFileSync(p, 'utf8'),
  fetchImpl = fetch,
}) {
  const html = readFile(deployHtmlPath)
  const config = extractOAuthConfig(html)
  const { errors, warnings } = validateOAuthConfig(config, expectedClientId)

  if (!skipNetwork) {
    const urlErrors = await checkBrandingUrls(BRANDING_URLS, fetchImpl)
    errors.push(...urlErrors)
  }

  return {
    exitCode: errors.length > 0 ? 1 : 0,
    errors,
    warnings,
  }
}

/* istanbul ignore next */
if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2))
  runCheck(opts)
    .then(({ exitCode, errors, warnings }) => {
      for (const warning of warnings) console.warn(warning)
      for (const error of errors) console.error(`ERROR: ${error}`)
      if (exitCode === 0) {
        console.log('OAuth configuration check passed.')
      }
      process.exit(exitCode)
    })
    .catch((err) => {
      console.error(`ERROR: ${err.message}`)
      process.exit(1)
    })
}

module.exports = {
  BRANDING_URLS,
  extractOAuthConfig,
  validateOAuthConfig,
  checkBrandingUrls,
  parseArgs,
  runCheck,
}
