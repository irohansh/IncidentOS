# One definition per workload. Long-running services are in var.services; kb_ingest and
# migrate are one-off / scheduled tasks. Every task gets its own execution role (reads
# only its own secrets) and its own task role (only the AWS APIs it calls).

locals {
  image = { for k, r in aws_ecr_repository.app : k => "${r.repository_url}:${var.image_tag}" }

  dashboard_url = var.dashboard_public_url != "" ? var.dashboard_public_url : (
    var.certificate_arn != "" ? "https://${aws_lb.main.dns_name}" : "http://${aws_lb.main.dns_name}"
  )

  base_env = {
    NODE_ENV      = "production"
    AWS_REGION    = var.aws_region
    PGHOST        = aws_db_instance.main.address
    PGPORT        = tostring(aws_db_instance.main.port)
    PGDATABASE    = aws_db_instance.main.db_name
    PGSSLROOTCERT = "/etc/ssl/rds/global-bundle.pem"
  }

  rag_env = {
    KB_BUCKET          = aws_s3_bucket.kb.id
    KB_NAMESPACE       = "default"
    EMBEDDING_PROVIDER = "bedrock"
    EMBEDDING_MODEL_ID = var.embedding_model_id
    BEDROCK_REGION     = local.bedrock_region
  }

  task_defs = {
    webhook = {
      image   = local.image["server"]
      command = null
      port    = 3000
      cpu     = var.services["webhook"].cpu
      memory  = var.services["webhook"].memory
      env     = merge(local.base_env, var.extra_environment, { PORT = "3000", TRUST_PROXY = "1" })
      secrets = ["PAGERDUTY_WEBHOOK_SECRET", "GRAFANA_WEBHOOK_TOKEN", "ALERTMANAGER_WEBHOOK_TOKEN", "CUSTOM_WEBHOOK_TOKEN"]
    }
    dashboard = {
      image   = local.image["dashboard"]
      command = null
      port    = 3001
      cpu     = var.services["dashboard"].cpu
      memory  = var.services["dashboard"].memory
      env     = merge(local.base_env, var.extra_environment, { DASHBOARD_PUBLIC_URL = local.dashboard_url, KB_NAMESPACE = "default" })
      secrets = ["SESSION_SECRET", "DASHBOARD_USERS", "DASHBOARD_API_KEY", "APPROVER_USERS"]
    }
    worker = {
      image   = local.image["worker"]
      command = null
      port    = null
      cpu     = var.services["worker"].cpu
      memory  = var.services["worker"].memory
      env = merge(local.base_env, local.rag_env, var.extra_environment, {
        EXECUTION_MODE              = var.execution_mode
        CLOUDWATCH_REGION           = var.aws_region
        CLOUDWATCH_LOG_GROUP_PREFIX = var.cloudwatch_log_group_prefix
        DASHBOARD_PUBLIC_URL        = local.dashboard_url
      })
      secrets = ["ANTHROPIC_API_KEY", "SLACK_BOT_TOKEN", "GITHUB_TOKEN", "GRAFANA_API_KEY"]
    }
    intake = {
      image   = local.image["server"]
      command = ["node", "dist/intake/sqsConsumer.js"]
      port    = null
      cpu     = var.services["intake"].cpu
      memory  = var.services["intake"].memory
      env = merge(local.base_env, {
        SQS_QUEUE_URL = aws_sqs_queue.alerts.url
        SQS_DLQ_URL   = aws_sqs_queue.alerts_dlq.url
      })
      secrets = []
    }
    kb_ingest = {
      image   = local.image["server"]
      command = ["node", "dist/rag/ingestCli.js", "--prune"]
      port    = null
      cpu     = 512
      memory  = 1024
      env     = merge(local.base_env, local.rag_env)
      secrets = []
    }
    migrate = {
      image   = local.image["server"]
      command = ["node", "dist/db/migrate.js"]
      port    = null
      cpu     = 256
      memory  = 512
      env     = local.base_env
      secrets = []
    }
  }

  # Only inject secrets that exist (var.app_secrets).
  task_secrets = {
    for k, t in local.task_defs : k => [for s in t.secrets : s if contains(var.app_secrets, s)]
  }
}

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "task" {
  for_each          = local.task_defs
  name              = "/ecs/${local.name}/${each.key}"
  retention_in_days = 30
}

resource "aws_ecs_task_definition" "task" {
  for_each                 = local.task_defs
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([merge(
    {
      name        = each.key
      image       = each.value.image
      essential   = true
      stopTimeout = 120
      environment = [for k, v in each.value.env : { name = k, value = v }]
      secrets = concat(
        [
          { name = "PGUSER", valueFrom = "${local.db_secret_arn}:username::" },
          { name = "PGPASSWORD", valueFrom = "${local.db_secret_arn}:password::" },
        ],
        [for s in local.task_secrets[each.key] : { name = s, valueFrom = aws_secretsmanager_secret.app[s].arn }],
      )
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.task[each.key].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = each.key
        }
      }
    },
    each.value.command == null ? {} : { command = each.value.command },
    each.value.port == null ? {} : { portMappings = [{ containerPort = each.value.port, protocol = "tcp" }] },
  )])
}

resource "aws_ecs_service" "svc" {
  for_each        = var.services
  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.task[each.key].arn
  desired_count   = each.value.desired_count
  launch_type     = "FARGATE"

  enable_execute_command = false
  propagate_tags         = "SERVICE"

  network_configuration {
    subnets          = module.vpc.private_subnets
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  dynamic "load_balancer" {
    for_each = contains(keys(aws_lb_target_group.app), each.key) ? [each.key] : []
    content {
      target_group_arn = aws_lb_target_group.app[load_balancer.value].arn
      container_name   = load_balancer.value
      container_port   = local.task_defs[load_balancer.value].port
    }
  }

  depends_on = [aws_lb_listener.http]
}
