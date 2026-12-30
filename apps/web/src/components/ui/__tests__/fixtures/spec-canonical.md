# Placement results

## Context

Placements receive projected results from the scoring service. See the [scoring docs](https://example.com/docs) for details.

## Business rules

- [BR-01] A placement only receives current results.
- [BR-02] Reprocessing keeps the previous version.
  - [BR-03] Nested rules keep their anchors.

## Acceptance criteria

1. [AC-01] WHEN a result is reprocessed THE SYSTEM SHALL create a new version.
2. [AC-02] WHEN the score is **missing** THE SYSTEM SHALL show `n/a`.

### [D-01] Postgres, no external queue

- [NFR-01] p95 latency under 200ms.
- [Q-01] Which SLA applies? [NEEDS CLARIFICATION]

## Checklist

- [ ] Draft reviewed
- [x] Owner assigned

## Flow

```mermaid
graph TD
  A[Result] --> B[Placement]
```

## Data

| Field | Type |
| --- | --- |
| score | number |
| version | int |

```ts
// [AC-01] inside code stays as is
const x = '[NEEDS CLARIFICATION]'
```
