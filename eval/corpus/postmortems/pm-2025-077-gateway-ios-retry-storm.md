# PM-2025-077: api-gateway 429s — iOS app 7.2 retry storm

Date: 2026-01-08. Severity: P2. Duration: 2 h. Services: api-gateway, mobile-ios.

## Summary
api-gateway rate limiter rejected ~25% of mobile traffic. Web clients unaffected.

## Symptoms
- `rate limit exceeded for client=mobile-ios route=/v2/feed (limit 2000 rps)`
- Requests per active iOS user 9x baseline; all from app version 7.2.0.

## Root cause
A bug in iOS app release 7.2.0: the feed screen retries failed requests immediately
in a tight loop with no backoff, multiplying load (client-side bug).

## Resolution
Temporarily raised the mobile-ios limit; shipped 7.2.1 with exponential backoff and
forced upgrade.
