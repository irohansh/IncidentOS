# Runbook: TLS certificate expired

## Diagnose
1. `echo | openssl s_client -servername <host> -connect <host>:443 2>/dev/null | openssl x509 -noout -dates`
2. Identify where the cert is managed (ACM, CDN manual upload, cert-manager).

## Mitigate
- Renew/upload the certificate in the place it is managed; prefer ACM-managed certs.
