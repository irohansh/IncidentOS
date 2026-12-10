# PM-2025-066: auth-service 401 spike — signing key rotated but JWKS cache stale

Date: 2025-12-09. Severity: P1. Duration: 47 minutes. Services: auth-service, api-gateway.

## Summary
At 03:00 UTC on the first Tuesday of the month, 40% of API requests started failing
with 401. No deploy had happened.

## Symptoms
- api-gateway logs: `JWT signature verification failed: no matching key for kid=2025-12`
- auth-service healthy; new tokens are signed with kid=2025-12.

## Root cause
The monthly `jwks-rotate` job rotates the signing key on the first Tuesday at 03:00
UTC. api-gateway caches the JWKS document for 24 hours (`JWKS_CACHE_TTL=86400`), so it
does not know the new key id. A configuration problem: the cache TTL must be shorter
than the overlap between old and new keys (the job keeps the old key for only 1 hour).

## Resolution
Restarted api-gateway to refresh the JWKS cache; set `JWKS_CACHE_TTL=300`.

## Prevention
Rotation job publishes the new key 24 h before it starts signing with it.
