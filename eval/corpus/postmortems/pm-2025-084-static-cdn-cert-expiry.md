# PM-2025-084: web frontend broken — static.acme.com certificate expired

Date: 2026-02-01. Severity: P1. Duration: 52 minutes. Services: web-frontend, cdn.

## Summary
The web app loaded without CSS/JS for all users. Browsers blocked assets from
static.acme.com.

## Symptoms
- Edge logs: `SSL_ERROR certificate has expired (notAfter=Feb  1 00:00:00 2026 GMT) host=static.acme.com`
- Only the static asset domain affected; api.acme.com fine.

## Root cause
static.acme.com uses a manually uploaded certificate on the CDN (legacy, not ACM,
not auto-renewed). It expires once a year and the renewal reminder went to a
former employee. Configuration/ownership gap, not a CDN outage.

## Resolution
Uploaded a renewed certificate; moved static.acme.com to an ACM-managed certificate.
