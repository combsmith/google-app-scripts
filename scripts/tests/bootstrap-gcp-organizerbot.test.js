const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const SCRIPT_PATH = path.resolve(__dirname, '../bootstrap-gcp-organizerbot.sh')

const PROJECT_ID = 'test-organizerbot'
const PROJECT_NUMBER = '987654321098'
const ORG_ID = '123456789012'
const OTHER_ORG_ID = '111111111111'
const BILLING_ACCOUNT = '012345-6789AB-CDEF01'
const EXPECTED_ACCOUNT = 'owner@combsmith.com'
const REPO = 'combsmith/google-app-scripts'
const STATE_BUCKET = `organizerbot-tfstate-${PROJECT_ID}`
const SA_EMAIL = `organizerbot-ci@${PROJECT_ID}.iam.gserviceaccount.com`

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 })
}

function makeFakeTools(tmpDir) {
  const logFile = path.join(tmpDir, 'calls.log')
  const stateDir = path.join(tmpDir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })

  const gcloudShim = `#!/usr/bin/env bash
set -euo pipefail
printf 'gcloud %s\\n' "$*" >> "${logFile}"

case "$*" in
  "auth list --filter=status:ACTIVE --format=value(account)")
    printf '%s\\n' "\${MOCK_ACTIVE_ACCOUNT:-${EXPECTED_ACCOUNT}}"
    ;;
  "organizations list --filter=displayName:combsmith.com --format=value(name)")
    if [[ "\${MOCK_ORG_LIST_FAIL:-0}" == "1" ]]; then
      echo "ERROR: permission denied" >&2
      exit 1
    fi
    if [[ -n "\${MOCK_ORG_ID:-}" ]]; then
      printf 'organizations/%s\\n' "\${MOCK_ORG_ID}"
    fi
    ;;
  "projects describe ${PROJECT_ID}")
    [[ "\${MOCK_PROJECT_EXISTS:-0}" == "1" ]]
    ;;
  "projects describe ${PROJECT_ID} --format=value(parent.type,parent.id)")
    printf '%s\\n' "\${MOCK_PROJECT_PARENT:-}"
    ;;
  "projects describe ${PROJECT_ID} --format=value(projectNumber)")
    printf '%s\\n' "${PROJECT_NUMBER}"
    ;;
  "billing projects describe ${PROJECT_ID} --format=value(billingEnabled)")
    if [[ "\${MOCK_BILLING_DESCRIBE_FAIL:-0}" == "1" ]]; then
      echo "ERROR: billing API failed" >&2
      exit 1
    fi
    printf '%s\\n' "\${MOCK_BILLING_ENABLED:-False}"
    ;;
  "iam service-accounts describe ${SA_EMAIL} --project=${PROJECT_ID}")
    [[ "\${MOCK_SA_EXISTS:-0}" == "1" ]]
    ;;
  "projects add-iam-policy-binding ${PROJECT_ID}"*)
    counter_file="${stateDir}/iam-retry-count"
    count=0
    if [[ -f "\${counter_file}" ]]; then
      count="$(cat "\${counter_file}")"
    fi
    count=$((count + 1))
    printf '%s' "\${count}" > "\${counter_file}"
    if [[ "\${MOCK_IAM_RETRY_FAILS:-0}" -ge "\${count}" ]]; then
      echo "ERROR: INVALID_ARGUMENT: Service account ${SA_EMAIL} does not exist." >&2
      exit 1
    fi
    if [[ "\${MOCK_IAM_NON_RETRY_FAIL:-0}" == "1" ]]; then
      echo "ERROR: PERMISSION_DENIED: missing resourcemanager.projects.setIamPolicy" >&2
      exit 1
    fi
    ;;
  "storage buckets describe gs://${STATE_BUCKET} --project=${PROJECT_ID}")
    [[ "\${MOCK_BUCKET_EXISTS:-0}" == "1" ]]
    ;;
  "storage buckets describe gs://${STATE_BUCKET} --raw --format=value(projectNumber)")
    printf '%s\\n' "\${MOCK_BUCKET_PROJECT_NUMBER:-${PROJECT_NUMBER}}"
    ;;
  "iam workload-identity-pools describe github-actions --project=${PROJECT_ID} --location=global")
    [[ "\${MOCK_POOL_EXISTS:-0}" == "1" ]]
    ;;
  "iam workload-identity-pools providers describe github --project=${PROJECT_ID} --location=global --workload-identity-pool=github-actions")
    [[ "\${MOCK_PROVIDER_EXISTS:-0}" == "1" ]]
    ;;
  "projects create"*|"billing projects link"*|"services enable"*|"iam service-accounts create"*|"storage buckets create"*|"storage buckets update"*|"storage buckets add-iam-policy-binding"*|"iam workload-identity-pools create"*|"iam workload-identity-pools providers create-oidc"*|"iam workload-identity-pools providers update-oidc"*|"iam service-accounts add-iam-policy-binding"*)
    ;;
  *)
    echo "ERROR: unexpected gcloud command: $*" >&2
    exit 1
    ;;
esac
`

  const ghShim = `#!/usr/bin/env bash
set -euo pipefail
printf 'gh %s\\n' "$*" >> "${logFile}"

case "$*" in
  "secret list --repo ${REPO}")
    if [[ "\${MOCK_GH_SECRET_LIST_FAIL:-0}" == "1" ]]; then
      echo "ERROR: gh auth failed" >&2
      exit 1
    fi
    if [[ -n "\${MOCK_GH_SECRETS:-}" ]]; then
      printf '%b' "\${MOCK_GH_SECRETS}"
    fi
    ;;
  "secret set"*|"secret delete"*)
    ;;
  *)
    echo "ERROR: unexpected gh command: $*" >&2
    exit 1
    ;;
esac
`

  writeExecutable(path.join(tmpDir, 'gcloud'), gcloudShim)
  writeExecutable(path.join(tmpDir, 'gh'), ghShim)
  return logFile
}

