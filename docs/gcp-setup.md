# OrganizerBot GCP & OAuth Setup Guide (`owner@combsmith.com`)

This guide documents how to provision the dedicated **OrganizerBot** Google Cloud project under `owner@combsmith.com` (standalone Google Account or `combsmith.com` organization) using keyless Workload Identity Federation (WIF) and Terraform (`infra/terraform/`), replacing the legacy `Petry-Projects` GCP project (`873060687431`).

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
  --project-id combsmith-organizerbot \
  --dry-run
```

Then run for real (both `--org-id` and `--billing-account` are optional — on a standalone `owner@combsmith.com` account without billing linked yet, the script creates the project with no organization and skips GCS remote state until you re-run with `--billing-account <ID>`):

```bash
./scripts/bootstrap-gcp-organizerbot.sh \
  --project-id combsmith-organizerbot
```

To enable GCS remote state later on an existing standalone project (omit `--org-id`):

```bash
./scripts/bootstrap-gcp-organizerbot.sh \
  --project-id combsmith-organizerbot \
  --billing-account <BILLING_ACCOUNT_ID>
```

To provision a new project inside a GCP organization instead:

```bash
./scripts/bootstrap-gcp-organizerbot.sh \
  --project-id combsmith-organizerbot \
  --org-id <ORG_ID> \
  --billing-account <BILLING_ACCOUNT_ID>
```

What this script creates idempotently:

- GCP project (standalone when no org exists, or under `--org-id` / auto-detected `combsmith.com`)
- Free bootstrap APIs (`cloudresourcemanager`, `iam`, `iamcredentials`, `sts`, `serviceusage`)
- Service account `organizerbot-ci@<project-id>.iam.gserviceaccount.com` with `roles/serviceusage.serviceUsageAdmin` and `roles/iam.workloadIdentityPoolViewer`
- When billing is linked: enables `storage.googleapis.com`, creates the versioned GCS remote state bucket (`organizerbot-tfstate-<project-id>`) with uniform bucket-level access, grants `roles/storage.objectAdmin`, and sets `TF_STATE_BUCKET`
- Workload Identity Pool `github-actions` + GitHub OIDC provider `github`, bound to **both** `combsmith/google-app-scripts` and `combsmith/organizerbot` so the Phase 2 repo rename does not break OIDC auth
- GitHub Actions secrets: `GCP_PROJECT_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT` (plus `TF_STATE_BUCKET` once billing is linked)

## 2. Terraform CI (`.github/workflows/terraform.yml`)

Once `GCP_PROJECT_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, and `GCP_SERVICE_ACCOUNT` exist, `.github/workflows/terraform.yml` automatically:

- Runs `terraform fmt -check -recursive`, `terraform init -backend=false`, and `terraform validate` on every PR touching `infra/terraform/**` (even before bootstrap).
- Does not authenticate to GCP on pull requests (PR-controlled Terraform must not receive credentials); the WIF provider restricts impersonation to `refs/heads/main` (rejecting both `pull_request` and non-`main` branch runs). Plan and apply run only on `main` pushes or manual dispatch targeting `main`; dispatches on other branches are validation only.
- Uses ephemeral local state until `TF_STATE_BUCKET` is configured (after billing is linked), then automatically injects `backend_override.tf` to upgrade to GCS remote state.
- Runs `terraform plan` + `terraform apply` on a `main` push or a manual dispatch targeting `main`, managing the 8 required APIs (`script`, `gmail`, `calendar-json`, `drive`, `picker`, `iam`, `iamcredentials`, `sts`). CI IAM bindings are owned solely by the bootstrap script, not Terraform.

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

   _(Note: only add `drive.readonly` temporarily if deploying before PR #697 merges; PR #697 removes it to avoid CASA verification.)_

4. **Google Auth Platform → Clients → Create Client (`Web application`):**
   - Add **both** Authorized JavaScript Origins so the Phase 2 cutover never hits `origin_mismatch`:
     - `https://organizerbot.combsmith.com`
     - `https://combsmith.github.io`
5. **Sync `OAUTH_CLIENT_ID`:**
   ```bash
   gh variable set OAUTH_CLIENT_ID --repo combsmith/google-app-scripts --body "<CLIENT_ID>"
   ```
   _(Use `--repo combsmith/organizerbot` after the Issue #709 rename completes.)_
   Then update `OAUTH_CLIENT_ID` in `deploy/index.html`. `.github/workflows/oauth-config-check.yml` validates the client ID format and optional GitHub variable match, and checks HTTP 200 on both branding URLs.
