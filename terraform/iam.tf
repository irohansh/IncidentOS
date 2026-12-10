# Least privilege: no access keys anywhere. Each ECS task has
#  - an execution role: pull its image, write its log group, read ONLY its secrets
#  - a task role: ONLY the AWS APIs that workload calls (many have none)

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${local.partition}:ecs:${var.aws_region}:${local.account_id}:*"]
    }
  }
}

# ── Execution roles ──────────────────────────────────────────────────────────
resource "aws_iam_role" "execution" {
  for_each           = local.task_defs
  name               = "${local.name}-${each.key}-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

locals {
  image_repo = {
    webhook   = "server"
    dashboard = "dashboard"
    worker    = "worker"
    intake    = "server"
    kb_ingest = "server"
    migrate   = "server"
  }
}

data "aws_iam_policy_document" "execution" {
  for_each = local.task_defs

  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # not resource-scopable
  }
  statement {
    sid       = "EcrPull"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
    resources = [aws_ecr_repository.app[local.image_repo[each.key]].arn]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.task[each.key].arn}:*"]
  }
  statement {
    sid     = "Secrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [local.db_secret_arn],
      [for s in local.task_secrets[each.key] : aws_secretsmanager_secret.app[s].arn],
    )
  }
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.task_defs
  name     = "execution"
  role     = aws_iam_role.execution[each.key].id
  policy   = data.aws_iam_policy_document.execution[each.key].json
}

# ── Task roles ───────────────────────────────────────────────────────────────
resource "aws_iam_role" "task" {
  for_each           = local.task_defs
  name               = "${local.name}-${each.key}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

locals {
  readable_log_group_arns = length(var.readable_log_group_arns) > 0 ? var.readable_log_group_arns : (
    var.cloudwatch_log_group_prefix == "" ? [] :
    ["arn:${local.partition}:logs:${var.aws_region}:${local.account_id}:log-group:${var.cloudwatch_log_group_prefix}*"]
  )
}

# worker: Bedrock embeddings, read-only CloudWatch Logs Insights, write-back of resolved
# incidents to past_incidents/ only.
data "aws_iam_policy_document" "worker" {
  statement {
    sid       = "BedrockEmbeddings"
    actions   = ["bedrock:InvokeModel"]
    resources = [local.embedding_model_arn]
  }
  dynamic "statement" {
    for_each = length(local.readable_log_group_arns) > 0 ? [1] : []
    content {
      sid       = "LogsInsightsQuery"
      actions   = ["logs:StartQuery"]
      resources = local.readable_log_group_arns
    }
  }
  statement {
    sid       = "LogsInsightsResults"
    actions   = ["logs:GetQueryResults", "logs:StopQuery"]
    resources = ["*"] # these actions do not support resource-level permissions
  }
  statement {
    sid       = "KbIncidentWriteBack"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.kb.arn}/past_incidents/*"]
  }
}

# intake: consume the alerts queue, dead-letter poison messages.
data "aws_iam_policy_document" "intake" {
  statement {
    sid = "ConsumeAlerts"
    actions = [
      "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.alerts.arn]
  }
  statement {
    sid       = "DeadLetter"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.alerts_dlq.arn]
  }
}

# kb_ingest: read the three KB prefixes, embed with Bedrock.
data "aws_iam_policy_document" "kb_ingest" {
  statement {
    sid       = "ListKb"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.kb.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["runbooks/*", "postmortems/*", "past_incidents/*"]
    }
  }
  statement {
    sid     = "ReadKb"
    actions = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.kb.arn}/runbooks/*",
      "${aws_s3_bucket.kb.arn}/postmortems/*",
      "${aws_s3_bucket.kb.arn}/past_incidents/*",
    ]
  }
  statement {
    sid       = "BedrockEmbeddings"
    actions   = ["bedrock:InvokeModel"]
    resources = [local.embedding_model_arn]
  }
}

locals {
  task_policies = {
    worker    = data.aws_iam_policy_document.worker.json
    intake    = data.aws_iam_policy_document.intake.json
    kb_ingest = data.aws_iam_policy_document.kb_ingest.json
    # webhook, dashboard, migrate: no AWS API access at all.
  }
}

resource "aws_iam_role_policy" "task" {
  for_each = local.task_policies
  name     = "task"
  role     = aws_iam_role.task[each.key].id
  policy   = each.value
}
