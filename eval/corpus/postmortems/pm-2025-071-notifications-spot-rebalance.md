# PM-2025-071: notifications delayed — Kafka consumer rebalance storm from spot reclaims

Date: 2025-12-15. Severity: P2. Duration: 1 h 10 min. Services: notifications-worker, kafka.

## Summary
Push/email notifications were delayed by up to 40 minutes. Consumer lag on topic
`notifications.v1` grew to 2.1M messages.

## Symptoms
- `Attempt to heartbeat failed since group is rebalancing` and
  `Member consumer-7 sending LeaveGroup request to coordinator due to consumer poll timeout`
- Node events: `Spot interruption warning`, several nodes in the `spot-general` node
  group terminated within 15 minutes.

## Root cause
notifications-worker runs on the spot node group. A wave of EC2 spot reclamations
terminated pods repeatedly; each pod restart triggered a full consumer-group rebalance
(eager rebalancing), so the group spent most of the time rebalancing. Infrastructure.

## Resolution
Moved notifications-worker to the on-demand node group; enabled cooperative-sticky
assignment.
