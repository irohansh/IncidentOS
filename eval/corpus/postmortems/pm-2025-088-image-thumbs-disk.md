# PM-2025-088: image-service 503 — thumbnail cache filled the node disk

Date: 2026-02-14. Severity: P2. Duration: 28 minutes. Services: image-service.

## Summary
image-service returned 503 for thumbnail requests.

## Symptoms
- `Error: ENOSPC: no space left on device, write '/var/cache/thumbs/…'`
- Node ephemeral storage 100%; pods evicted with `The node was low on resource: ephemeral-storage`.

## Root cause
Thumbnail cache on a hostPath volume has no size limit or eviction; the Valentine's
Day campaign generated 10x usual thumbnail variants. Infrastructure capacity.

## Resolution
Cleared cache, moved cache to an emptyDir with sizeLimit 20Gi and LRU sweeper.
