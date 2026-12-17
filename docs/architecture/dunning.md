# Dunning Architecture

This document describes the current runtime architecture of the `Dunning` area in the `Reorder` plugin.

It focuses on the implemented system, not on the original design-only plan.

## Goal

The `Dunning` area provides payment recovery for qualifying failed renewal payments.

The current implementation supports:
- tracking `dunning_case` and `dunning_attempt`
- starting dunning from payment-qualified renewal failures
- scheduler-driven retry execution
- manual Admin actions for retry and resolution
- Admin list and detail views nested under `Subscriptions`
- integration with `Renewals` and `Subscriptions`
- operational hardening through workflow locking, correlation IDs, structured logs, and scheduler summary metrics

## Architectural Overview

The implementation is split into four main layers:

1. domain module
2. workflows and scheduled job
3. admin API
4. admin UI

Each layer has a clear responsibility:

- the domain module owns `dunning_case` and `dunning_attempt`
- workflows own case creation, retry execution, manual resolution, and retry-schedule updates
- the scheduled job discovers due cases and triggers the shared retry workflow
- the admin API exposes read and mutation routes for operators
- the admin UI renders the dunning queue and case detail under the `Subscriptions` area

## 1. Domain Module

The `dunning` custom module is the owner of payment recovery state.

It contains:
- domain types
- the `dunning_case` data model
- the `dunning_attempt` data model
- the module service
- read-model utilities for Admin list, detail, and scheduler reads
- retry-schedule and error helpers
- observability helpers for logging and failure classification

Key design choices:
- one `DunningCase` is anchored to one originating `renewal_cycle_id`
- one subscription may have many historical cases, but only one active case at a time in MVP
- retry history is stored separately as `DunningAttempt`
- `Dunning` owns recovery state, while `RenewalCycle` remains the source of truth for the original renewal execution outcome

## 2. Data Model

The `dunning_case` model stores:
- aggregate identity and ownership fields
- retry lifecycle status
- retry counters and schedule snapshot
- next due retry timestamp
- latest payment error summary
- recovery or closure timestamps
- recovery reason and metadata

Core `dunning_case` fields include:
- `id`
- `subscription_id`
- `renewal_cycle_id`
- `renewal_order_id`
- `status`
- `attempt_count`
- `max_attempts`
- `retry_schedule`
- `next_retry_at`
- `last_payment_error_code`
- `last_payment_error_message`
- `last_attempt_at`
- `recovered_at`
- `closed_at`
- `recovery_reason`
- `discount_applied_at`
- `discount_percentage`
- `discount_amount`
- `discount_source` (`automatic_final_attempt` or `manual`)
- `discount_credit_line_id`
- `metadata`

The `discount_*` fields stay `null` until a dunning discount is applied. A case gets at most one dunning discount.

The `dunning_attempt` model stores:
- `id`
- `dunning_case_id`
- `attempt_no`
- `started_at`
- `finished_at`
- `status`
- `error_code`
- `error_message`
- `payment_reference`
- `charged_amount`: the order total the attempt tried to charge
- `discount_applied`: whether this attempt applied the case's dunning discount
- `customer_notified_at`: when the discount email was sent
- `notification_error`: why the discount email failed, when the discount was skipped
- `metadata`

### Indexing Strategy

The current migrations and model setup optimize dunning for:
- lookup by `subscription_id`
- lookup by `renewal_cycle_id`
- lookup by `renewal_order_id`
- filtering by `status`
- scheduler discovery by `next_retry_at`
- combined `status + next_retry_at` lookup for due retries
- attempt history lookup by `dunning_case_id`

## 3. Integration Semantics

`Dunning` is integrated with `Renewals` and `Subscriptions` in the current runtime.

The current implementation follows these rules:
- only payment-qualified renewal failures start dunning
- qualifying renewal failures are currently surfaced from payment-session, authorization, and capture failures after the renewal order exists
- `start-dunning` marks the subscription as `past_due` when entering recovery
- `run-dunning-retry` retries payment on the existing renewal order rather than re-running the whole renewal workflow
- successful recovery (`run-dunning-retry` or manual `mark-dunning-recovered`) closes the case as `recovered`, restores `past_due` subscriptions to `active`, and closes the originating renewal cycle like a first-attempt success: the cycle becomes `succeeded` (with `processed_at`, `generated_order_id`, and `last_error = null`), order links (`renewal_cycle <-> order` and `subscription <-> order`) are ensured, any `applied_pending_update_data` is applied to the subscription, `next_renewal_at` advances one cadence from `cycle.scheduled_for` (unless cancelled), `last_renewal_at` is updated, and the next upcoming `scheduled` cycle is ensured
- whenever a `failed` renewal cycle has an associated `dunning_case` (in any status, including `recovered` and `unrecovered`), the renewal scheduler and `process-renewal-cycle` / `force-renewal-cycle` reject re-execution so duplicate orders and retry loops cannot occur
- unrecovered closure leaves the originating renewal cycle as `failed` and keeps the subscription in `past_due`

