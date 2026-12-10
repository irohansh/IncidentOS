# Runbook: Kafka consumer lag

## Diagnose
1. `kafka-consumer-groups --describe --group <group>` — lag per partition, member count.
2. Repeated "group is rebalancing" messages mean members keep joining/leaving: check
   pod restarts and node terminations (`kubectl get events -A | grep -i -E 'spot|terminat'`).

## Mitigate
- Stabilise membership first (move off spot nodes, raise max.poll.interval.ms), then scale consumers.
