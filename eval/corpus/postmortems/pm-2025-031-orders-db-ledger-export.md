# PM-2025-031: orders-api 5xx — orders-db pool exhausted by ledger-export batch

Date: 2025-09-17. Severity: P1. Duration: 41 minutes. Services: orders-api, orders-db.

## Summary
At 02:00 UTC orders-api began returning HTTP 503 for ~30% of requests. The orders-db
PgBouncer pool (max 120 server connections) was saturated.

## Symptoms
- orders-api logs: `TimeoutError: timed out acquiring connection from pool (orders-db) after 5000ms`
- PgBouncer `cl_waiting` > 200; no deploy in the previous 24 hours.
- Errors start exactly at 02:00 UTC and stop when the batch finishes.

## Root cause
The nightly `ledger-export` CronJob (finance team, schedule `0 2 * * *`) opens one
connection per partition (96 partitions) against the primary instead of the read
replica, starving orders-api of pool capacity. The job was moved to the primary in
a config change months earlier and only hurts on high-order nights.

## Resolution
Suspended the CronJob (`kubectl patch cronjob ledger-export -n finance -p '{"spec":{"suspend":true}}'`),
pool recovered within 2 minutes. Re-ran the export later against the replica.

## Prevention
- Point ledger-export at orders-db-replica and cap its concurrency at 8.
- Alert on PgBouncer `cl_waiting` > 50 between 01:55 and 03:00 UTC.