Current retry classification:
- retryable failures include `insufficient_funds`, `generic_decline`, `do_not_honor`, and temporary provider/network errors
- terminal failures include `requires_more`, missing payment method or retry context, expired payment details, and other cases that require manual resolution

This means:
- `Renewals` own the failed billing event
- `Dunning` owns the later payment recovery journey
- `Subscriptions` own the operational customer lifecycle state

The implemented `Cancellation & Retention` area does not take over payment recovery ownership.

Current boundary with `Cancellation & Retention`:
- an active `DunningCase` may coexist with an active `CancellationCase`
- `Cancellation & Retention` may read dunning context for operator visibility
- `Cancellation & Retention` does not become the owner of retry schedule, retry attempts, or dunning closure state
- `past_due` subscriptions may still enter retention or final-cancel flow

This means:
- cancellation workflows may operate while dunning is active
- but dunning lifecycle state remains owned by `Dunning`
- the cancellation module does not directly mutate dunning state as part of normal case progression

## 4. Read Path

The read path is optimized for the Admin dunning queue and case detail.

Main components:
- admin route handlers under `src/api/admin/dunning`
- normalization helpers in `src/api/admin/dunning/utils.ts`
- query helpers in `src/modules/dunning/utils/admin-query.ts`
- scheduler-specific query helper in `src/modules/dunning/utils/scheduler-query.ts`

### Queue Flow

For the queue view:
1. the Admin UI sends query params to `GET /admin/dunning`
2. the route validates and normalizes query input
3. `listAdminDunningCases(...)` applies filters, sorting, pagination, and linked summary enrichment
4. the query layer reads `dunning_case` and the latest attempt status
5. the response is mapped to Admin DTOs used by the DataTable

The current queue supports:
- pagination
- search
- filtering
- sorting
- linked `subscription`, `renewal`, and `order` summaries

### Detail Flow

For the detail view:
1. the Admin UI requests `GET /admin/dunning/:id`
2. the route resolves the case through the detail query helper
3. linked subscription, renewal, and order summaries are resolved
4. full attempt history and retry schedule are mapped into the detail DTO

The detail payload represents:
- the case aggregate
- linked subscription summary
- linked renewal summary
- linked order summary
- retry schedule
- attempt history
- metadata

### Query Boundary Note

In the current runtime, `Dunning` Admin reads use scalar IDs plus query-based enrichment.

The planned module links from the original design are not yet the runtime source for Admin reads.

This means:
- `DunningCase` remains the source query root
- `subscription_id`, `renewal_cycle_id`, and `renewal_order_id` are persisted on the case
- `query.graph()` resolves linked summaries from those scalar references

## 5. Write Path

All state-changing dunning operations are routed through workflows.

Implemented mutations:
- start dunning
- run dunning retry
- mark dunning recovered
- mark dunning unrecovered
- update retry schedule

Write path pattern:
1. `Renewals`, the scheduler, or an Admin route submits workflow input
2. the workflow validates current case and subscription state
3. the workflow applies retry or resolution logic
4. the route returns the refreshed dunning detail payload for Admin mutations

This keeps business logic out of routes and centralizes mutation rules in workflows.

## 6. Workflows

The current mutation layer is built around:
- `start-dunning`
- `run-dunning-retry`
- `mark-dunning-recovered`
- `mark-dunning-unrecovered`
- `update-dunning-retry-schedule`

### Start Workflow

`start-dunning` is the entry mutation for a qualifying failed renewal payment.

It is responsible for:
- validating that the source renewal cycle failed
- validating payment-qualified failure source
- enforcing the single-active-case-per-subscription invariant
- creating or updating the active case for the same cycle
- applying the default retry schedule
- marking the subscription `past_due`

### Retry Workflow

`run-dunning-retry` is the shared payment recovery workflow used by:
- the scheduler job
- manual `retry-now`

