const fs = require('fs')
const path = require('path')

// Regression guard for #717: the push-protection standard
// (combsmith/.github standards/push-protection.md#required-repo-level-settings)
// requires these security_and_analysis settings to be enabled. They are
// declared as code in .github/settings.yml (probot/settings) and applied by
// scripts/apply-repo-settings.sh; both must stay in sync with the standard.

const repoRoot = path.join(__dirname, '..', '..')
const settingsPath = path.join(repoRoot, '.github', 'settings.yml')
const applyScriptPath = path.join(repoRoot, 'scripts', 'apply-repo-settings.sh')

const REQUIRED_SETTINGS = [
  'secret_scanning',
  'secret_scanning_push_protection',
  'secret_scanning_ai_detection',
  'secret_scanning_non_provider_patterns',
  'dependabot_security_updates',
]

// Parses the `security_and_analysis:` block of settings.yml into a
// { settingName: status } map. The block is a simple two-level mapping
// (`<name>:` followed by an indented `status: <value>`).
function parseSecurityAndAnalysis(yaml) {
  const lines = yaml.split(/\r?\n/)
  const start = lines.findIndex((l) =>
    /^\s*security_and_analysis:\s*(?:#.*)?$/.test(l)
  )
  if (start === -1) {
    throw new Error('security_and_analysis block not found in settings.yml')
  }
  const blockIndent = lines[start].match(/^\s*/)[0].length
  const result = {}
  let current = null
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(#.*)?$/.test(line)) continue
    const indent = line.match(/^\s*/)[0].length
    if (indent <= blockIndent) break
    const status = /^\s*status:\s*['"]?([A-Za-z_]+)['"]?\s*(?:#.*)?$/.exec(line)
    if (status && current) {
      result[current] = status[1]
      continue
    }
    const key = /^\s*['"]?([A-Za-z0-9_]+)['"]?:\s*(?:#.*)?$/.exec(line)
    if (key) current = key[1]
  }
  return result
}

describe('.github/settings.yml security_and_analysis (#717)', () => {
  const settings = parseSecurityAndAnalysis(
    fs.readFileSync(settingsPath, 'utf8')
  )

  it.each(REQUIRED_SETTINGS)('declares %s as enabled', (name) => {
    expect(settings[name]).toBe('enabled')
  })
})

describe('scripts/apply-repo-settings.sh security_and_analysis (#717)', () => {
  const script = fs.readFileSync(applyScriptPath, 'utf8')

  it.each(REQUIRED_SETTINGS)('requests %s as enabled', (name) => {
    const re = new RegExp(
      `"${name}"\\s*:\\s*\\{\\s*"status"\\s*:\\s*"enabled"\\s*\\}`
    )
    expect(script).toMatch(re)
  })
})
