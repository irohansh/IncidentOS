# PM-2025-044: orders-api latency after deploy — missing index on orders.customer_ref

Date: 2025-10-03. Severity: P2. Duration: 25 minutes. Services: orders-api.

## Summary
A deploy at 14:12 UTC added a query filtering orders by customer_ref with no index.
p99 latency rose from 180 ms to 4.2 s and the connection pool filled up.

## Symptoms
- `slow query: SELECT * FROM orders WHERE customer_ref = $1 (3812 ms)`
- Pool usage at 100%; errors began two minutes after the deploy at 14:12 UTC.

## Root cause
Deployment of orders-api v2.31.0 introduced an unindexed query.

## Resolution
`kubectl rollout undo deployment/orders-api -n shop`; added the index in a follow-up.
