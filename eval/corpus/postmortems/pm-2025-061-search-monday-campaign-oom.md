# PM-2025-061: search-api OOMKilled every Monday 09:00 UTC — marketing campaign traffic

Date: 2025-12-01. Severity: P2. Duration: 35 minutes. Services: search-api.

## Summary
search-api pods were OOMKilled and restarted repeatedly from 09:02 UTC. Request rate
was 6x normal. We first suspected a memory leak in the 2.14 release from the previous
Thursday, but memory per request was unchanged.

## Symptoms
- `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`
- Pod restarts with reason OOMKilled; request rate 6x baseline from 09:00 UTC.
- Traffic is dominated by `/search?q=` requests with `utm_source=weekly-digest`.

## Root cause
The weekly marketing "Monday Digest" email goes to 4M users at 09:00 UTC every Monday.
The resulting traffic spike exceeds search-api capacity (HPA max 6 replicas) and each
pod's in-memory result cache grows until OOM. A traffic spike, not a leak.

## Resolution
Raised HPA maxReplicas to 20 and pre-scaled at 08:45 on Mondays.

## Prevention
Scheduled pre-scaling (KEDA cron scaler) for the Monday Digest window.
