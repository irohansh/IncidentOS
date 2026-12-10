# Runbook: PostgreSQL connection pool exhaustion

Applies to: orders-db, reporting-db, any PgBouncer-fronted database.

## Diagnose
1. `SHOW POOLS;` on PgBouncer — check cl_waiting and sv_active.
2. `SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1,2 ORDER BY 3 DESC;`
   to find which client holds connections.
3. Check scheduled jobs: `kubectl get cronjobs -A` — batch jobs commonly hold many connections.

## Mitigate
- If a batch job is the top holder: suspend it (`kubectl patch cronjob <name> -n <ns> -p '{"spec":{"suspend":true}}'`). Medium risk, needs approval.
- If a recent deploy introduced slow queries: roll back the deploy.
- Raising pool size is a last resort; it can overload the primary.
