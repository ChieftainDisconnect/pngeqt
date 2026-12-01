# Trade Long Domain

This directory is the ownership boundary for the trade-long research domain.

It owns trading concepts, strategy artifacts, evaluation rules, hypothesis policy, prompts, and lifecycle hooks. The configured workflow hook owns domain orchestration. Domain behavior should remain here rather than leaking into `src/`.

Prefer configuring or extending generic harness hooks. Do not duplicate generic execution, persistence, safety, or process-management infrastructure inside this domain.

## Legacy development and registered validation

This loop remains available for development. Its previously observed folds are
selection data, not independent proof. Existing v1 best scores are frozen; use
`research:validation` for a new campaign. See [validation](../validation/README.md).
The new workflow owns ASX and ETF research, independent search budgets, sealed
annual assessment, and fixed comparators. It uses generic evidence and execution
primitives from `src/`; no trading rules belong in `src/`.
