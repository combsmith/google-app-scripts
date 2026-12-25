#!/usr/bin/env bash
set -euo pipefail

# One-time bootstrap script for the OrganizerBot Google Cloud project under
# owner@combsmith.com (standalone account or combsmith.com organization).
#
# Creates (idempotently):
#   - GCP project (standalone if no org exists, or under --org-id / combsmith.com)
#   - Free bootstrap APIs (cloudresourcemanager, iam, iamcredentials, sts, serviceusage)
#   - organizerbot-ci service account with least-privilege IAM roles
#   - If billing is linked: enables storage.googleapis.com, creates GCS state bucket
#     (uniform access + versioning), grants roles/storage.objectAdmin, and sets TF_STATE_BUCKET
#   - github-actions WIF pool + GitHub OIDC provider permitting BOTH
#     combsmith/google-app-scripts and combsmith/organizerbot (rename-safe)
#   - GitHub Actions secrets: GCP_PROJECT_ID, GCP_WORKLOAD_IDENTITY_PROVIDER,
#     GCP_SERVICE_ACCOUNT (and TF_STATE_BUCKET when billing is linked)

PROJECT_ID=""
ORG_ID=""
BILLING_ACCOUNT=""
REPO=""
STATE_BUCKET=""
REGION="us-central1"
DRY_RUN="false"
ALLOW_ANY_ACCOUNT="false"
EXPECTED_ACCOUNT="owner@combsmith.com"
IAM_PROPAGATION_MAX_ATTEMPTS="${IAM_PROPAGATION_MAX_ATTEMPTS:-6}"
IAM_PROPAGATION_RETRY_DELAY="${IAM_PROPAGATION_RETRY_DELAY:-5}"

usage() {
  cat <<'EOF'
Usage: scripts/bootstrap-gcp-organizerbot.sh --project-id <id> [options]

Options:
  --project-id <id>         Target GCP project ID (required)
  --org-id <id>             Optional GCP organization ID (auto-detected for combsmith.com if present; standalone if none)
  --billing-account <id>    Optional billing account ID to link to the project
  --repo <owner/name>       GitHub repo to store secrets on (auto-detected: tries organizerbot first, then google-app-scripts)
  --state-bucket <name>     GCS bucket for Terraform state (default: organizerbot-tfstate-<project-id>)
  --region <region>         GCS bucket region (default: us-central1)
  --dry-run                 Print commands without executing any mutations
  --allow-any-account       Skip owner@combsmith.com active account check
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-id)
      PROJECT_ID="${2:-}"
      shift 2
      ;;
    --org-id)
      ORG_ID="${2:-}"
      shift 2
      ;;
    --billing-account)
      BILLING_ACCOUNT="${2:-}"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --state-bucket)
      STATE_BUCKET="${2:-}"
      shift 2
      ;;
    --region)
      REGION="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --allow-any-account)
      ALLOW_ANY_ACCOUNT="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${PROJECT_ID}" ]]; then
  echo "Error: --project-id is required." >&2
  usage >&2
  exit 2
fi

if [[ -z "${REPO}" ]]; then
  # Auto-detect which repository exists. Try organizerbot first (post-rename),
  # then fall back to google-app-scripts (pre-rename) for cutover safety.
  # Skip detection in dry-run since it's informational only.
  REPO="combsmith/organizerbot"
  if [[ "${DRY_RUN}" != "true" ]] && command -v gh >/dev/null 2>&1; then
    if gh repo view combsmith/organizerbot >/dev/null 2>&1; then
      REPO="combsmith/organizerbot"
      echo "Auto-detected: ${REPO}" >&2
    elif gh repo view combsmith/google-app-scripts >/dev/null 2>&1; then
      REPO="combsmith/google-app-scripts"
      echo "Auto-detected: ${REPO}" >&2
    fi
  fi
fi

if [[ -z "${STATE_BUCKET}" ]]; then
  STATE_BUCKET="organizerbot-tfstate-${PROJECT_ID}"
fi

SA_NAME="organizerbot-ci"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
WIF_POOL="github-actions"
WIF_PROVIDER="github"
# Pull-request OIDC tokens and non-main branch tokens must never impersonate
# the state-writing CI service account.
WIF_ATTRIBUTE_MAPPING="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.ref=assertion.ref"
WIF_CONDITION="assertion.repository_owner == 'combsmith' && (assertion.repository == 'combsmith/google-app-scripts' || assertion.repository == 'combsmith/organizerbot') && assertion.ref == 'refs/heads/main' && assertion.event_name != 'pull_request'"

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

