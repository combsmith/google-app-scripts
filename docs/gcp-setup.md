# OrganizerBot GCP & OAuth Setup Guide (`owner@combsmith.com`)

This guide documents how to provision the dedicated **OrganizerBot** Google Cloud project under the `combsmith.com` organization using keyless Workload Identity Federation (WIF) and Terraform (`infra/terraform/`), replacing the legacy `Petry-Projects` GCP project (`873060687431`).

## Prerequisites

- Install the Google Cloud CLI if not already available:
  ```bash
  brew install --cask google-cloud-sdk
  ```
- Authenticate as `owner@combsmith.com` and verify GitHub CLI access:
  ```bash
  gcloud auth login owner@combsmith.com
  gh auth status
  ```

## 1. One-Time Bootstrap (`scripts/bootstrap-gcp-organizerbot.sh`)

Preview the exact commands first:

```bash
./scripts/bootstrap-gcp-organizerbot.sh \
  --project-id organizerbot-prod \
  --dry-run
```

Then run for real (pass `--billing-account <ID>` if linking billing immediately, or `--org-id <ID>` if auto-detection cannot see `combsmith.com`):

```bash
./scripts/bootstrap-gcp-organizerbot.sh \
  --project-id organizerbot-prod \
  --billing-account <BILLING_ACCOUNT_ID>
```

What this script creates idempotently:

- GCP project under the `combsmith.com` organization
- Bootstrap APIs (`iam`, `iamcredentials`, `sts`, `serviceusage`, `storage`)
- Versioned GCS remote state bucket (`organizerbot-tfstate-<project-id>`) with uniform bucket-level access
- Service account `organizerbot-ci@<project-id>.iam.gserviceaccount.com` with `roles/serviceusage.serviceUsageAdmin`, `roles/iam.workloadIdentityPoolViewer`, and `roles/storage.objectAdmin` on the state bucket
- Workload Identity Pool `github-actions` + GitHub OIDC provider `github`, bound to **both** `combsmith/google-app-scripts` and `combsmith/organizerbot` so the Phase 2 repo rename does not break OIDC auth
- GitHub Actions secrets: `GCP_PROJECT_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT`, and `TF_STATE_BUCKET`

## 2. Terraform CI (`.github/workflows/terraform.yml`)

Once those four secrets exist, `.github/workflows/terraform.yml` automatically:

- Runs `terraform fmt -check -recursive`, `terraform init -backend=false`, and `terraform validate` on every PR touching `infra/terraform/**` (even before bootstrap).
- Runs `terraform plan` and comments on PRs once WIF secrets are configured.
- Runs `terraform apply` on merge to `main` (or manual dispatch), managing the 8 required APIs (`script`, `gmail`, `calendar-json`, `drive`, `picker`, `iam`, `iamcredentials`, `sts`) and CI IAM bindings.

## 3. Manual Google Search Console & OAuth Consent Screen Steps

Google Cloud does not provide a public REST or Terraform API for **External** OAuth consent screens or **External** Web Application Authorized JavaScript Origins (`google_iap_brand` supports `INTERNAL` apps only).

1. **Google Search Console:** Verify `combsmith.com` via DNS TXT record in Cloudflare while signed in as `owner@combsmith.com` (must be Owner/Editor on the new GCP project).
2. **Google Auth Platform → Branding:**
   - App name: `OrganizerBot`
   - User support email: `owner@combsmith.com` (or `support@combsmith.com`)
   - App home page: `https://combsmith.com/organizerbot/`
   - Privacy policy link: `https://combsmith.com/organizerbot/privacy`
   - Authorized domain: `combsmith.com`
   - Developer contact email: `support@combsmith.com`
3. **Google Auth Platform → Data Access (Scopes):**
   - `https://www.googleapis.com/auth/script.projects`
   - `https://www.googleapis.com/auth/drive.file`
   - `https://www.googleapis.com/auth/gmail.labels`
   - `https://www.googleapis.com/auth/calendar.readonly`
   - `email`
4. **Google Auth Platform → Clients → Create Client (`Web application`):**
   - Add **both** Authorized JavaScript Origins so the Phase 2 cutover never hits `origin_mismatch`:
     - `https://organizerbot.combsmith.com`
     - `https://combsmith.github.io`
5. **Sync `OAUTH_CLIENT_ID`:**
   ```bash
   gh variable set OAUTH_CLIENT_ID --repo combsmith/google-app-scripts --body "<CLIENT_ID>"
   ```
   Then update `OAUTH_CLIENT_ID` in `deploy/index.html` (`PICKER_APP_ID` derives the numeric project prefix automatically). `.github/workflows/oauth-config-check.yml` validates the match and checks HTTP 200 on both branding URLs.
