# SAPJ Inventory Batch Reconciliation

Generated: 2026-11-26T09:51:11.347Z

Mode: **read only**. No historical stock, movements, reservations, or source
documents were modified.

## Result

| Classification | Batches |
|---|---:|
| Verified | 22 |
| Legacy Verified | 63 |
| Manual review required | 0 |
| Repair required | 1 |
| **Total batches** | **86** |

## Safe repair proposals

- **DX/L/25/0048**: mark movement row(s) `fe8e1508-f709-47c5-aa28-d99b5f8e5dca` superseded; retain `8e087eb8-f4f7-44e8-8f97-b0393f09a07c`. No stock quantity or source document change.

These proposals are not executable output. They do not authorize changes and
must be revalidated immediately before any later repair.

## Manual review

No batches require manual review.

## Rules applied

- Batch Creation is the only inbound stock source.
- Approved Delivery Challan is the only normal outbound stock source.
- Sales Invoice is accounting-only in the canonical architecture.
- Historical `sale` rows are traced through invoice items, linked Delivery
  Challan items, Delivery Challans, and Sales Orders before classification.
- Explicitly superseded movements remain visible as audit evidence but are
  excluded from effective physical stock.
- A unique direct-reference or document-number/batch/quantity/date match may
  verify a legacy row. Multiple candidates remain Manual Review.
- `delivery_challan_reserved` rows are reservation history, not physical
  movement.
- Active, unreleased reservations determine Reserved Quantity.
- Approved/restocked Material Returns and approved Credit Notes are return
  candidates. Where their relationship cannot be proven, the batch is sent to
  manual review.
- Signed adjustments are accepted only when their direction is mathematically
  supported by their sign or stock-before/stock-after values.
- Positive adjustments without reliable before/after evidence are ambiguous
  because the current adjustment RPC can lose an outbound sign.
- No repair is proposed for a Manual Review batch.

## Repair gate

Only rows classified as `REPAIR REQUIRED` are eligible for a proposed repair,
and only where the contradiction is mathematically provable. This report does
not perform or authorize repair. Every `MANUAL REVIEW` row requires
documentary investigation first.