grant_project_role() {
  local role="$1"
  if [[ "${DRY_RUN}" == "true" ]]; then
    run_cmd gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
      --member="serviceAccount:${SA_EMAIL}" \
      --role="${role}"
    return 0
  fi

  local attempt=1
  local err_file
  err_file="$(mktemp)"
  while true; do
    if gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
      --member="serviceAccount:${SA_EMAIL}" \
      --role="${role}" 2>"${err_file}"; then
      rm -f "${err_file}"
      return 0
    fi
    if grep -q "does not exist" "${err_file}" && (( attempt < IAM_PROPAGATION_MAX_ATTEMPTS )); then
      echo "    Waiting for service account IAM propagation (attempt ${attempt}/${IAM_PROPAGATION_MAX_ATTEMPTS})..." >&2
      attempt=$((attempt + 1))
      sleep "${IAM_PROPAGATION_RETRY_DELAY}"
      continue
    fi
    cat "${err_file}" >&2
    rm -f "${err_file}"
    return 1
  done
}

if [[ "${DRY_RUN}" != "true" ]]; then
  for bin in gcloud gh; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      echo "Error: required command '${bin}' not found in PATH." >&2
      exit 1
    fi
  done

  if [[ "${ALLOW_ANY_ACCOUNT}" != "true" ]]; then
    ACTIVE_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' | head -n1)"
    if [[ "${ACTIVE_ACCOUNT}" != "${EXPECTED_ACCOUNT}" ]]; then
      echo "Error: active gcloud account is '${ACTIVE_ACCOUNT:-none}', expected '${EXPECTED_ACCOUNT}'." >&2
      echo "Run 'gcloud auth login ${EXPECTED_ACCOUNT}' or pass --allow-any-account." >&2
      exit 1
    fi
  fi

  if [[ -z "${ORG_ID}" ]]; then
    if ! ORG_OUTPUT="$(gcloud organizations list --filter='displayName:combsmith.com' --format='value(name)')"; then
      echo "Error: failed to query GCP organizations. Fix gcloud permissions or pass --org-id <id>." >&2
      exit 1
    fi
    ORG_ID="$(printf '%s\n' "${ORG_OUTPUT}" | sed -n '1p' | sed 's|organizations/||')"
  fi
fi

if [[ -n "${ORG_ID}" ]]; then
  echo "==> Project: ${PROJECT_ID} (org: ${ORG_ID})"
elif [[ "${DRY_RUN}" == "true" ]]; then
  echo "==> Project: ${PROJECT_ID} (org: auto-detect combsmith.com, or standalone if none)"
else
  echo "==> Project: ${PROJECT_ID} (standalone account — no organization)"
fi

if [[ "${DRY_RUN}" == "true" ]] || ! gcloud projects describe "${PROJECT_ID}" >/dev/null 2>&1; then
  if [[ -n "${ORG_ID}" ]]; then
    run_cmd gcloud projects create "${PROJECT_ID}" \
      --organization="${ORG_ID}" \
      --name="OrganizerBot"
  else
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "    (live run will add --organization=<id> if a combsmith.com org is detected)"
    fi
    run_cmd gcloud projects create "${PROJECT_ID}" \
      --name="OrganizerBot"
  fi
else
  PROJECT_PARENT="$(gcloud projects describe "${PROJECT_ID}" --format='value(parent.type,parent.id)' | tr '\t' ':')"
  if [[ -n "${ORG_ID}" ]]; then
    if [[ "${PROJECT_PARENT}" != "organization:${ORG_ID}" ]]; then
      echo "Error: existing project ${PROJECT_ID} has parent '${PROJECT_PARENT:-none}', expected 'organization:${ORG_ID}'. Refusing to modify it." >&2
      exit 1
    fi
    echo "    Project ${PROJECT_ID} already exists in organization ${ORG_ID}."
  else
    if [[ -n "${PROJECT_PARENT}" && "${PROJECT_PARENT}" != ":" ]]; then
      echo "Error: existing project ${PROJECT_ID} has parent '${PROJECT_PARENT}', expected standalone (no parent). Pass --org-id to target an org project." >&2
      exit 1
    fi
    echo "    Project ${PROJECT_ID} already exists as a standalone project."
  fi
fi

