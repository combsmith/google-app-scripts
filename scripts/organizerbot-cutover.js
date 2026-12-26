#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const {
  BRANDING_URLS,
  extractOAuthConfig,
  validateOAuthConfig,
  checkJsOriginAllowed,
} = require('./check-oauth-config')

const ORG = 'combsmith'
const OLD_REPO = 'google-app-scripts'
const NEW_REPO = 'organizerbot'
const OLD_SONAR_KEY = `${ORG}_${OLD_REPO}`
const NEW_SONAR_KEY = `${ORG}_${NEW_REPO}`
const LEGACY_PROJECT_PREFIX = '873060687431-'
const PAGES_CNAME = 'organizerbot.combsmith.com'
const TARGET_HOMEPAGE = `https://${PAGES_CNAME}/deploy/`
const TARGET_DESCRIPTION =
  'OrganizerBot — free automations for Gmail™, Google Calendar™ and Google Drive™ that run entirely in your own Google account'
const REQUIRED_ORIGINS = [`https://${PAGES_CNAME}`, `https://${ORG}.github.io`]
const REQUIRED_MERGED_PRS = [697, 699]

function parseArgs(argv) {
  let execute = false
  let deployHtmlPath = path.resolve(process.cwd(), 'deploy', 'index.html')

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--execute') {
      execute = true
    } else if (arg === '--dry-run') {
      execute = false
    } else if (arg === '--file') {
      if (i + 1 >= argv.length || !argv[i + 1].trim()) {
        throw new Error('--file requires a non-empty path.')
      }
      deployHtmlPath = path.resolve(process.cwd(), argv[++i])
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { execute, deployHtmlPath }
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  }
}

function sonarHeaders(token) {
  const basic = Buffer.from(`${token}:`).toString('base64')
  return {
    Authorization: `Basic ${basic}`,
  }
}

