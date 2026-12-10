# PM-2025-052: checkout latency — PayFast throttling during Tuesday maintenance window

Date: 2025-11-11. Severity: P1. Duration: 58 minutes. Services: checkout, payments-gw.

## Summary
Between 14:00 and 15:00 UTC checkout p99 latency exceeded 8 s and ~12% of payments
failed. A checkout deploy had shipped 40 minutes earlier and was initially blamed;
rolling it back did not help.

## Symptoms
- payments-gw logs: `upstream connect error or disconnect/reset before headers. reset reason: overflow`
  and `PayFast API responded 429 Too Many Requests (retry-after: 2)`.
- Only card payments via PayFast affected; wallet payments fine.

## Root cause
Our payment provider PayFast runs a weekly maintenance window every Tuesday
14:00–15:00 UTC during which they throttle merchants to 300 requests/second. Our
retry policy amplified the throttling. This is an external dependency limit, not
our deploy.

## Resolution
Enabled the payments-gw failover to the secondary provider (StripeX) via feature
flag `payments.failover_provider=stripex` and reduced retry attempts from 5 to 2.

## Prevention
- Schedule automatic failover for the PayFast Tuesday window.
- Do not roll back checkout deploys for PayFast 429s without checking the window.