function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
}

function runScript(tmpDir, args, extraEnv = {}) {
  const result = spawnSync('bash', [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${tmpDir}:${process.env.PATH}`,
      IAM_PROPAGATION_RETRY_DELAY: '0',
      IAM_PROPAGATION_MAX_ATTEMPTS: '3',
      ...extraEnv,
    },
  })
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    calls: readCalls(path.join(tmpDir, 'calls.log')),
  }
}

describe('bootstrap-gcp-organizerbot.sh', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'organizerbot-bootstrap-'))
    makeFakeTools(tmpDir)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('CLI argument handling', () => {
    it('exits 2 when --project-id is missing', () => {
      const res = runScript(tmpDir, [])
      expect(res.status).toBe(2)
      expect(res.stderr).toContain('--project-id is required')
    })

    it('exits 2 on unknown option', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID, '--bogus'])
      expect(res.status).toBe(2)
      expect(res.stderr).toContain('Unknown option: --bogus')
    })

    it('prints usage and exits 0 with --help', () => {
      const res = runScript(tmpDir, ['--help'])
      expect(res.status).toBe(0)
      expect(res.stdout).toContain(
        'Usage: scripts/bootstrap-gcp-organizerbot.sh'
      )
    })
  })

  describe('--dry-run mode', () => {
    it('shows auto-detect or standalone preview without mutating when --org-id and billing are omitted', () => {
      const res = runScript(tmpDir, ['--dry-run', '--project-id', PROJECT_ID])
      expect(res.status).toBe(0)
      expect(res.stdout).toContain(
        'auto-detect combsmith.com, or standalone if none'
      )
      expect(res.stdout).toContain('live run will add --organization=<id>')
      expect(res.stdout).toContain(
        `[dry-run] gcloud projects create ${PROJECT_ID} --name=OrganizerBot`
      )
      expect(res.stdout).toContain('Billing not linked yet; skipping')
      expect(res.stdout).not.toContain(
        '[dry-run] gcloud services enable storage.googleapis.com'
      )
      expect(res.stdout).not.toContain(
        '[dry-run] gh secret set TF_STATE_BUCKET'
      )
      expect(res.stdout).toContain('drive.file')
      expect(res.stdout).toContain('PR #697')
      expect(res.calls).toEqual([])
    })

    it('previews org creation, billing link, GCS bucket, and TF_STATE_BUCKET when both flags are given', () => {
      const res = runScript(tmpDir, [
        '--dry-run',
        '--project-id',
        PROJECT_ID,
        '--org-id',
        ORG_ID,
        '--billing-account',
        BILLING_ACCOUNT,
      ])
      expect(res.status).toBe(0)
      expect(res.stdout).toContain(
        `[dry-run] gcloud projects create ${PROJECT_ID} --organization=${ORG_ID} --name=OrganizerBot`
      )
      expect(res.stdout).toContain(
        `[dry-run] gcloud billing projects link ${PROJECT_ID} --billing-account=${BILLING_ACCOUNT}`
      )
      expect(res.stdout).toContain(
        `[dry-run] gcloud services enable storage.googleapis.com --project=${PROJECT_ID}`
      )
      expect(res.stdout).toContain(
        `[dry-run] gcloud storage buckets create gs://${STATE_BUCKET}`
      )
      expect(res.stdout).toContain('--role=roles/storage.objectAdmin')
      expect(res.stdout).toContain(
        `[dry-run] gh secret set TF_STATE_BUCKET --repo ${REPO} --body ${STATE_BUCKET}`
      )
      expect(res.calls).toEqual([])
    })
  })

  describe('fresh provisioning', () => {
    it('provisions standalone project without billing, retries IAM propagation, and sets 3 secrets', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_IAM_RETRY_FAILS: '1',
      })
      expect(res.status).toBe(0)
      expect(res.stderr).toContain(
        'Waiting for service account IAM propagation'
      )
      expect(res.calls).toContain(
        `gcloud projects create ${PROJECT_ID} --name=OrganizerBot`
      )
      expect(res.calls).toContain(
        `gcloud services enable cloudresourcemanager.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com serviceusage.googleapis.com --project=${PROJECT_ID}`
      )
      expect(
        res.calls.some((c) =>
          c.split(/\s+/).some((token) => token === 'storage.googleapis.com')
        )
      ).toBe(false)
      expect(
        res.calls.filter((c) =>
          c.startsWith(`gcloud projects add-iam-policy-binding ${PROJECT_ID}`)
        )
      ).toHaveLength(3)
      expect(
        res.calls.some(
          (c) =>
            c.includes(
              'workload-identity-pools providers create-oidc github'
            ) &&
            c.includes('attribute.ref=assertion.ref') &&
            c.includes("assertion.ref == 'refs/heads/main'") &&
            c.includes("assertion.event_name != 'pull_request'")
        )
      ).toBe(true)
      expect(
        res.calls.some((c) =>
          c.includes('attribute.repository/combsmith/google-app-scripts')
        )
      ).toBe(true)
      expect(
        res.calls.some((c) =>
          c.includes('attribute.repository/combsmith/organizerbot')
        )
      ).toBe(true)
      expect(res.calls).toContain(
        `gh secret set GCP_PROJECT_ID --repo ${REPO} --body ${PROJECT_ID}`
      )
      expect(res.calls).toContain(
        `gh secret set GCP_WORKLOAD_IDENTITY_PROVIDER --repo ${REPO} --body projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/providers/github`
      )
      expect(res.calls).toContain(
        `gh secret set GCP_SERVICE_ACCOUNT --repo ${REPO} --body ${SA_EMAIL}`
      )
      expect(
        res.calls.some((c) => c.includes('secret set TF_STATE_BUCKET'))
      ).toBe(false)
    })

    it('auto-detects combsmith.com org and provisions GCS state bucket when billing account is supplied', () => {
      const res = runScript(
        tmpDir,
        ['--project-id', PROJECT_ID, '--billing-account', BILLING_ACCOUNT],
        { MOCK_ORG_ID: ORG_ID }
      )
      expect(res.status).toBe(0)
      expect(res.calls).toContain(
        `gcloud projects create ${PROJECT_ID} --organization=${ORG_ID} --name=OrganizerBot`
      )
      expect(res.calls).toContain(
        `gcloud billing projects link ${PROJECT_ID} --billing-account=${BILLING_ACCOUNT}`
      )
      expect(res.calls).toContain(
        `gcloud services enable storage.googleapis.com --project=${PROJECT_ID}`
      )
      expect(res.calls).toContain(
        `gcloud storage buckets create gs://${STATE_BUCKET} --project=${PROJECT_ID} --location=us-central1 --uniform-bucket-level-access`
      )
      expect(res.calls).toContain(
        `gcloud storage buckets update gs://${STATE_BUCKET} --project=${PROJECT_ID} --versioning`
      )
      expect(res.calls).toContain(
        `gcloud storage buckets add-iam-policy-binding gs://${STATE_BUCKET} --member=serviceAccount:${SA_EMAIL} --role=roles/storage.objectAdmin`
      )
      expect(res.calls).toContain(
        `gh secret set TF_STATE_BUCKET --repo ${REPO} --body ${STATE_BUCKET}`
      )
    })
  })

  describe('idempotent reruns and billing state', () => {
    it('reuses existing resources, checks raw bucket owner, splits bucket updates, and updates OIDC condition', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_PROJECT_EXISTS: '1',
        MOCK_BILLING_ENABLED: 'True',
        MOCK_SA_EXISTS: '1',
        MOCK_BUCKET_EXISTS: '1',
        MOCK_BUCKET_PROJECT_NUMBER: PROJECT_NUMBER,
        MOCK_POOL_EXISTS: '1',
        MOCK_PROVIDER_EXISTS: '1',
      })
      expect(res.status).toBe(0)
      expect(
        res.calls.some((c) => c.startsWith('gcloud projects create'))
      ).toBe(false)
      expect(
        res.calls.some((c) =>
          c.startsWith('gcloud iam service-accounts create')
        )
      ).toBe(false)
      expect(
        res.calls.some((c) => c.startsWith('gcloud storage buckets create'))
      ).toBe(false)
      expect(res.calls).toContain(
        `gcloud storage buckets describe gs://${STATE_BUCKET} --raw --format=value(projectNumber)`
      )
      expect(res.calls).toContain(
        `gcloud storage buckets update gs://${STATE_BUCKET} --project=${PROJECT_ID} --uniform-bucket-level-access`
      )
      expect(res.calls).toContain(
        `gcloud storage buckets update gs://${STATE_BUCKET} --project=${PROJECT_ID} --versioning`
      )
      expect(
        res.calls.some(
          (c) =>
            c.includes(
              'workload-identity-pools providers update-oidc github'
            ) &&
            c.includes('--attribute-mapping=') &&
            c.includes('attribute.ref=assertion.ref') &&
            c.includes('--attribute-condition=') &&
            c.includes("assertion.repository_owner == 'combsmith'") &&
            c.includes("assertion.ref == 'refs/heads/main'") &&
            c.includes("assertion.event_name != 'pull_request'")
        )
      ).toBe(true)
      expect(res.calls).toContain(
        `gh secret set TF_STATE_BUCKET --repo ${REPO} --body ${STATE_BUCKET}`
      )
    })

    it('deletes stale TF_STATE_BUCKET secret when billing is disabled on rerun', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_PROJECT_EXISTS: '1',
        MOCK_BILLING_ENABLED: 'False',
        MOCK_GH_SECRETS:
          'GCP_PROJECT_ID\t2026-12-24\nTF_STATE_BUCKET\t2026-12-24\n',
      })
      expect(res.status).toBe(0)
      expect(res.stdout).toContain('removing stale TF_STATE_BUCKET')
      expect(res.calls).toContain(
        `gh secret delete TF_STATE_BUCKET --repo ${REPO}`
      )
    })

    it('fails closed when billing status lookup errors', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_PROJECT_EXISTS: '1',
        MOCK_BILLING_DESCRIBE_FAIL: '1',
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain('failed to query billing status')
    })

    it('fails immediately on non-propagation IAM error without retrying', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_IAM_NON_RETRY_FAIL: '1',
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain('PERMISSION_DENIED')
      expect(
        res.calls.filter((c) =>
          c.startsWith(`gcloud projects add-iam-policy-binding ${PROJECT_ID}`)
        )
      ).toHaveLength(1)
    })
  })

  describe('safety and ownership guards', () => {
    it('fails closed when gcloud organizations list errors', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_ORG_LIST_FAIL: '1',
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain('failed to query GCP organizations')
    })

    it('rejects wrong active gcloud account unless --allow-any-account is set', () => {
      const denied = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_ACTIVE_ACCOUNT: 'wrong@example.com',
      })
      expect(denied.status).toBe(1)
      expect(denied.stderr).toContain("expected 'owner@combsmith.com'")

      const allowed = runScript(
        tmpDir,
        ['--project-id', PROJECT_ID, '--allow-any-account'],
        { MOCK_ACTIVE_ACCOUNT: 'wrong@example.com' }
      )
      expect(allowed.status).toBe(0)
    })

    it('rejects existing project parent mismatches for standalone and org modes', () => {
      const orgOnStandalone = runScript(
        tmpDir,
        ['--project-id', PROJECT_ID, '--org-id', ORG_ID],
        { MOCK_PROJECT_EXISTS: '1', MOCK_PROJECT_PARENT: '' }
      )
      expect(orgOnStandalone.status).toBe(1)
      expect(orgOnStandalone.stderr).toContain(
        `expected 'organization:${ORG_ID}'`
      )

      const wrongOrg = runScript(
        tmpDir,
        ['--project-id', PROJECT_ID, '--org-id', ORG_ID],
        {
          MOCK_PROJECT_EXISTS: '1',
          MOCK_PROJECT_PARENT: `organization\t${OTHER_ORG_ID}`,
        }
      )
      expect(wrongOrg.status).toBe(1)
      expect(wrongOrg.stderr).toContain(`organization:${OTHER_ORG_ID}`)

      const standaloneOnOrg = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_PROJECT_EXISTS: '1',
        MOCK_PROJECT_PARENT: `organization\t${ORG_ID}`,
      })
      expect(standaloneOnOrg.status).toBe(1)
      expect(standaloneOnOrg.stderr).toContain('expected standalone')
    })

    it('rejects existing GCS state bucket owned by another project without modifying it', () => {
      const res = runScript(tmpDir, ['--project-id', PROJECT_ID], {
        MOCK_PROJECT_EXISTS: '1',
        MOCK_BILLING_ENABLED: 'True',
        MOCK_BUCKET_EXISTS: '1',
        MOCK_BUCKET_PROJECT_NUMBER: '555555555555',
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain('belongs to project 555555555555')
      expect(
        res.calls.some((c) => c.startsWith('gcloud storage buckets update'))
      ).toBe(false)
      expect(
        res.calls.some((c) =>
          c.startsWith('gcloud storage buckets add-iam-policy-binding')
        )
      ).toBe(false)
    })
  })
})
