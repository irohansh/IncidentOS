# PM-2025-090: payments failures — internal DNS resolver overload

Date: 2026-03-03. Severity: P2. Duration: 22 minutes. Services: payments-gw, coredns.

## Symptoms
- `getaddrinfo EAI_AGAIN api.payfast.example`
- CoreDNS CPU throttled at its limit.

## Root cause
CoreDNS limits too low after cluster scale-up; DNS lookups to all external hosts timed
out. Infrastructure.

## Resolution
Raised CoreDNS replicas and CPU limits; enabled NodeLocal DNSCache.
