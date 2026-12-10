# ── General ──────────────────────────────────────────────────────────────────
variable "project" {
  type    = string
  default = "incidentos"
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

# ── Network ──────────────────────────────────────────────────────────────────
variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "az_count" {
  type    = number
  default = 2
}

variable "single_nat_gateway" {
  description = "One NAT gateway for all AZs (cheaper, less resilient)."
  type        = bool
  default     = true
}

variable "enable_interface_endpoints" {
  description = "Interface VPC endpoints for Bedrock, CloudWatch Logs, SQS, Secrets Manager and ECR (keeps AWS API traffic off the NAT)."
  type        = bool
  default     = false
}

variable "alb_ingress_cidrs" {
  description = "CIDRs allowed to reach the ALB (dashboard + webhooks)."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "certificate_arn" {
  description = "ACM certificate for HTTPS on the ALB. Empty = HTTP only (dev)."
  type        = string
  default     = ""
}

# ── Database ─────────────────────────────────────────────────────────────────
variable "db_instance_class" {
  type    = string
  default = "db.t4g.small"
}

variable "db_engine_version" {
  description = "PostgreSQL major version (pgvector is available on RDS PostgreSQL 15.2+/16)."
  type        = string
  default     = "16"
}

variable "db_allocated_storage" {
  type    = number
  default = 20
}

variable "db_multi_az" {
  type    = bool
  default = false
}

variable "db_deletion_protection" {
  type    = bool
  default = true
}

variable "db_backup_retention_days" {
  type    = number
  default = 7
}

# ── Application ──────────────────────────────────────────────────────────────
variable "image_tag" {
  description = "Image tag pushed to the three ECR repositories (scripts/deploy/push-images.sh)."
  type        = string
}

variable "app_secrets" {
  description = <<-EOT
    Secrets Manager secrets to create and inject. Values are NOT managed by Terraform —
    set them with `aws secretsmanager put-secret-value` before starting the services.
    Remove optional ones you don't use (a referenced secret without a value stops the task).
  EOT
  type        = set(string)
  default = [
    "ANTHROPIC_API_KEY",
    "SESSION_SECRET",
    "DASHBOARD_USERS",
    "DASHBOARD_API_KEY",
    "CUSTOM_WEBHOOK_TOKEN",
    "SLACK_BOT_TOKEN",
    "GITHUB_TOKEN",
  ]
}

variable "execution_mode" {
  description = "Executor mode. dry_run on ECS unless the worker has credentialed cluster access."
  type        = string
  default     = "dry_run"
}

variable "extra_environment" {
  description = "Extra plain env vars for the worker/webhook/dashboard (e.g. COMPANY_NAME, SLACK_INCIDENT_CHANNEL_ID, GITHUB_REPO)."
  type        = map(string)
  default     = {}
}

variable "dashboard_public_url" {
  description = "Public dashboard URL (used for links and CSRF origin checks). Defaults to the ALB."
  type        = string
  default     = ""
}

# ── RAG / AWS data sources ───────────────────────────────────────────────────
variable "embedding_model_id" {
  type    = string
  default = "amazon.titan-embed-text-v2:0"
}

variable "bedrock_region" {
  description = "Region for Bedrock embeddings (defaults to aws_region). Model access must be enabled there."
  type        = string
  default     = ""
}

variable "seed_runbooks" {
  description = "Upload ../runbooks/*.yaml to s3://<kb>/runbooks/."
  type        = bool
  default     = true
}

variable "kb_ingest_schedule" {
  description = "EventBridge Scheduler expression for knowledge-base ingestion. Empty = no schedule."
  type        = string
  default     = "rate(1 day)"
}

variable "cloudwatch_log_group_prefix" {
  description = "Service log groups the Log Analyst reads: <prefix><service>."
  type        = string
  default     = "/ecs/"
}

variable "readable_log_group_arns" {
  description = "Log group ARNs the worker may query (logs:StartQuery). Empty = derived from cloudwatch_log_group_prefix."
  type        = list(string)
  default     = []
}

variable "alert_publisher_arns" {
  description = "IAM principals allowed to publish alerts to the SNS topic (besides this account's root)."
  type        = list(string)
  default     = []
}

variable "ops_alarm_email" {
  description = "Email subscribed to operational alarms (DLQ not empty). Empty = no subscription."
  type        = string
  default     = ""
}

# ── Sizing ───────────────────────────────────────────────────────────────────
variable "services" {
  description = "Per-service Fargate sizing and count."
  type = map(object({
    cpu           = number
    memory        = number
    desired_count = number
  }))
  default = {
    webhook   = { cpu = 256, memory = 512, desired_count = 1 }
    dashboard = { cpu = 512, memory = 1024, desired_count = 1 }
    worker    = { cpu = 512, memory = 1024, desired_count = 1 }
    intake    = { cpu = 256, memory = 512, desired_count = 1 }
  }
}
