# Secret containers only. Values are set out of band so they never enter tfstate:
#   aws secretsmanager put-secret-value --secret-id <name> --secret-string '...'
resource "aws_secretsmanager_secret" "app" {
  for_each                = var.app_secrets
  name                    = "${local.name}/${each.value}"
  recovery_window_in_days = 7
}
