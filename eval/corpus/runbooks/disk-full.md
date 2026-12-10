# Runbook: Node or volume disk full (ENOSPC)

## Diagnose
1. `kubectl describe node <node>` — look for DiskPressure / ephemeral-storage evictions.
2. `du -sh /var/cache/* /var/log/*` on the node (via debug pod).

## Mitigate
- Clear the cache directory owned by the offending service; add sizeLimit to its volume.