It is responsible for:
- validating that the case is retryable
- creating a new `DunningAttempt`
- reusing the renewal order payment context
- creating a new payment session
- authorizing and capturing payment via Medusa's `capturePaymentWorkflow` (writing the `"capture"` `order_transaction`, updating `order_summary.paid_total`, and emitting `payment.captured`)
- applying a dunning discount when one is due (see [Dunning Discounts](#dunning-discounts))
- transitioning the case to `recovered`, `retry_scheduled`, or `unrecovered`
- restoring the subscription to `active` on recovery
- closing the originating renewal cycle (`succeeded`), ensuring order links, applying pending plan changes, and advancing the subscription cadence on recovery
- scheduling the next upcoming renewal cycle (`ensure-next-renewal-cycle`) when the outcome is `recovered`

Current implementation detail:
- the workflow acquires a Medusa workflow lock with key `dunning:${dunning_case_id}`
- the current lock settings are `timeout = 5` seconds and `ttl = 120` seconds
- the workflow emits correlation-aware structured operational logs

### Dunning Discounts

A dunning discount lowers the amount due on the renewal order for one retry attempt, to prevent churn.

When a discount applies:
- automatically, on the final scheduled attempt (`attempt_no >= max_attempts`), when the effective plan offer enables `rules.dunning_discount`; `max_attempts` is read at retry time, so a schedule override changes which attempt is final
- manually, on any attempt, when an Admin user sends `retry-now` with a `discount` percentage

A manual `retry-now` without a `discount` never applies the automatic discount, even on the final attempt. A case that already has a discount rejects a manual discount request with a conflict and never gets an automatic one.

How the amount is calculated:
- the discount is a percentage (integer 1–99) of the order's item subtotal (the base price, before other discounts)
- it is subtracted from the current order total, so it stacks on top of the subscription discount: base 100, offer discount 10%, dunning discount 50% charges 40
- the credit is capped at 99% of the current order total, so the amount due stays above zero

Order of operations, inside the retry attempt and before payment:
1. send an email to the customer's snapshot email through the Notification Module, on the `email` channel with the template `reorder-dunning-discount-applied`; the data includes the percentage, the discount amount, the previous amount due, and the amount to charge
2. add an order credit line (`reference = "dunning_discount"`, `reference_id = dunning_case_id`) with `createOrderCreditLinesWorkflow`; the order total, and so the retry charge, drops by the credit
3. store the discount on the case and the attempt, and write a `dunning.discount_applied` activity log event after the workflow step

If the email cannot be sent, the discount is skipped: no credit line is created, the attempt charges the full amount, and the error is stored in `dunning_attempt.notification_error`. A discounted charge is never silent. A skipped discount is not written to the activity log: it is visible on the attempt (`notification_error`, shown in the Admin attempt timeline) and in the structured operational log (`dunning.discount` with outcome `blocked`). A default Medusa install has no `email` notification provider, so merchants must configure one before dunning discounts can apply.

If the email is sent but the credit line cannot be created, the attempt is blocked so the customer is never charged more than the email said.

The credit line belongs to the renewal order, not to the attempt. If the discounted charge fails, the credit line stays and later attempts charge the discounted total.

Revenue reporting is unchanged: MRR and LTV keep using the subscription price. The scheduler summary reports `recovered_with_discount_count` and `recovered_amount`.

### Manual Resolution Workflows

The Admin-facing manual workflows are:
- `mark-dunning-recovered`
- `mark-dunning-unrecovered`
- `update-dunning-retry-schedule`

They are responsible for:
- validating allowed transitions
- acquiring the `dunning:${dunning_case_id}` workflow lock on `mark-dunning-recovered`
- recording `who / when / reason` in metadata
- updating case lifecycle state
- on `mark-dunning-recovered`, closing the originating renewal cycle, ensuring order links, applying pending plan changes, advancing subscription cadence, and scheduling the next upcoming renewal cycle (`ensure-next-renewal-cycle`)
- preserving the same domain rules used by the scheduler path

## 7. Scheduled Processing

`Dunning` is processed by the scheduled job:

- `src/jobs/process-dunning-retries.ts`

The job:
- discovers due cases in batches
- uses a coarse job lock
- executes the shared retry workflow for each case
- logs per-case outcomes
- emits a structured run summary with counters and operational metrics, including `recovered_with_discount_count` and `recovered_amount`

The scheduler does not implement a separate business flow. It reuses the same core retry logic as manual `retry-now`.

## 8. Concurrency and Operational Hardening

The current implementation hardens both scheduler and manual retry execution.

Protection currently includes:
- coarse scheduler lock through the Locking Module
- per-case workflow lock through `acquireLockStep`
- duplicate-active-case protection on dunning start
- retry guards for terminal cases, in-flight retries, not-due retries, and max-attempt exhaustion
- structured logs with correlation IDs
- scheduler summary metrics including recovery rate, fail rate, average attempts, and average time to recover
- alertable failure classification for unexpected retry and startup failures

## 9. Admin Integration

The `Dunning` UI is implemented as a nested Admin area under `Subscriptions`.

Implemented routes:
- `/app/subscriptions/dunning`
- `/app/subscriptions/dunning/:id`

This keeps `Dunning` visually aligned with the existing `Subscriptions`, `Plans & Offers`, and `Renewals` structure rather than introducing a separate top-level Admin area.

## 10. Summary

`Dunning` is now an implemented operational layer for failed renewal payment recovery.

In the current runtime:
- `Renewals` create the failed debt event
- `Dunning` recovers or closes that debt event
- `Subscriptions` reflect customer lifecycle state such as `active` and `past_due`
- `Cancellation & Retention` may coexist with dunning for the same subscription without taking over recovery ownership

The architecture keeps each domain boundary explicit while still giving operators a single, coherent Admin workspace for recurring commerce operations.