async function resolveActiveRepo(ghToken, fetchImpl) {
  const headers = githubHeaders(ghToken)
  for (const name of [NEW_REPO, OLD_REPO]) {
    const res = await fetchImpl(`https://api.github.com/repos/${ORG}/${name}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    })
    if (res.status === 200) {
      const data = await res.json()
      return { name: data.name || name, data }
    }
    if (res.status !== 404) {
      throw new Error(
        `GitHub repo lookup for ${ORG}/${name} returned HTTP ${res.status}.`
      )
    }
  }
  throw new Error(
    `Neither ${ORG}/${NEW_REPO} nor ${ORG}/${OLD_REPO} could be resolved.`
  )
}

async function checkSonarProject(key, token, fetchImpl) {
  const url = `https://sonarcloud.io/api/components/show?component=${encodeURIComponent(key)}`
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: sonarHeaders(token),
    signal: AbortSignal.timeout(10000),
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error(`SonarCloud authentication failed (HTTP ${res.status}).`)
  }
  if (res.status === 200) return true
  if (res.status === 404) return false
  throw new Error(`SonarCloud lookup for ${key} returned HTTP ${res.status}.`)
}

async function getPagesConfig(repoName, ghHdrs, fetchImpl) {
  const res = await fetchImpl(
    `https://api.github.com/repos/${ORG}/${repoName}/pages`,
    {
      method: 'GET',
      headers: ghHdrs,
      signal: AbortSignal.timeout(10000),
    }
  )
  if (res.status !== 200) {
    throw new Error(
      `GitHub Pages GET on ${ORG}/${repoName} returned HTTP ${res.status}.`
    )
  }
  return res.json()
}

async function runPreflight({
  deployHtmlPath,
  env,
  fetchImpl,
  readFile,
  log,
  warn = console.warn,
}) {
  const errors = []
  const ghToken = (env.GH_ADMIN_TOKEN || env.GITHUB_TOKEN || '').trim()
  const sonarToken = (env.SONAR_TOKEN || '').trim()
  const expectedClientId = (env.OAUTH_CLIENT_ID || '').trim()

  // 1. Branding URLs HTTP 200
  for (const url of BRANDING_URLS) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
      })
      if (res.status !== 200) {
        errors.push(`Branding URL ${url} returned HTTP ${res.status}.`)
      } else {
        log(`[preflight] OK branding URL: ${url} (HTTP 200)`)
      }
    } catch (err) {
      errors.push(`Branding URL ${url} check failed: ${err.message}`)
    }
  }

  // 2. OAuth Client ID format, non-legacy, env match, and live JS origin check
  let html = ''
  let readSucceeded = false
  try {
    html = readFile(deployHtmlPath)
    readSucceeded = true
  } catch (err) {
    errors.push(
      `Failed to read deploy HTML file at ${deployHtmlPath}: ${err.message}`
    )
  }
  const oauthConfig = readSucceeded
    ? extractOAuthConfig(html)
    : { clientId: null, pickerAppIdDerived: false, pickerAppIdLiteral: null }
  const validation = readSucceeded
    ? validateOAuthConfig(oauthConfig, expectedClientId)
    : { errors: [], warnings: [] }
  for (const w of validation.warnings) warn(w)
  errors.push(...validation.errors)
  if (!expectedClientId) {
    errors.push('OAUTH_CLIENT_ID environment variable is required.')
  }
  const isLegacyClient =
    Boolean(oauthConfig.clientId) &&
    oauthConfig.clientId.startsWith(LEGACY_PROJECT_PREFIX)
  if (isLegacyClient) {
    errors.push(
      `OAUTH_CLIENT_ID (${oauthConfig.clientId}) still points to the legacy project (${LEGACY_PROJECT_PREFIX}*).`
    )
  }
  if (
    validation.errors.length === 0 &&
    Boolean(expectedClientId) &&
    Boolean(oauthConfig.clientId) &&
    !isLegacyClient
  ) {
    log(`[preflight] OK OAuth client ID: ${oauthConfig.clientId}`)
    for (const origin of REQUIRED_ORIGINS) {
      const originErrors = await checkJsOriginAllowed(
        oauthConfig.clientId,
        origin,
        fetchImpl
      )
      if (originErrors.length > 0) {
        errors.push(...originErrors)
      } else {
        log(`[preflight] OK OAuth JS origin accepted: ${origin}`)
      }
    }
  }

  // 3. GitHub repo resolution, admin permission, & prerequisite PRs merged
  let activeRepo = null
  if (!ghToken) {
    errors.push('GH_ADMIN_TOKEN (or GITHUB_TOKEN) is required.')
  } else {
    try {
      activeRepo = await resolveActiveRepo(ghToken, fetchImpl)
      log(`[preflight] OK active GitHub repo: ${ORG}/${activeRepo.name}`)
      if (activeRepo.data.permissions?.admin !== true) {
        errors.push(
          `GH_ADMIN_TOKEN lacks admin permission on ${ORG}/${activeRepo.name} (required for Pages CNAME and repo rename).`
        )
      }
      const headers = githubHeaders(ghToken)
      for (const prNumber of REQUIRED_MERGED_PRS) {
        const res = await fetchImpl(
          `https://api.github.com/repos/${ORG}/${activeRepo.name}/pulls/${prNumber}`,
          {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(10000),
          }
        )
        if (res.status !== 200) {
          errors.push(
            `Prerequisite PR #${prNumber} lookup returned HTTP ${res.status}.`
          )
          continue
        }
        const pr = await res.json()
        if (pr.merged !== true) {
          errors.push(`Prerequisite PR #${prNumber} is not merged yet.`)
        } else {
          log(`[preflight] OK prerequisite PR #${prNumber} is merged`)
        }
      }
    } catch (err) {
      errors.push(err.message)
    }
  }

  // 4. SonarCloud token auth & project presence (fail closed on collision)
  let sonarState = { oldExists: false, newExists: false }
  if (!sonarToken) {
    errors.push('SONAR_TOKEN is required.')
  } else {
    try {
      const newExists = await checkSonarProject(
        NEW_SONAR_KEY,
        sonarToken,
        fetchImpl
      )
      const oldExists = await checkSonarProject(
        OLD_SONAR_KEY,
        sonarToken,
        fetchImpl
      )
      sonarState = { oldExists, newExists }
      if (!oldExists && !newExists) {
        errors.push(
          `Neither SonarCloud project ${OLD_SONAR_KEY} nor ${NEW_SONAR_KEY} was found.`
        )
      } else if (oldExists && newExists) {
        errors.push(
          `Both SonarCloud projects ${OLD_SONAR_KEY} and ${NEW_SONAR_KEY} exist; resolve collision before cutover.`
        )
      } else {
        log(
          `[preflight] OK SonarCloud state: ${OLD_SONAR_KEY}=${oldExists}, ${NEW_SONAR_KEY}=${newExists}`
        )
      }
    } catch (err) {
      errors.push(err.message)
    }
  }

  return {
    errors,
    warnings: validation.warnings,
    ghToken,
    sonarToken,
    activeRepo,
    sonarState,
  }
}

