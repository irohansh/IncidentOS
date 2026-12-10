# Runbook: Roll back a bad deployment

Use when errors begin within minutes of a deploy and the error signature points at
changed code.

## Steps
1. `kubectl rollout history deployment/<svc> -n <ns>`
2. `kubectl rollout undo deployment/<svc> -n <ns>` (high risk, approval required)
3. Confirm error rate returns to baseline. If it does not, the deploy was not the cause.
