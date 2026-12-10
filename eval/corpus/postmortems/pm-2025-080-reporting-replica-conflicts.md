# PM-2025-080: reporting queries cancelled — analytics long queries on hot standby

Date: 2026-01-20. Severity: P3. Duration: 3 h. Services: reporting-api, reporting-db-replica.

## Summary
reporting-api dashboards failed intermittently; replica lag reached 900 s.

## Symptoms
- `ERROR: canceling statement due to conflict with recovery DETAIL: User query might have needed to see row versions that must be removed.`
- Replica lag spikes during business hours when analytics notebooks run.

## Root cause
Analytics team runs multi-hour ad-hoc queries on the reporting replica.
With `hot_standby_feedback=off` and `max_standby_streaming_delay=30s`, WAL replay
cancels queries; raising the delay instead stalls replay and causes lag. Database
contention on the replica.

## Resolution
Moved analytics notebooks to a dedicated analytics replica; reporting replica keeps
short statement_timeout.
