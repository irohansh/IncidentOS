# PM-2025-073: cart-service errors — Redis maxmemory-policy drifted to noeviction

Date: 2025-12-18. Severity: P1. Duration: 33 minutes. Services: cart-service, cart-redis.

## Summary
cart-service write requests failed with 500s. cart-redis reached its 6 GB maxmemory.

## Symptoms
- `ReplyError: OOM command not allowed when used memory > 'maxmemory'`
- Reads succeed, writes fail. Memory flat at 100% for hours before errors spiked.

## Root cause
A Terraform apply for an unrelated change reset the ElastiCache parameter group,
changing `maxmemory-policy` from `allkeys-lru` to the default `noeviction`. Session
keys stopped being evicted. Configuration drift.

## Resolution
Set `maxmemory-policy allkeys-lru` on the parameter group; memory dropped to 70%.

## Prevention
Parameter group managed in the cart-redis module only; drift detection in CI.
