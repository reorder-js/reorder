# Spec: Dunning & Renewal Cycle Synchronization (Issue #12 / PR #15)

> Status: **implemented** (2026-12-16). Decisions Q1–Q5 confirmed and verified across full module and HTTP integration suites.

## TLDR & Overview

Issue [#12](https://github.com/reorder-js/reorder/issues/12) reports a critical recurring-billing defect at the boundary between `Renewals` and `Dunning`:

1. **Double charge after dunning recovery:** When a renewal payment fails after order creation, `renewal_cycle.status` becomes `failed` and a `dunning_case` opens. When `run-dunning-retry` later captures payment, it marks the case `recovered` and the subscription `active`, but leaves `renewal_cycle` as `failed`, leaves `subscription.next_renewal_at` unadvanced, and does not schedule the next renewal cycle. On the next run of `process-renewal-cycles`, the scheduler selects the still-`failed`, still-due cycle, creates a second renewal order, and charges the customer twice for the same billing period.
2. **5-minute retry storm during dunning:** Because `listDueRenewalCyclesForProcessing` selects `status in [scheduled, failed]` without checking `dunning_case`, and `processRenewalCycleStep` allows `past_due` subscriptions, a renewal that fails on its due date is re-executed every 5 minutes by `process-renewal-cycles`, creating a new unpaid order and a new off-session charge attempt alongside dunning's own retry schedule.

External [PR #15](https://github.com/reorder-js/reorder/pull/15) proposed a partial fix based on `v1.1.1`, but cannot be merged as-is due to:
- merge conflicts with `main` after PR #17 (`feat/dunning-discounts`), and
- several behavioral gaps: an infinite 5-minute charge loop when a case closes as `unrecovered`, missing workflow-level guards (`process-renewal-cycle` / `force-renewal-cycle`), unapplied `applied_pending_update_data`, a post-capture status-revert hazard in `runDunningRetryStep`, incomplete cycle closure in `mark-dunning-recovered`, and missing Medusa entity links on failed-payment renewal orders.

This specification defines a complete, conflict-free implementation for `main` that resolves all identified gaps while preserving full compatibility with `Dunning Discounts` and `Pending Plan Changes`.

Roadmap alignment (`docs/roadmap/README.md`): Core reliability fix within implemented `Renewals` and `Dunning` areas (`What's Implemented Today`).

## Objectives

- Ensure a renewal period recovered via `Dunning` (automatic retry, manual `retry-now`, customer `retry-payment`, or manual `mark-recovered`) is closed as `succeeded`, linked to its order, advances the subscription cadence (including any `applied_pending_update_data`), and schedules the next upcoming `scheduled` cycle.
- Ensure `process-renewal-cycles` never re-runs any `failed` renewal cycle that has a `dunning_case` (active, `recovered`, or `unrecovered`).
- Enforce the same dunning-ownership guard inside `processRenewalCycleStep` and `forceRenewalCycleStep` (`409 Conflict`) so manual force runs or concurrent invocations cannot create duplicate orders.
- Eliminate the post-capture revert hazard in `runDunningRetryStep` (`transitionedToRetrying`).
- Guarantee Medusa entity links (`renewal_cycle <-> order` and `subscription <-> order`) exist for renewal orders that fail payment and subsequently recover.
- Integrate cleanly with `main` (including PR #17 `dunning-discounts`).

## Current Behavior & Identified Gaps

1. **Scheduler selects dunning-owned `failed` cycles (`main`):**
   - `listDueRenewalCyclesForProcessing` (`src/modules/renewal/utils/scheduler-query.ts`) filters `status: [SCHEDULED, FAILED]` and `scheduled_for <= now` with no `dunning_case` lookup.
2. **Recovery leaves `renewal_cycle` open (`main`):**
   - `runDunningRetryStep` (`src/workflows/steps/run-dunning-retry.ts`) updates `dunning_attempt`, `dunning_case`, and `subscription.status`, but never closes `renewal_cycle`, advances `next_renewal_at` / `last_renewal_at`, or runs `ensureNextRenewalCycleStep`.
3. **Merge conflicts with PR #17 (`PR #15` vs `main`):**
   - `src/workflows/run-dunning-retry.ts`, `src/workflows/steps/run-dunning-retry.ts`, `docs/architecture/dunning.md`, `docs/testing/dunning.md`, and `.agents/lessons.md` diverged on `main` when `feat/dunning-discounts` landed.
4. **`UNRECOVERED` infinite 5-minute charge loop (`PR #15`):**
   - PR #15 omits `DunningCaseStatus.UNRECOVERED` from `dunningOwnedCaseStatuses` in `scheduler-query.ts`.
   - When dunning exhausts retries or hits a permanent failure, `dunning_case` becomes `unrecovered`, `subscription.status` stays `past_due`, and `renewal_cycle.status` stays `failed`. Because `processRenewalCycleStep` allows `past_due`, the scheduler re-creates a new order and attempts a card charge every 5 minutes while `startDunningStep` returns `noop` (`!isActiveDunningCase`), looping forever until cancellation.
5. **Missing workflow-level guard (`PR #15`):**
   - `processRenewalCycleStep` and `forceRenewalCycleStep` only block `processing` and `succeeded` cycles; manual `POST /admin/renewals/:id/force` on a `failed` cycle with a `dunning_case` still creates duplicate orders and double charges.
6. **Ignored `applied_pending_update_data` (`PR #15`):**
   - PR #15's `closeRecoveredRenewalCycle` computes `next_renewal_at` from `subscription.frequency_interval` / `frequency_value` instead of `cycle.applied_pending_update_data`, and fails to apply `variant_id`, `product_snapshot`, and `pending_update_data = null` onto the subscription.
7. **Post-capture revert hazard (`main` + `PR #15`):**
   - In `runDunningRetryStep`, `transitionedToRetrying` stays `true` after `updateDunningCases({ status: RECOVERED })`. If `closeRecoveredRenewalCycle` (or `subscriptionModule.updateSubscriptions`) throws after `capturePayment`, the `catch` block reverts `dunning_case` from `recovered` back to `retry_scheduled`.
8. **Manual `mark-dunning-recovered` leaves zombie `active` subscriptions (`main` + `PR #15`):**
   - `markDunningRecoveredStep` (`src/workflows/steps/mark-dunning-recovered.ts`) sets case `recovered` and subscription `active`, leaving `renewal_cycle` `failed`, `next_renewal_at` in the past, and no future `scheduled` cycle. It also lacks the `dunning:${id}` workflow lock.
9. **Missing order links after payment-qualified renewal failure (`main` + `PR #15`):**
   - In `createRenewalOrder` (`src/workflows/steps/process-renewal-cycle.ts` lines 558–574), `link.create` for `renewal_cycle <-> order` and `subscription <-> order` runs *after* `capturePayment`, so orders whose initial payment fails never receive Medusa links.

## Confirmed Decisions

| # | Area | Decision |
|---|---|---|
| Q1 | `UNRECOVERED` dunning cases | Skip `failed` cycles that have **any** `dunning_case` (including `unrecovered`) in `listDueRenewalCyclesForProcessing`, and block them (`409 Conflict`) in `processRenewalCycleStep` / `forceRenewalCycleStep`. |
| Q2 | Manual `mark-dunning-recovered` | `markDunningRecoveredWorkflow` closes the originating `renewal_cycle` (`succeeded`), applies `applied_pending_update_data`, advances `next_renewal_at` / `last_renewal_at`, and runs `ensureNextRenewalCycleStep` inside a `dunning:${id}` lock. |
| Q3 | Workflow-level guard | Enforce a hard `409 Conflict` guard in both `forceRenewalCycleStep` and `processRenewalCycleStep` whenever a `failed` cycle has a `dunning_case` (`open`, `retry_scheduled`, `retrying`, `awaiting_manual_resolution`, `recovered`, or `unrecovered`). |
| Q4 | Pending plan changes on recovery | `closeRecoveredRenewalCycle` mirrors `processRenewalCycleStep` lines 749–781: applies `cycle.applied_pending_update_data` (`variant_id`, `frequency_interval`, `frequency_value`, `product_snapshot`, clears `pending_update_data`) and computes `next_renewal_at` from the applied cadence. |
| Q5 | Side-effect parity | **(a) Order links included:** Create `renewal_cycle <-> order` and `subscription <-> order` links right after `createOrderWorkflow` in `createRenewalOrder`, and idempotently backfill missing links during `closeRecoveredRenewalCycle`. **(b) Activity Log** and **(c) Analytics incremental rebuild** on recovery are explicitly out of scope for this change. |

## Proposed Architecture & Data Model

### Database Schema & Migrations
- **No migrations required.** All persistence columns (`renewal_cycle.status`, `processed_at`, `generated_order_id`, `applied_pending_update_data`, `last_error`, `subscription.next_renewal_at`, `last_renewal_at`, `variant_id`, `frequency_interval`, `frequency_value`, `product_snapshot`, `pending_update_data`, and `dunning_case` fields + `IDX_dunning_case_renewal_cycle_id`) already exist.

### 1. Read-Only Dunning Ownership Helper (`src/modules/renewal/utils/dunning-ownership.ts`)
Keep cross-module reads read-only via `ContainerRegistrationKeys.QUERY`, usable from both `scheduler-query.ts` (module layer) and renewal workflows:

- **`DunningCaseOwnershipRecord`:** `{ id: string; renewal_cycle_id: string; status: DunningCaseStatus }`
- **`DUNNING_OWNED_CASE_STATUSES`:** All `DunningCaseStatus` values (`OPEN`, `RETRY_SCHEDULED`, `RETRYING`, `AWAITING_MANUAL_RESOLUTION`, `RECOVERED`, `UNRECOVERED`). Any non-deleted `dunning_case` attached to a `failed` renewal cycle means that cycle entered payment recovery and must not be re-executed by `Renewals`.
- **`listDunningCasesByRenewalCycleIds(container, cycleIds: string[])`:** Batch `query.graph` on `entity: "dunning_case"`, `fields: ["id", "renewal_cycle_id", "status"]`, `filters: { renewal_cycle_id: cycleIds, status: [...DUNNING_OWNED_CASE_STATUSES] }`. Returns `Map<string, DunningCaseOwnershipRecord>`.
- **`findDunningCaseForRenewalCycle(container, cycleId: string)`:** Convenience single-cycle lookup returning `DunningCaseOwnershipRecord | null`.

### 2. Scheduler Query (`src/modules/renewal/utils/scheduler-query.ts`)
In `listDueRenewalCyclesForProcessing`:
- Keep the existing `query.graph` query on `renewal_cycle` (`status: [SCHEDULED, FAILED]`, `scheduled_for <= now`, pagination) and `isApprovalEligible` filter.
- Collect `id`s of `approvalEligibleCycles` where `status === RenewalCycleStatus.FAILED`.
- Call `listDunningCasesByRenewalCycleIds(container, failedCycleIds)` and filter out any cycle present in the map.
- `FAILED` cycles with **no** `dunning_case` (e.g., pre-order failures like missing `cart_id`, fixed later) remain eligible for scheduled retry.

### 3. Workflow Guard & Error Classification
- **`src/modules/renewal/utils/errors.ts`:** Add:
  ```ts
  dunningOwned(renewalCycleId: string, dunningCaseId: string, dunningStatus: string) {
    return new MedusaError(
      MedusaError.Types.CONFLICT,
      `Renewal '${renewalCycleId}' is managed by dunning case '${dunningCaseId}' (${dunningStatus}) and cannot be re-run`
    )
  }
  ```
  (Mapped automatically to HTTP `409 Conflict` by `mapRenewalAdminRouteError`.)
- **`src/modules/renewal/utils/observability.ts`:**
  - Extend `RenewalFailureKind` with `"dunning_owned"`.
  - Match `"is managed by dunning case"` in `classifyRenewalFailure` -> `"dunning_owned"`.
  - Exclude `"dunning_owned"` in `isAlertableRenewalFailure` alongside `"already_processing"` and `"duplicate_execution"` so blocked concurrent/force attempts emit warnings without paging alerts.
- **`src/workflows/steps/process-renewal-cycle.ts`:**
  - Right after checking `PROCESSING` and `SUCCEEDED`, if `cycle.status === RenewalCycleStatus.FAILED`, call `findDunningCaseForRenewalCycle(container, cycle.id)`. If present, throw `renewalErrors.dunningOwned(cycle.id, dunningCase.id, dunningCase.status)`.
  - Notice this runs **before** creating a `RenewalAttempt`, **before** changing `cycle.status` to `PROCESSING`, and **before** `createRenewalOrder`.
- **`src/workflows/steps/force-renewal-cycle.ts`:**
  - Right after validating `cycle.status` (`SCHEDULED | FAILED`) and approval requirements — and **before** writing `ActivityLogEventType.RENEWAL_FORCE_REQUESTED` or calling `processRenewalCycleWorkflow` — if `cycle.status === RenewalCycleStatus.FAILED`, call `findDunningCaseForRenewalCycle(container, cycle.id)` and throw `renewalErrors.dunningOwned(...)` when found. This prevents orphan `RENEWAL_FORCE_REQUESTED` log entries on blocked force attempts.

### 4. Immediate Order Linking in `createRenewalOrder` (`src/workflows/steps/process-renewal-cycle.ts`)
- Extract `ensureRenewalOrderLinks(container, { renewal_cycle_id, subscription_id, order_id })` (shared with `closeRecoveredRenewalCycle`):
  - Queries `renewal_cycle` (`fields: ["id", "order.id"]`, `filters: { id: [renewal_cycle_id] }`) and `subscription` (`fields: ["id", "orders.id"]`, `filters: { id: [subscription_id] }`).
  - Calls `link.create(...)` only for missing links (`[RENEWAL_MODULE]: { renewal_cycle_id } <-> [Modules.ORDER]: { order_id }` and `[SUBSCRIPTION_MODULE]: { subscription_id } <-> [Modules.ORDER]: { order_id }`).
- In `createRenewalOrder`: invoke `ensureRenewalOrderLinks` right after `createOrderWorkflow` returns `order` (before payment collection/session/authorization/capture). This ensures any renewal order created before a payment-qualified failure is already linked to both the cycle and subscription.

### 5. Shared Recovery Closure Helper (`src/workflows/utils/close-recovered-renewal-cycle.ts`)
```ts
export type CloseRecoveredRenewalCycleInput = {
  renewal_cycle_id: string | null
  renewal_order_id: string | null
  subscription: {
    id: string
    status: SubscriptionStatus
    variant_id: string
    frequency_interval: SubscriptionFrequencyInterval
    frequency_value: number
    next_renewal_at: Date | string | null
    cancelled_at: Date | string | null
    product_snapshot: SubscriptionProductSnapshot
    pending_update_data: SubscriptionPendingUpdateData | null
  }
  finished_at: Date
}
```
Behavior of `closeRecoveredRenewalCycle(container, input)`:
1. If `!input.renewal_cycle_id`, return `{ updated_cycle: false, previous_cycle: null, previous_subscription: null }`.
2. Load `cycle` via `renewalModule.retrieveRenewalCycle(input.renewal_cycle_id)`.
3. Compute `resolvedOrderId = input.renewal_order_id ?? cycle.generated_order_id ?? null`.
4. If `resolvedOrderId`, call `ensureRenewalOrderLinks(container, { renewal_cycle_id: cycle.id, subscription_id: input.subscription.id, order_id: resolvedOrderId })`.
5. If `cycle.status === RenewalCycleStatus.SUCCEEDED`, return `{ updated_cycle: false, previous_cycle: null, previous_subscription: null }` (idempotent no-op on cycle and subscription cadence).
6. Snapshot `previous_cycle` and `previous_subscription` (for workflow compensation when used in `markDunningRecoveredStep`).
7. Update `renewal_cycle`:
   - `status: RenewalCycleStatus.SUCCEEDED`
   - `processed_at: input.finished_at`
   - `generated_order_id: resolvedOrderId`
   - `last_error: null`
8. Resolve pending plan changes (`appliedChanges = cycle.applied_pending_update_data`), mirroring `processRenewalCycleStep` lines 749–781:
   - `nextVariantId = appliedChanges?.variant_id ?? input.subscription.variant_id`
   - `nextInterval = appliedChanges?.frequency_interval ?? input.subscription.frequency_interval`
   - `nextValue = appliedChanges?.frequency_value ?? input.subscription.frequency_value`
   - `nextProductSnapshot = appliedChanges ? { ...input.subscription.product_snapshot, variant_id: appliedChanges.variant_id, variant_title: appliedChanges.variant_title, sku: input.subscription.pending_update_data?.sku ?? input.subscription.product_snapshot.sku } : input.subscription.product_snapshot`
   - `nextPendingUpdateData = shouldClearPendingUpdate ? null : input.subscription.pending_update_data` (clearing `pending_update_data` only when it matches `appliedChanges`, preserving any newer scheduled change)
   - `computedNextRenewalAt = addSubscriptionCadence(new Date(cycle.scheduled_for), nextInterval, nextValue)`
   - Guard cancelled subscriptions:
     - If `input.subscription.status === SubscriptionStatus.CANCELLED || Boolean(input.subscription.cancelled_at)`, keep `next_renewal_at: null`.
     - Else set `next_renewal_at: computedNextRenewalAt`.
9. Update `subscription` with `variant_id`, `frequency_interval`, `frequency_value`, `product_snapshot`, `pending_update_data`, `next_renewal_at`, and `last_renewal_at: input.finished_at`.
10. Return `{ updated_cycle: true, previous_cycle, previous_subscription }`.

### 6. Dunning Retry Workflow (`src/workflows/run-dunning-retry.ts` & `src/workflows/steps/run-dunning-retry.ts`)
- **`src/workflows/steps/run-dunning-retry.ts`:**
  - Extend `SubscriptionRecord` with `frequency_interval`, `frequency_value`, `next_renewal_at`, `cancelled_at`, `pending_update_data`.
  - Add `subscription_id: string` to `RunDunningRetryStepOutput` across all 4 return paths (`recovered`, permanent `unrecovered`, schedule-exhausted `unrecovered`, `retry_scheduled`).
  - Set `transitionedToRetrying = false` immediately after every terminal/rescheduled `dunningModule.updateDunningCases(...)` call (`RECOVERED`, `UNRECOVERED`, `RETRY_SCHEDULED`) so post-transition updates (`subscriptionModule.updateSubscriptions` or `closeRecoveredRenewalCycle`) can never cause the `catch` block to revert a captured recovery back to `RETRY_SCHEDULED`.
  - In `outcome.kind === "recovery"`: after updating `attempt`, `dunningCase` (`RECOVERED`), and `subscription.status` (`ACTIVE`), call `closeRecoveredRenewalCycle(...)`.
- **`src/workflows/run-dunning-retry.ts`:**
  - Keep PR #17's lock order and discount logging intact:
    1. `acquireLockStep({ key: lockKey, timeout: 5, ttl: 120 })`
    2. `const result = runDunningRetryStep(input)`
    3. `when({ result }, ({ result }) => result.outcome === "recovered").then(() => { ensureNextRenewalCycleStep(...) })` (inside the dunning lock so concurrent retries/manual actions cannot race with next-cycle creation)
    4. `releaseLockStep({ key: lockKey })`
    5. `when({ result }, ({ result }) => Boolean(result.discount)).then(() => { createSubscriptionLogEventStep(...) })`

### 7. Manual Mark-Recovered Workflow (`src/workflows/mark-dunning-recovered.ts` & `src/workflows/steps/mark-dunning-recovered.ts`)
- **`src/workflows/steps/mark-dunning-recovered.ts`:**
  - Expand `SubscriptionRecord` and `DunningCaseRecord` to include `renewal_cycle_id`, `renewal_order_id`, and the subscription fields required by `closeRecoveredRenewalCycle`.
  - After updating `dunningCase` (`RECOVERED`) and `subscription.status` (`ACTIVE` when `PAST_DUE`), invoke `closeRecoveredRenewalCycle(...)`.
  - Keep the returned `StepResponse` value as `updatedCase` (preserving API/caller compatibility), and expand `Compensation` to restore `previous_case`, `previous_subscription` (full field snapshot whenever subscription was modified by either status restoration or `closeRecoveredRenewalCycle`), and `previous_cycle` (when `previous_cycle` was updated).
- **`src/workflows/mark-dunning-recovered.ts`:**
  - Wrap with `acquireLockStep` / `releaseLockStep` on `dunning:${input.dunning_case_id}` (`timeout: 5, ttl: 120`).
  - Run `ensureNextRenewalCycleStep({ subscription_id: result.subscription_id })` inside the lock after `markDunningRecoveredStep` and before `releaseLockStep`.

### 8. Out of Scope
- Emitting `dunning.recovered` / `renewal.succeeded` to `Activity Log` on dunning recovery (Q5(b) excluded).
- Running incremental `rebuildAnalyticsDailySnapshotsWorkflow` inside `runDunningRetryWorkflow` or `markDunningRecoveredWorkflow` (Q5(c) excluded).
- Refactoring `process-renewal-cycles.ts` batch pagination loop for non-dunning `SCHEDULED` transitions.

## Step-by-Step Implementation Plan

### Phase 1: Renewal Ownership Helper, Error/Observability, and Scheduler Filter
- [x] Add `src/modules/renewal/utils/dunning-ownership.ts` with `DUNNING_OWNED_CASE_STATUSES`, `listDunningCasesByRenewalCycleIds`, and `findDunningCaseForRenewalCycle`.
- [x] Update `src/modules/renewal/utils/errors.ts` (`dunningOwned`) and `src/modules/renewal/utils/observability.ts` (`"dunning_owned"` classification, non-alertable).
- [x] Update `src/modules/renewal/utils/scheduler-query.ts` to filter out `FAILED` cycles present in `listDunningCasesByRenewalCycleIds`.

### Phase 2: Workflow Guards, Order Linking, and Recovery Closure
- [x] Add `src/workflows/utils/ensure-renewal-order-links.ts` (idempotent `link.list` check + `link.create` for `renewal_cycle <-> order` and `subscription <-> order`).
- [x] Update `src/workflows/steps/process-renewal-cycle.ts` to enforce `dunningOwned` guard on `FAILED` cycles before attempt creation, and invoke `ensureRenewalOrderLinks` right after `createOrderWorkflow` succeeds.
- [x] Update `src/workflows/steps/force-renewal-cycle.ts` to enforce `dunningOwned` guard on `FAILED` cycles before logging `RENEWAL_FORCE_REQUESTED`.
- [x] Add `src/workflows/utils/close-recovered-renewal-cycle.ts` supporting `applied_pending_update_data`, cancelled-subscription `next_renewal_at` preservation, cadence advance from `cycle.scheduled_for`, and `ensureRenewalOrderLinks`.
- [x] Update `src/workflows/steps/run-dunning-retry.ts` and `src/workflows/run-dunning-retry.ts` (merge-clean with PR #17 dunning discounts, reset `transitionedToRetrying = false`, call `closeRecoveredRenewalCycle`, expose `subscription_id`, schedule next cycle via `ensureNextRenewalCycleStep`).
- [x] Update `src/workflows/steps/mark-dunning-recovered.ts` and `src/workflows/mark-dunning-recovered.ts` (add lock, call `closeRecoveredRenewalCycle`, expand compensation, schedule next cycle via `ensureNextRenewalCycleStep`).

### Phase 3: Documentation & Lessons Sync
- [x] Update `docs/architecture/dunning.md`, `docs/architecture/renewals.md`, `docs/testing/dunning.md`, and `docs/testing/renewals.md`.
- [x] Record the rule in `.agents/lessons.md`.

### Phase 4: Integration Tests & Validation
- [x] Update `integration-tests/http/dunning-workflows.spec.ts` (recovery closes cycle, applies pending changes, schedules next cycle; temporary/unrecovered leaves cycle `failed` with no upcoming cycle; `markDunningRecoveredWorkflow` closes cycle and schedules next cycle; synthetic `ord_*` test IDs verify graceful behavior).
- [x] Update `integration-tests/http/renewals-workflows.spec.ts` (scheduler discovery skips `failed` cycles across all 6 `DunningCaseStatus` values including `unrecovered`, while picking up `failed` cycles with no case and `scheduled` cycles; `processRenewalCycleWorkflow` and `forceRenewalCycleWorkflow` reject dunning-owned `failed` cycles with `409 Conflict` without creating attempts/orders/force logs).
- [x] Update `integration-tests/http/dunning-smoke.spec.ts` (end-to-end failed renewal -> dunning -> recovery -> scheduler skips both before and after recovery, order created once, links present, and `unrecovered` remains blocked in scheduler and `forceRenewalCycleWorkflow`).
- [x] Verify existing `integration-tests/http/dunning-discounts.spec.ts` and `integration-tests/http/dunning-routes.spec.ts` continue to pass without regressions.

## Verification & Testing

Run after building the plugin (`corepack yarn build`, since HTTP integration specs load from `.medusa/server`):

1. `corepack yarn build`
2. Focused HTTP integration specs:
   - `TEST_TYPE=integration:http npx jest integration-tests/http/dunning-workflows.spec.ts integration-tests/http/dunning-discounts.spec.ts integration-tests/http/dunning-routes.spec.ts integration-tests/http/dunning-smoke.spec.ts integration-tests/http/renewals-workflows.spec.ts`
3. Full HTTP and module integration test suites before completion:
   - `corepack yarn test:integration:http`
   - `corepack yarn test:integration:modules`
