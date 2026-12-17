# Spec: Renewal Subscription Discount (Issue #13)

> Status: **approved** (2026-12-16). Design decisions confirmed; ready for implementation on `main`.

## TLDR & Overview

Issue [#13](https://github.com/reorder-js/reorder/issues/13) reports that recurring subscription discounts are applied only to the initial checkout order and dropped on every subsequent renewal order:

- At store checkout (`sync-subscription-cart-pricing` + `label-subscription-order-adjustments`), the cart line item receives a `subscription_discount` adjustment (`provider_id: "subscription_discount"`, `code: "subscription_discount"`, `description: "Subscription discount"`, `is_tax_inclusive: true`), and `validate-subscription-cart` / `create-subscription-record` persist the discount context on `subscription.pricing_snapshot`.
- During renewal execution (`src/workflows/steps/process-renewal-cycle.ts`), `createRenewalOrder` creates each renewal order from catalog prices via `createOrderWorkflow` without re-applying the subscription discount, so `loadOrderTotal` and payment collection charge full catalog price from renewal #2 onwards.

External [PR #14](https://github.com/reorder-js/reorder/pull/14) proposed a patch based on an older `main`, but has merge conflicts (with #12 / `.agents/lessons.md`) and leaves several critical gaps:
1. Tax-exclusive pricing mismatch: computes discounts from `unit_price * quantity` instead of `items.original_total`, while still setting `is_tax_inclusive: true`.
2. Stale `order_summary` in Postgres: `upsertOrderLineItemAdjustments` does not update `order_summary.totals` (`current_order_total`, `original_order_total`, `pending_difference`, `accounting_total`).
3. Stale `pricing_snapshot` after plan/frequency/variant changes (`pending_update_data`): `processRenewalCycleStep` and `closeRecoveredRenewalCycle` update `variant_id`, cadence, and `product_snapshot`, leaving the original `pricing_snapshot` frozen.
4. Insufficient test realism: mocks `createOrderWorkflow` and `createOrUpdateOrderPaymentCollectionWorkflow`, leaving real tax calculation, `PaymentCollection` amounts, and `order_summary` unverified.

This specification defines a clean, conflict-free implementation for Issue #13 on `main` (strictly scoped to #13; Issue #16 is explicitly out of scope).

Roadmap alignment (`docs/roadmap/README.md`): Core billing reliability fix within implemented `Subscriptions`, `Plans & Offers`, `Renewals`, and `Dunning` domains (`What's Implemented Today`).

## Objectives

- Re-apply the subscription discount onto every renewal order as an order line item adjustment matching checkout (`provider_id = "subscription_discount"`, `code = "subscription_discount"`, `description = "Subscription discount"`, `is_tax_inclusive = true`).
- Match checkout discount math for both tax-inclusive and tax-exclusive pricing using `items.original_total` with fallback to `unit_price * quantity`, shared through a single pure helper used by both checkout and renewals.
- Keep persisted `order_summary` rows synchronized with the discounted order totals (`current_order_total`, `original_order_total`, `pending_difference`, `accounting_total`, and `raw_*`).
- Refresh `subscription.pricing_snapshot` when an effective plan/frequency/variant change (`appliedPendingChanges`) is applied during renewal execution (including `skip_next_cycle: true`) or recovered via `Dunning` (`closeRecoveredRenewalCycle`), while preserving `subscription.pricing_snapshot` on unchanged renewals.
- Preserve immediate `ensureRenewalOrderLinks` ordering from #12 before discount application and guard against duplicate `subscription_discount` adjustments.
- Cover all scenarios with unit tests and real `createOrderWorkflow` + `createOrUpdateOrderPaymentCollectionWorkflow` HTTP integration tests.

## Confirmed Decisions

1. **Tax-exclusive discount basis:** Renewal discounts use the same gross-basis math as checkout (`sync-subscription-cart-pricing`): percentage and fixed discounts are calculated against `item.original_total` (gross line total including taxes, falling back to `unit_price * quantity` when `original_total` is unavailable) with `is_tax_inclusive: true`. Order 1 and Order 2+ produce identical totals in both tax-inclusive and tax-exclusive regions.
2. **Plan/frequency change (`pending_update_data`) pricing refresh:** When `appliedPendingChanges` takes effect on a cycle, `Plans & Offers` effective config (`resolveProductSubscriptionConfig`) is used to derive the new `pricing_snapshot` (which may be `null` if the new frequency/variant has no discount). That snapshot is applied to the cycle's renewal order and persisted back to `subscription.pricing_snapshot` upon cycle completion (or dunning recovery). Unchanged renewals keep `subscription.pricing_snapshot` untouched.
3. **Scope boundary:** Issue #16 (`capturePaymentWorkflow` vs `paymentModule.capturePayment`) and PR #18 (`locked_price`) are excluded from this change. Resolving the effective snapshot through a dedicated helper keeps future integration clean.

## Proposed Architecture & Data Model

### Database Schema & Migrations
- **No migrations required.** `subscription.pricing_snapshot`, `renewal_cycle.metadata`, `order_line_item_adjustment`, and `order_summary` already exist.

### 1. Shared Subscription Pricing Helpers (`src/modules/subscription/utils/pricing-snapshot.ts`)
Pure, side-effect-free helpers shared across checkout (`validate-subscription-cart`, `sync-subscription-cart-pricing`), renewals (`process-renewal-cycle`, `renewal-subscription-discount`), and dunning cycle recovery (`close-recovered-renewal-cycle`):
- `roundSubscriptionCurrency(amount: number): number` (`Math.round(amount * 100) / 100`).
- `buildSubscriptionPricingSnapshot(discounts: PlanOfferDiscountPerFrequency[], interval: SubscriptionFrequencyInterval, value: number): SubscriptionPricingSnapshot | null`.
- `calculateSubscriptionDiscountAmount(pricingSnapshot: Pick<SubscriptionPricingSnapshot, "discount_type" | "discount_value"> | null | undefined, lineGrossTotal: number): number`:
  - Rejects non-positive / non-finite values and unknown `discount_type`.
  - `"percentage"`: `roundSubscriptionCurrency(Math.min(lineGrossTotal, (lineGrossTotal * discountValue) / 100))`.
  - `"fixed"`: `roundSubscriptionCurrency(Math.min(lineGrossTotal, discountValue))`.

### 2. Renewal Discount Application & Summary Sync (`src/workflows/utils/renewal-subscription-discount.ts`)
`applySubscriptionDiscountToRenewalOrder(container, orderId, pricingSnapshot)`:
1. Return early if `!pricingSnapshot?.discount_type || !(Number(pricingSnapshot.discount_value ?? 0) > 0)`.
2. Query `order` via `query.graph` requesting `"id"`, `"total"`, `"items.id"`, `"items.unit_price"`, `"items.original_total"`, `"items.detail.quantity"`, `"items.adjustments.id"`, `"items.adjustments.provider_id"`, `"items.adjustments.code"`. Including `"total"` causes Medusa's Order Module (`shouldIncludeTotals`) to compute `items.original_total` with tax lines included.
3. For each item:
   - Skip if an adjustment already has `provider_id === "subscription_discount"` or `code === "subscription_discount"`.
   - Compute `lineGrossTotal`: use `Number(item.original_total)` when finite and `> 0`, otherwise fallback to `roundSubscriptionCurrency(unitPrice * Math.max(1, quantity))`.
   - Compute `amount = calculateSubscriptionDiscountAmount(pricingSnapshot, lineGrossTotal)`; skip if `!(amount > 0)`.
   - Prepare adjustment `{ item_id: item.id, amount, is_tax_inclusive: true, description: "Subscription discount", code: "subscription_discount", provider_id: "subscription_discount" }`.
4. If no adjustments, return early.
5. Persist via `orderModule.upsertOrderLineItemAdjustments(adjustments)`.
6. Synchronize `order_summary` via `syncRenewalOrderSummary(container, orderModule, orderId)`:
   - Guard on `typeof orderModule.listOrderSummaries === "function" && typeof orderModule.updateOrderSummaries === "function"`.
   - Re-query `order` via `query.graph` with `"id"`, `"version"`, `"total"`, `"original_total"`, `"credit_line_total"`, `"summary"`.
   - Load matching `order_summary` rows via `orderModule.listOrderSummaries({ order_id: orderId, version: order.version ?? 1 })`.
   - Update `totals` using `BigNumber` and `createRawPropertiesFromBigNumber` from `@medusajs/framework/utils`, setting `current_order_total`, `original_order_total`, `credit_line_total`, `pending_difference`, and `accounting_total` while preserving `transaction_total`, `paid_total`, and `refunded_total`.

### 3. Renewal Execution (`src/workflows/steps/process-renewal-cycle.ts`)
- Add `pricing_snapshot: SubscriptionPricingSnapshot | null` to `SubscriptionRecord`.
- Extend `resolveAppliedPendingChanges(...)` to also return `next_pricing_snapshot` computed via `buildSubscriptionPricingSnapshot(effectiveConfig.discount_per_frequency, pending.frequency_interval, pending.frequency_value)`.
- Determine `effectivePricingSnapshot = pendingResolution ? pendingResolution.next_pricing_snapshot : subscription.pricing_snapshot`.
- When `pendingResolution !== null`, persist `applied_pricing_snapshot: pendingResolution.next_pricing_snapshot` in `cycle.metadata` alongside the `PROCESSING` transition so dunning recovery has the exact applied snapshot.
- In `createRenewalOrder(...)`, call `await applySubscriptionDiscountToRenewalOrder(container, order.id, effectivePricingSnapshot)` right after `ensureRenewalOrderLinks(...)` and before `loadOrderTotal(...)`.
- On renewal success, when `pendingResolution !== null`, update `subscription.pricing_snapshot` to `effectivePricingSnapshot` (covers both order-creating cycles and `skip_next_cycle: true` cycles).

### 4. Dunning Recovery Alignment (`src/workflows/utils/close-recovered-renewal-cycle.ts`, `run-dunning-retry.ts`, `mark-dunning-recovered.ts`)
- Add `pricing_snapshot: SubscriptionPricingSnapshot | null` to `CloseRecoveredRenewalCycleSubscription`, `previous_subscription`, `run-dunning-retry.ts`'s `SubscriptionRecord`, and `mark-dunning-recovered.ts` compensation.
- In `closeRecoveredRenewalCycle`, when `appliedPendingChanges` is present:
  - Resolve `nextPricingSnapshot` from `cycle.metadata.applied_pricing_snapshot` when the `"applied_pricing_snapshot"` key exists in `cycle.metadata`, or fall back to resolving `resolveProductSubscriptionConfig` + `buildSubscriptionPricingSnapshot`.
  - Include `pricing_snapshot: nextPricingSnapshot` in `subscriptionModule.updateSubscriptions(...)`.

## Step-by-Step Implementation Plan

### Phase 1: Shared Subscription Pricing Helpers
- [ ] Create `src/modules/subscription/utils/pricing-snapshot.ts` with `roundSubscriptionCurrency`, `buildSubscriptionPricingSnapshot`, and `calculateSubscriptionDiscountAmount`.
- [ ] Refactor `src/workflows/steps/validate-subscription-cart.ts` and `src/workflows/steps/sync-subscription-cart-pricing.ts` to use the shared helpers.

### Phase 2: Renewal Discount Application & Workflow Integration
- [ ] Create `src/workflows/utils/renewal-subscription-discount.ts` (`applySubscriptionDiscountToRenewalOrder` + `syncRenewalOrderSummary`).
- [ ] Update `src/workflows/steps/process-renewal-cycle.ts` (`SubscriptionRecord`, `resolveAppliedPendingChanges`, `cycle.metadata.applied_pricing_snapshot`, `createRenewalOrder`, and `subscription.pricing_snapshot` update on plan change).
- [ ] Update `src/workflows/utils/close-recovered-renewal-cycle.ts`, `src/workflows/steps/run-dunning-retry.ts`, and `src/workflows/steps/mark-dunning-recovered.ts` to keep `pricing_snapshot` synchronized on recovered plan-change cycles.

### Phase 3: Documentation, Lessons, and Tests
- [ ] Update `docs/architecture/renewals.md`, `docs/testing/renewals.md`, and `.agents/lessons.md`.
- [ ] Add unit tests in `src/modules/subscription/__tests__/pricing-snapshot.spec.ts`.
- [ ] Update `integration-tests/helpers/subscription-fixtures.ts` (`pricing_snapshot` option) and add `integration-tests/http/renewals-subscription-discount.spec.ts`.
- [ ] Run `corepack yarn build`, `npx tsc --noEmit`, module tests, and full HTTP integration suites.

## Verification & Testing

- Unit tests (`pricing-snapshot.spec.ts`): percentage, fixed, capped fixed, >100% clamp, non-positive / invalid types, frequency snapshot resolution.
- HTTP integration tests (`renewals-subscription-discount.spec.ts`) using **real** `createOrderWorkflow` and **real** `createOrUpdateOrderPaymentCollectionWorkflow` (with only external payment provider session/authorize/capture mocked):
  1. Tax-inclusive percentage discount: adjustment shape, `order.total`, real `PaymentCollection.amount`, and DB `order_summary.totals`.
  2. Tax-exclusive percentage discount: gross-basis calculation matching checkout (`original_total`), `order.total`, `PaymentCollection.amount`, and `order_summary.totals`.
  3. Fixed discount and tax-exclusive fixed discount capped to line total (`order.total === 0` skips payment collection).
  4. Quantity > 1 (`items.detail.quantity` / `items.original_total`).
  5. `pricing_snapshot: null` charges full catalog price.
  6. Idempotency: existing `subscription_discount` adjustment is not duplicated.
  7. Pending plan change (`pending_update_data`): updates order discount and persists new `subscription.pricing_snapshot` (both to a new discount and to `null` when new frequency has no discount).
  8. Dunning recovery on a failed discounted plan-change renewal preserves order discount in dunning and updates `subscription.pricing_snapshot` upon recovery.
