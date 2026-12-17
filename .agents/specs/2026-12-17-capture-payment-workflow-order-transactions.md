# Spec: Capture Renewal and Dunning Payments via `capturePaymentWorkflow` (Issue #16)

> Status: **implemented** (2026-12-17). Open questions `Q1`–`Q3` confirmed with user (all recommended options selected) and verified across full typecheck, plugin build, and HTTP integration suites.

## TLDR & Overview

Issue [#16](https://github.com/reorder-js/reorder/issues/16) reports that off-session payments captured during subscription renewals and dunning retries bypass Medusa's `capturePaymentWorkflow` and call `paymentModule.capturePayment(...)` directly:

- `src/workflows/steps/process-renewal-cycle.ts` (`createRenewalOrder`) calls `paymentModule.authorizePaymentSession(...)` and then `paymentModule.capturePayment({ payment_id: payment.id, amount: payment.amount })`.
- `src/workflows/steps/run-dunning-retry.ts` (`executePaymentRetry`) calls `paymentModule.authorizePaymentSession(...)` and then `paymentModule.capturePayment({ payment_id: payment.id, amount: payment.amount })`.

Because `paymentModule.capturePayment(...)` only writes to the Payment Module, Medusa never executes the Order Module and event steps of `capturePaymentWorkflow` (`@medusajs/medusa/core-flows`):

1. No `order_transaction` row (`reference: "capture"`, `reference_id: capture.id`) is written for the renewal order.
2. `OrderModuleService.addOrderTransactions_` (`updateOrderPaidRefundableAmount_`) never runs, so persisted `order_summary` totals (`paid_total`, `transaction_total`, `pending_difference`) remain unpaid (`paid_total = 0`).
3. `PaymentEvents.CAPTURED` (`"payment.captured"`) is never emitted.

Roadmap alignment (`docs/roadmap/README.md`): Core payment and order integrity fix within implemented `Renewals` and `Dunning` areas (`What's Implemented Today`).

## Objectives

- Route both renewal (`process-renewal-cycle.ts`) and dunning retry (`run-dunning-retry.ts`) payment captures through `capturePaymentWorkflow(container).run(...)`.
- Guarantee every captured renewal and dunning order receives its `"capture"` `order_transaction`, synchronized `order_summary` (`paid_total`, `pending_difference`, `transaction_total`), and `payment.captured` event — for both manual-capture providers and auto-capture providers (where `authorizePaymentSession` already captured the payment).
- Preserve all failure classification and dunning escalation guarantees when `capturePaymentWorkflow` throws a serialized workflow error object instead of an `Error` instance (closing an existing error-extraction gap in `run-dunning-retry.ts`).
- Keep existing mocked integration suites safe and add real `pp_system_default` integration tests that verify `order.transactions`, `order_summary`, `PaymentEvents.CAPTURED`, and capture failure handling end to end.

## Confirmed Decisions

1. **`captured_by` parameter (`Q1`)**: Omit `captured_by` (`{ payment_id: payment.id, amount: payment.amount }`) across all off-session renewal and dunning captures, matching Medusa's `processPaymentWorkflow` and keeping customer-initiated `retry-payment` flows clean. Audit attribution remains tracked via `triggered_by` / `actor_id` in renewal/dunning attempts and activity logs.
2. **Test strategy (`Q2`)**:
   - Mock `capturePaymentWorkflow` in the 4 dunning suites that already mock `createOrUpdateOrderPaymentCollectionWorkflow` (`dunning-workflows.spec.ts`, `dunning-discounts.spec.ts`, `dunning-smoke.spec.ts`, `dunning-routes.spec.ts`) so `capturePaymentWorkflow` never queries `order_payment_collection` with `payment_collection_id: undefined`.
   - Update `setupPaymentExecution` in `renewals-subscription-discount.spec.ts` (which uses real orders and real `createOrUpdateOrderPaymentCollectionWorkflow`) so `captureSpy` returns `payment_collection_id` and `captures`, enabling real `capturePaymentWorkflow` `order_transaction` creation and `order_summary.paid_total` updates.
   - Add dedicated real-DB HTTP integration tests using `pp_system_default` (zero mocks on `capturePaymentWorkflow`) for both `processRenewalCycleWorkflow` and `runDunningRetryWorkflow` verifying `order.transactions`, `order_summary`, `PaymentEvents.CAPTURED`, auto-capture idempotency, and capture failure classification.
3. **Scope (`Q3`)**: Forward-only fix at capture time (`process-renewal-cycle` and `run-dunning-retry`); no database migration or historical order backfill.

## Proposed Architecture & Data Model

### Database Schema & Migrations
- **No migrations required.** `order_transaction` and `order_summary` are core Medusa Order Module tables.

### 1. Renewal Payment Capture (`src/workflows/steps/process-renewal-cycle.ts`)
- Import `capturePaymentWorkflow` from `@medusajs/medusa/core-flows`.
- In `createRenewalOrder`, replace:
  ```ts
  await paymentModule.capturePayment({
    payment_id: payment.id,
    amount: payment.amount,
  })
  ```
  with:
  ```ts
  await capturePaymentWorkflow(container).run({
    input: {
      payment_id: payment.id,
      amount: payment.amount,
    },
  })
  ```
- Keep the surrounding `if (payment?.id) { try { ... } catch (error) { throw createPaymentQualifiedRenewalError(error, "payment_capture", order.id) } }`, which already handles both `Error` instances and serialized workflow error objects via `getRenewalErrorMessage(error)`.

### 2. Dunning Payment Capture & Error Extraction (`src/workflows/steps/run-dunning-retry.ts`)
- Import `capturePaymentWorkflow` from `@medusajs/medusa/core-flows`.
- In `executePaymentRetry`, replace:
  ```ts
  await paymentModule.capturePayment({
    payment_id: payment.id,
    amount: payment.amount,
  })
  ```
  with:
  ```ts
  await capturePaymentWorkflow(container).run({
    input: {
      payment_id: payment.id,
      amount: payment.amount,
    },
  })
  ```
- Harden `classifyPaymentRetryFailure(error, paymentSessionStatus)`:
  - Replace `error instanceof Error ? error.message : "Dunning payment retry failed"` with `getDunningErrorMessage(error)` so serialized workflow error objects thrown by `capturePaymentWorkflow` (or `createOrUpdateOrderPaymentCollectionWorkflow` / `createPaymentSessionsWorkflow`) preserve their real failure message.
- Harden `readPaymentErrorCode(error)`:
  - Also inspect `record.error` and `record.details` (in addition to `record.code`, `record.decline_code`, `record.cause`, `record.payment_intent.last_payment_error`, and `record.raw`) so provider decline codes wrapped in workflow error objects are preserved.

### 3. Auto-Capture & Idempotency Guarantees
- When a payment provider auto-captures during `paymentModule.authorizePaymentSession` (`PaymentSessionStatus.CAPTURED`), `PaymentModuleService.authorizePaymentSession_` already creates the `capture` record and sets `payment.captured_at`.
- Subsequent execution of `capturePaymentWorkflow` sees `!!payment.captured_at`, skips duplicate provider capture and duplicate `capture` row creation, retrieves `payment.captures`, writes the `"capture"` `order_transaction` (idempotently via `addOrderTransactionStep`), updates `order_summary` (`paid_total`, `pending_difference`, `transaction_total`), and emits `PaymentEvents.CAPTURED`.

### 4. Integration Tests & Documentation
- Update the 4 mocked-payment dunning suites (`dunning-workflows.spec.ts`, `dunning-discounts.spec.ts`, `dunning-smoke.spec.ts`, `dunning-routes.spec.ts`) to mock `capturePaymentWorkflow` in `jest.mock("@medusajs/medusa/core-flows", ...)` delegating to `paymentModule.capturePayment` (or returning the captured payment shape when needed) so existing `spyOn(paymentModule, "capturePayment")` assertions/stubs work without hitting `order_payment_collection` with `payment_collection_id: undefined`.
- Update `renewals-subscription-discount.spec.ts` `setupPaymentExecution` so mocked `authorizePaymentSession` and `capturePayment` include `payment_collection_id`, `currency_code`, and `captures: [{ id, amount, raw_amount }]`, and assert `order.transactions` + `order_summary.paid_total` on discounted renewals.
- Add real `pp_system_default` integration tests (in `renewals-workflows.spec.ts` and `dunning-workflows.spec.ts` or a dedicated `payment-capture-transactions.spec.ts`) with no `capturePaymentWorkflow` mock verifying:
  1. `processRenewalCycleWorkflow` creates `order.transactions` (`reference: "capture"`, `reference_id: capture.id`), sets `order_summary.paid_total === order.total` and `pending_difference === 0`, and emits `payment.captured`.
  2. `runDunningRetryWorkflow` recovery creates `order.transactions` (`reference: "capture"`, `reference_id: capture.id`), sets `order_summary.paid_total === order.total` and `pending_difference === 0`, and emits `payment.captured`.
  3. Auto-capture flow (provider returns `PaymentSessionStatus.CAPTURED` on `authorizePayment`) does not double-capture and still creates the single `"capture"` `order_transaction` and updates `order_summary`.
  4. `capturePaymentWorkflow` failure routes renewal to dunning (`payment_capture`) and preserves serialized workflow error message/code in `runDunningRetryWorkflow`.
- Update `docs/architecture/payments.md`, `docs/architecture/renewals.md`, `docs/architecture/dunning.md`, `docs/testing/renewals.md`, and `docs/testing/dunning.md`.

## Step-by-Step Implementation Plan

### Phase 1: Workflow Step Updates
- [x] Update `src/workflows/steps/process-renewal-cycle.ts` to capture via `capturePaymentWorkflow`.
- [x] Update `src/workflows/steps/run-dunning-retry.ts` to capture via `capturePaymentWorkflow` and harden serialized workflow error extraction in `classifyPaymentRetryFailure` / `readPaymentErrorCode`.

### Phase 2: Integration Tests & Documentation
- [x] Update mocked-payment setups in `dunning-workflows.spec.ts`, `dunning-discounts.spec.ts`, `dunning-smoke.spec.ts`, `dunning-routes.spec.ts`, and `renewals-subscription-discount.spec.ts`.
- [x] Add real `pp_system_default` end-to-end capture tests for `processRenewalCycleWorkflow` and `runDunningRetryWorkflow` (including auto-capture and failure paths).
- [x] Update `docs/architecture/payments.md`, `docs/architecture/renewals.md`, `docs/architecture/dunning.md`, `docs/testing/renewals.md`, and `docs/testing/dunning.md`.

### Phase 3: Build & Validation
- [x] Run `corepack yarn build`, `corepack yarn typecheck`, and `corepack yarn test:integration:http` (all suites passing after final edits).

## Verification & Testing

- `corepack yarn build`
- `corepack yarn typecheck`
- `corepack yarn test:integration:http`
