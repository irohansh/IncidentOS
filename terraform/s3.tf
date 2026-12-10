# Knowledge-base documents: runbooks/, postmortems/, past_incidents/.

resource "aws_s3_bucket" "kb" {
  bucket_prefix = "${local.name}-kb-"
}

resource "aws_s3_bucket_ownership_controls" "kb" {
  bucket = aws_s3_bucket.kb.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "kb" {
  bucket                  = aws_s3_bucket.kb.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "kb" {
  bucket = aws_s3_bucket.kb.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "kb" {
  bucket = aws_s3_bucket.kb.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "kb" {
  bucket = aws_s3_bucket.kb.id
  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }
}

data "aws_iam_policy_document" "kb_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.kb.arn,
      "${aws_s3_bucket.kb.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "kb" {
  bucket     = aws_s3_bucket.kb.id
  policy     = data.aws_iam_policy_document.kb_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.kb]
}

resource "aws_s3_object" "runbooks" {
  for_each     = var.seed_runbooks ? fileset("${path.module}/../runbooks", "*.yaml") : toset([])
  bucket       = aws_s3_bucket.kb.id
  key          = "runbooks/${each.value}"
  source       = "${path.module}/../runbooks/${each.value}"
  etag         = filemd5("${path.module}/../runbooks/${each.value}")
  content_type = "application/yaml"
}
