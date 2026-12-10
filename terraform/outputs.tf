output "dashboard_url" {
  value = local.dashboard_url
}

output "webhook_base_url" {
  value = "${local.dashboard_url}/webhook"
}

output "ecr_repositories" {
  value = { for k, r in aws_ecr_repository.app : k => r.repository_url }
}

output "alerts_topic_arn" {
  description = "Publish alerts here (message attribute `source` = pagerduty | grafana | alertmanager | custom)."
  value       = aws_sns_topic.alerts.arn
}

output "alerts_queue_url" {
  value = aws_sqs_queue.alerts.url
}

output "alerts_dlq_url" {
  value = aws_sqs_queue.alerts_dlq.url
}

output "kb_bucket" {
  value = aws_s3_bucket.kb.id
}

output "db_endpoint" {
  value = aws_db_instance.main.address
}

output "db_master_secret_arn" {
  value = local.db_secret_arn
}

output "app_secret_names" {
  description = "Set each value with: aws secretsmanager put-secret-value --secret-id <name> --secret-string '<value>'"
  value       = { for k, s in aws_secretsmanager_secret.app : k => s.name }
}

output "ecs_cluster" {
  value = aws_ecs_cluster.main.name
}

locals {
  run_task_network = "awsvpcConfiguration={subnets=[${join(",", module.vpc.private_subnets)}],securityGroups=[${aws_security_group.tasks.id}],assignPublicIp=DISABLED}"
}

output "run_migrations_command" {
  value = "aws ecs run-task --cluster ${aws_ecs_cluster.main.name} --launch-type FARGATE --task-definition ${aws_ecs_task_definition.task["migrate"].family} --network-configuration '${local.run_task_network}'"
}

output "run_kb_ingest_command" {
  value = "aws ecs run-task --cluster ${aws_ecs_cluster.main.name} --launch-type FARGATE --task-definition ${aws_ecs_task_definition.task["kb_ingest"].family} --network-configuration '${local.run_task_network}'"
}
