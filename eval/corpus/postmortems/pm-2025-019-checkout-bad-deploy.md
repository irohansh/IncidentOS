# PM-2025-019: checkout 500s after deploy — nil pointer in promo code handler

Date: 2025-06-02. Severity: P1. Duration: 19 minutes. Services: checkout.

## Summary
checkout v5.8.0 deployed at 10:31 UTC; from 10:32 checkout returned HTTP 500 for any
cart containing a promo code.

## Symptoms
- `TypeError: Cannot read properties of undefined (reading 'discountPct') at applyPromo`
- Errors began one minute after the deploy; only promo carts affected.

## Root cause
Bad deployment: a refactor removed the default promo object.

## Resolution
`kubectl rollout undo deployment/checkout -n shop`.
