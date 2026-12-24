output "project_id" {
  description = "Managed OrganizerBot GCP project ID"
  value       = var.project_id
}

output "enabled_apis" {
  description = "Google Cloud APIs enabled for OrganizerBot"
  value       = sort(keys(google_project_service.required))
}
