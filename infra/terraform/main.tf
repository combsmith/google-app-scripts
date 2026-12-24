terraform {
  required_version = ">= 1.5"

  # Remote state backend is injected dynamically by .github/workflows/terraform.yml
  # via backend_override.tf when TF_STATE_BUCKET is configured (after GCP billing is
  # linked). Without TF_STATE_BUCKET, CI uses ephemeral local state — safe because
  # google_project_service with disable_on_destroy = false is idempotent.

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

locals {
  required_apis = toset([
    "script.googleapis.com",
    "gmail.googleapis.com",
    "calendar-json.googleapis.com",
    "drive.googleapis.com",
    "picker.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
  ])
}

resource "google_project_service" "required" {
  for_each = local.required_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# NOTE: the CI service account's IAM bindings are managed exclusively by
# scripts/bootstrap-gcp-organizerbot.sh. The CI account intentionally lacks
# resourcemanager.projects.{get,set}IamPolicy, so Terraform must not manage them.