async function runCutover({
  execute = false,
  deployHtmlPath = path.resolve(process.cwd(), 'deploy', 'index.html'),
  env = process.env,
  fetchImpl = fetch,
  readFile = (p) => fs.readFileSync(p, 'utf8'),
  log = console.log,
  warn = console.warn,
} = {}) {
  const preflight = await runPreflight({
    deployHtmlPath,
    env,
    fetchImpl,
    readFile,
    log,
    warn,
  })
  if (preflight.errors.length > 0) {
    return {
      exitCode: 1,
      errors: preflight.errors,
      warnings: preflight.warnings,
      actions: [],
    }
  }

  const { ghToken, sonarToken, activeRepo, sonarState } = preflight
  const actions = []
  const warnings = [...preflight.warnings]
  const ghHdrs = githubHeaders(ghToken)

  let currentPages
  try {
    currentPages = await getPagesConfig(activeRepo.name, ghHdrs, fetchImpl)
  } catch (err) {
    return {
      exitCode: 1,
      errors: [err.message],
      warnings,
      actions,
    }
  }

  const needsSonarRename = sonarState.oldExists && !sonarState.newExists
  const needsCnameUpdate = currentPages.cname !== PAGES_CNAME
  const needsHttpsUpdate = currentPages.https_enforced !== true
  const needsRepoUpdate =
    activeRepo.name !== NEW_REPO ||
    activeRepo.data.homepage !== TARGET_HOMEPAGE ||
    activeRepo.data.description !== TARGET_DESCRIPTION

  if (!execute) {
    log('[dry-run] Preflight passed. Planned mutations (none executed):')
    if (needsSonarRename) {
      const msg = `Rename SonarCloud project key ${OLD_SONAR_KEY} -> ${NEW_SONAR_KEY}`
      actions.push(msg)
      log(`  - ${msg}`)
    } else {
      log(`  - Skip SonarCloud rename (${NEW_SONAR_KEY} already exists)`)
    }
    if (needsCnameUpdate || needsHttpsUpdate) {
      const pagesMsg = `Configure GitHub Pages CNAME ${PAGES_CNAME} on ${ORG}/${activeRepo.name} (and enable https_enforced when TLS is ready)`
      actions.push(pagesMsg)
      log(`  - ${pagesMsg}`)
    } else {
      log(
        `  - Skip GitHub Pages update (${PAGES_CNAME} and https_enforced=true already configured)`
      )
    }
    if (needsRepoUpdate) {
      const repoMsg = `PATCH ${ORG}/${activeRepo.name} -> name=${NEW_REPO}, homepage=${TARGET_HOMEPAGE}`
      actions.push(repoMsg)
      log(`  - ${repoMsg}`)
    } else {
      log(`  - Skip GitHub repo rename/metadata (already up to date)`)
    }
    return { exitCode: 0, errors: [], warnings, actions }
  }

  // 1. SonarCloud project key migration (idempotent)
  if (needsSonarRename) {
    const res = await fetchImpl(
      'https://sonarcloud.io/api/projects/update_key',
      {
        method: 'POST',
        headers: {
          ...sonarHeaders(sonarToken),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `from=${encodeURIComponent(OLD_SONAR_KEY)}&to=${encodeURIComponent(NEW_SONAR_KEY)}`,
        signal: AbortSignal.timeout(15000),
      }
    )
    if (res.status < 200 || res.status >= 300) {
      return {
        exitCode: 1,
        errors: [
          `SonarCloud update_key returned HTTP ${res.status} (${OLD_SONAR_KEY} -> ${NEW_SONAR_KEY}).`,
        ],
        warnings,
        actions,
      }
    }
    const verified = await checkSonarProject(
      NEW_SONAR_KEY,
      sonarToken,
      fetchImpl
    )
    if (!verified) {
      return {
        exitCode: 1,
        errors: [
          `SonarCloud key update succeeded but ${NEW_SONAR_KEY} could not be verified.`,
        ],
        warnings,
        actions,
      }
    }
    actions.push(`Renamed SonarCloud key ${OLD_SONAR_KEY} -> ${NEW_SONAR_KEY}`)
    log(`[execute] Renamed SonarCloud key ${OLD_SONAR_KEY} -> ${NEW_SONAR_KEY}`)
  } else {
    log(`[execute] Skip SonarCloud rename (${NEW_SONAR_KEY} already exists)`)
  }

  // 2. GitHub Pages custom domain (must run before repo rename)
  const pagesUrl = `https://api.github.com/repos/${ORG}/${activeRepo.name}/pages`
  if (needsCnameUpdate) {
    const cnameRes = await fetchImpl(pagesUrl, {
      method: 'PUT',
      headers: ghHdrs,
      body: JSON.stringify({
        cname: PAGES_CNAME,
        source: currentPages.source || { branch: 'main', path: '/' },
      }),
      signal: AbortSignal.timeout(15000),
    })
    if (cnameRes.status < 200 || cnameRes.status >= 300) {
      return {
        exitCode: 1,
        errors: [
          `GitHub Pages CNAME update on ${ORG}/${activeRepo.name} returned HTTP ${cnameRes.status}.`,
        ],
        warnings,
        actions,
      }
    }
    actions.push(`Set GitHub Pages CNAME to ${PAGES_CNAME}`)
    log(`[execute] Set GitHub Pages CNAME to ${PAGES_CNAME}`)
  } else {
    log(`[execute] Skip GitHub Pages CNAME (already ${PAGES_CNAME})`)
  }

  if (needsHttpsUpdate) {
    const httpsRes = await fetchImpl(pagesUrl, {
      method: 'PUT',
      headers: ghHdrs,
      body: JSON.stringify({
        cname: PAGES_CNAME,
        https_enforced: true,
        source: currentPages.source || { branch: 'main', path: '/' },
      }),
      signal: AbortSignal.timeout(15000),
    })
    if (httpsRes.status === 400 || httpsRes.status === 422) {
      const msg = `Pages https_enforced returned HTTP ${httpsRes.status} (TLS certificate likely still provisioning); enable https_enforced once cert is ready.`
      warnings.push(msg)
      warn(`::warning::${msg}`)
    } else if (httpsRes.status < 200 || httpsRes.status >= 300) {
      return {
        exitCode: 1,
        errors: [
          `GitHub Pages https_enforced update returned HTTP ${httpsRes.status}.`,
        ],
        warnings,
        actions,
      }
    } else {
      actions.push('Enabled GitHub Pages https_enforced=true')
      log('[execute] Enabled GitHub Pages https_enforced=true')
    }
  } else {
    log('[execute] Skip GitHub Pages https_enforced (already true)')
  }

  // 3. GitHub repo rename & metadata update
  if (needsRepoUpdate) {
    const patchRes = await fetchImpl(
      `https://api.github.com/repos/${ORG}/${activeRepo.name}`,
      {
        method: 'PATCH',
        headers: ghHdrs,
        body: JSON.stringify({
          name: NEW_REPO,
          homepage: TARGET_HOMEPAGE,
          description: TARGET_DESCRIPTION,
        }),
        signal: AbortSignal.timeout(15000),
      }
    )
    if (patchRes.status < 200 || patchRes.status >= 300) {
      return {
        exitCode: 1,
        errors: [
          `GitHub repository PATCH on ${ORG}/${activeRepo.name} returned HTTP ${patchRes.status}.`,
        ],
        warnings,
        actions,
      }
    }
    actions.push(`Updated repo ${ORG}/${NEW_REPO} name/homepage/description`)
    log(`[execute] Updated repo ${ORG}/${NEW_REPO} name/homepage/description`)
  } else {
    log('[execute] Skip GitHub repo rename/metadata (already up to date)')
  }

  // 4. Post-cutover verification
  const verifyRes = await fetchImpl(
    `https://api.github.com/repos/${ORG}/${NEW_REPO}`,
    {
      method: 'GET',
      headers: ghHdrs,
      signal: AbortSignal.timeout(10000),
    }
  )
  if (verifyRes.status !== 200) {
    return {
      exitCode: 1,
      errors: [
        `Post-cutover verification GET ${ORG}/${NEW_REPO} returned HTTP ${verifyRes.status}.`,
      ],
      warnings,
      actions,
    }
  }
  const verifiedRepo = await verifyRes.json()
  if (
    verifiedRepo.full_name !== `${ORG}/${NEW_REPO}` ||
    verifiedRepo.homepage !== TARGET_HOMEPAGE ||
    verifiedRepo.description !== TARGET_DESCRIPTION
  ) {
    return {
      exitCode: 1,
      errors: [
        `Post-cutover verification mismatch: full_name=${verifiedRepo.full_name}, homepage=${verifiedRepo.homepage}, description=${verifiedRepo.description}.`,
      ],
      warnings,
      actions,
    }
  }
  let verifiedPages
  try {
    verifiedPages = await getPagesConfig(NEW_REPO, ghHdrs, fetchImpl)
  } catch (err) {
    return {
      exitCode: 1,
      errors: [err.message],
      warnings,
      actions,
    }
  }
  if (verifiedPages.cname !== PAGES_CNAME) {
    return {
      exitCode: 1,
      errors: [
        `Post-cutover Pages verification mismatch: cname=${verifiedPages.cname}.`,
      ],
      warnings,
      actions,
    }
  }
  log(`[execute] Verified ${ORG}/${NEW_REPO} (${TARGET_HOMEPAGE})`)

  return { exitCode: 0, errors: [], warnings, actions }
}

async function main(
  argv,
  {
    log = console.log,
    warn = console.warn,
    error = console.error,
    run = runCutover,
  } = {}
) {
  try {
    const args = parseArgs(argv)
    const result = await run({ ...args, log, warn })
    if (result.warnings && result.warnings.length > 0 && run !== runCutover) {
      for (const warning of result.warnings) warn(`WARNING: ${warning}`)
    }
    for (const err of result.errors) error(`ERROR: ${err}`)
    return result.exitCode
  } catch (err) {
    error(`ERROR: ${err.message}`)
    return 1
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}

module.exports = {
  PAGES_CNAME,
  TARGET_HOMEPAGE,
  TARGET_DESCRIPTION,
  OLD_SONAR_KEY,
  NEW_SONAR_KEY,
  REQUIRED_ORIGINS,
  REQUIRED_MERGED_PRS,
  parseArgs,
  resolveActiveRepo,
  checkSonarProject,
  getPagesConfig,
  runPreflight,
  runCutover,
  main,
}
