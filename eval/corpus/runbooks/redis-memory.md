# Runbook: Redis at maxmemory / OOM errors

## Diagnose
1. `redis-cli INFO memory` — used_memory vs maxmemory.
2. `redis-cli CONFIG GET maxmemory-policy` — caches must use allkeys-lru or volatile-lru;
   `noeviction` causes write errors when full.

## Mitigate
- Restore the eviction policy on the ElastiCache parameter group (approval required).
- Never FLUSHALL a production cache without incident commander approval.