HAS_BILLING="false"
if [[ -n "${BILLING_ACCOUNT}" ]]; then
  run_cmd gcloud billing projects link "${PROJECT_ID}" \
    --billing-account="${BILLING_ACCOUNT}"
  HAS_BILLING="true"
elif [[ "${DRY_RUN}" != "true" ]]; then
  if ! BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)')"; then
    echo "Error: failed to query billing status for ${PROJECT_ID}. Pass --billing-account <id> or fix gcloud billing permissions." >&2
    exit 1
  fi
  if [[ "${BILLING_ENABLED}" == "True" || "${BILLING_ENABLED}" == "true" ]]; then
    HAS_BILLING="true"
  fi
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  PROJECT_NUMBER="<PROJECT_NUMBER>"
else
  PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')"
fi

echo "==> Enabling free bootstrap APIs"
run_cmd gcloud services enable \
  cloudresourcemanager.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  serviceusage.googleapis.com \
  --project="${PROJECT_ID}"

echo "==> Ensuring CI service account ${SA_EMAIL}"
if [[ "${DRY_RUN}" == "true" ]] || ! gcloud iam service-accounts describe "${SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  run_cmd gcloud iam service-accounts create "${SA_NAME}" \
    --project="${PROJECT_ID}" \
    --display-name="OrganizerBot CI/CD"
else
  echo "    Service account ${SA_EMAIL} already exists."
fi

echo "==> Granting least-privilege IAM roles"
for role in roles/serviceusage.serviceUsageAdmin roles/iam.workloadIdentityPoolViewer; do
  grant_project_role "${role}"
done

if [[ "${HAS_BILLING}" == "true" ]]; then
  echo "==> Enabling storage.googleapis.com and ensuring GCS Terraform state bucket gs://${STATE_BUCKET}"
  run_cmd gcloud services enable \
    storage.googleapis.com \
    --project="${PROJECT_ID}"

  if [[ "${DRY_RUN}" == "true" ]] || ! gcloud storage buckets describe "gs://${STATE_BUCKET}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    run_cmd gcloud storage buckets create "gs://${STATE_BUCKET}" \
      --project="${PROJECT_ID}" \
      --location="${REGION}" \
      --uniform-bucket-level-access
    run_cmd gcloud storage buckets update "gs://${STATE_BUCKET}" \
      --project="${PROJECT_ID}" \
      --versioning
  else
    BUCKET_PROJECT_NUMBER="$(gcloud storage buckets describe "gs://${STATE_BUCKET}" --raw --format='value(projectNumber)')"
    if [[ "${BUCKET_PROJECT_NUMBER}" != "${PROJECT_NUMBER}" ]]; then
      echo "ERROR: gs://${STATE_BUCKET} belongs to project ${BUCKET_PROJECT_NUMBER}, not ${PROJECT_ID} (${PROJECT_NUMBER}); refusing to modify it." >&2
      exit 1
    fi
    run_cmd gcloud storage buckets update "gs://${STATE_BUCKET}" \
      --project="${PROJECT_ID}" \
      --uniform-bucket-level-access
    run_cmd gcloud storage buckets update "gs://${STATE_BUCKET}" \
      --project="${PROJECT_ID}" \
      --versioning
    echo "    Bucket gs://${STATE_BUCKET} already exists."
  fi

  run_cmd gcloud storage buckets add-iam-policy-binding "gs://${STATE_BUCKET}" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/storage.objectAdmin"
else
  echo "==> Billing not linked yet; skipping storage.googleapis.com, GCS state bucket, and TF_STATE_BUCKET."
  echo "    Re-run with --billing-account <ID> later to enable GCS remote state automatically."
fi

echo "==> Ensuring Workload Identity Pool (${WIF_POOL}) and GitHub OIDC Provider (${WIF_PROVIDER})"
if [[ "${DRY_RUN}" == "true" ]] || ! gcloud iam workload-identity-pools describe "${WIF_POOL}" --project="${PROJECT_ID}" --location="global" >/dev/null 2>&1; then
  run_cmd gcloud iam workload-identity-pools create "${WIF_POOL}" \
    --project="${PROJECT_ID}" \
    --location="global" \
    --display-name="GitHub Actions"
else
  echo "    WIF pool ${WIF_POOL} already exists."
fi

