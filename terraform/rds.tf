# PostgreSQL 16 with pgvector. The `vector` extension is created by migration 001
# (`CREATE EXTENSION IF NOT EXISTS vector`) running as the master user via the
# one-off `migrate` ECS task.

resource "aws_db_parameter_group" "pg" {
  name   = "${local.name}-pg16"
  family = "postgres${split(".", var.db_engine_version)[0]}"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier     = local.name
  engine         = "postgres"
  engine_version = var.db_engine_version
  instance_class = var.db_instance_class

  db_name  = "incidentos"
  username = "incidentos"
  # Password generated and rotated by RDS in Secrets Manager — never in tfstate.
  manage_master_user_password = true

  allocated_storage     = var.db_allocated_storage
  max_allocated_storage = var.db_allocated_storage * 5
  storage_type          = "gp3"
  storage_encrypted     = true

  db_subnet_group_name   = module.vpc.database_subnet_group_name
  vpc_security_group_ids = [aws_security_group.db.id]
  parameter_group_name   = aws_db_parameter_group.pg.name
  publicly_accessible    = false
  multi_az               = var.db_multi_az

  backup_retention_period    = var.db_backup_retention_days
  deletion_protection        = var.db_deletion_protection
  skip_final_snapshot        = !var.db_deletion_protection
  final_snapshot_identifier  = var.db_deletion_protection ? "${local.name}-final" : null
  auto_minor_version_upgrade = true
  copy_tags_to_snapshot      = true

  performance_insights_enabled = true
}

locals {
  db_secret_arn = aws_db_instance.main.master_user_secret[0].secret_arn
}
