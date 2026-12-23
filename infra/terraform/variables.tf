variable "project_id" {
  description = "OrganizerBot GCP project ID under the combsmith.com organization"
  type        = string
}

variable "ci_service_account_email" {
  description = "Email address of the CI service account impersonated via Workload Identity Federation"
  type        = string
}

variable "region" {
  description = "Default GCP region"
  type        = string
  default     = "us-central1"
}