if [[ "${DRY_RUN}" == "true" ]] || ! gcloud iam workload-identity-pools providers describe "${WIF_PROVIDER}" --project="${PROJECT_ID}" --location="global" --workload-identity-pool="${WIF_POOL}" >/dev/null 2>&1; then
  run_cmd gcloud iam workload-identity-pools providers create-oidc "${WIF_PROVIDER}" \
    --project="${PROJECT_ID}" \
    --location="global" \
    --workload-identity-pool="${WIF_POOL}" \
    --display-name="GitHub" \
    --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="${WIF_ATTRIBUTE_MAPPING}" \
    --attribute-condition="${WIF_CONDITION}"
else
  echo "    WIF provider ${WIF_PROVIDER} already exists; updating attribute mapping and condition."
  run_cmd gcloud iam workload-identity-pools providers update-oidc "${WIF_PROVIDER}" \
    --project="${PROJECT_ID}" \
    --location="global" \
    --workload-identity-pool="${WIF_POOL}" \
    --attribute-mapping="${WIF_ATTRIBUTE_MAPPING}" \
    --attribute-condition="${WIF_CONDITION}"
fi

echo "==> Binding WIF principalSets for both combsmith/google-app-scripts and combsmith/organizerbot"
for allowed_repo in combsmith/google-app-scripts combsmith/organizerbot; do
  run_cmd gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" \
    --project="${PROJECT_ID}" \
    --role="roles/iam.workloadIdentityUser" \
    --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WIF_POOL}/attribute.repository/${allowed_repo}"
done

WIF_PROVIDER_PATH="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WIF_POOL}/providers/${WIF_PROVIDER}"

echo "==> Setting GitHub Actions secrets on ${REPO}"
run_cmd gh secret set GCP_PROJECT_ID --repo "${REPO}" --body "${PROJECT_ID}"
run_cmd gh secret set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "${REPO}" --body "${WIF_PROVIDER_PATH}"
run_cmd gh secret set GCP_SERVICE_ACCOUNT --repo "${REPO}" --body "${SA_EMAIL}"
if [[ "${HAS_BILLING}" == "true" ]]; then
  run_cmd gh secret set TF_STATE_BUCKET --repo "${REPO}" --body "${STATE_BUCKET}"
elif [[ "${DRY_RUN}" != "true" ]]; then
  if ! SECRET_LIST="$(gh secret list --repo "${REPO}")"; then
    echo "Error: failed to list GitHub secrets on ${REPO} to check for stale TF_STATE_BUCKET." >&2
    exit 1
  fi
  if printf '%s\n' "${SECRET_LIST}" | awk '{print $1}' | grep -qx "TF_STATE_BUCKET"; then
    echo "==> Billing is disabled; removing stale TF_STATE_BUCKET secret from ${REPO}"
    run_cmd gh secret delete TF_STATE_BUCKET --repo "${REPO}"
  fi
fi

cat <<EOF

==> Manual Google Search Console & Google Auth Platform Checklist (owner@combsmith.com)
Google does not expose a public API or Terraform resource for External OAuth consent
screens or External Web Client Authorized JavaScript Origins. Complete these once:

1. Google Search Console (as owner@combsmith.com, Owner/Editor on ${PROJECT_ID}):
   - Verify domain ownership for: combsmith.com (DNS TXT record in Cloudflare)

2. Google Auth Platform -> Branding (project: ${PROJECT_ID}):
   - App name: OrganizerBot
   - User support email: owner@combsmith.com (or support@combsmith.com)
   - App home page: https://combsmith.com/organizerbot/
   - Privacy policy link: https://combsmith.com/organizerbot/privacy
   - Authorized domain: combsmith.com
   - Developer contact email: support@combsmith.com

3. Google Auth Platform -> Data Access (Scopes):
   - https://www.googleapis.com/auth/script.projects
   - https://www.googleapis.com/auth/drive.file
   - https://www.googleapis.com/auth/gmail.labels
   - https://www.googleapis.com/auth/calendar.readonly
   - email
   (Note: only add drive.readonly temporarily if deploying before PR #697 merges; PR #697 removes it to avoid CASA verification.)

4. Google Auth Platform -> Clients -> Create Client (Web application):
   - Authorized JavaScript origins (add BOTH so cutover never causes origin_mismatch):
     * https://organizerbot.combsmith.com
     * https://combsmith.github.io

5. Sync the new OAuth Client ID into GitHub:
   gh variable set OAUTH_CLIENT_ID --repo ${REPO} --body "<CLIENT_ID>"
   Then update OAUTH_CLIENT_ID in deploy/index.html.
EOF
