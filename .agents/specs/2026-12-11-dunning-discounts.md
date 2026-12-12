# Spec: Dunning Discounts

> Status: **approved** (2026-12-11). Decisions Q1–Q9 and derived decisions A1–A5 are confirmed. Implementation starts with the Phase 0 spike.

## TLDR & Overview

When a subscription renewal payment fails, Reorder opens a dunning case and retries the charge on a schedule. If the final retry also fails, the case closes as `unrecovered` and the subscription stays `past_due`. That usually means churn.

Dunning Discounts lets a merchant reduce the amount charged on a dunning retry to raise the chance that the payment succeeds. The discount is configured per plan offer and applied automatically on the final scheduled attempt. An Admin can also apply it manually on any attempt. The discount is booked on the renewal order as a Medusa order credit line, so order, payment and reporting stay consistent. The customer is always notified when a discounted charge is taken.

Roadmap phase: **Next** (`docs/roadmap/README.md`, "Dunning Discounts").

## Objectives

- Configure a dunning discount (percentage) per plan offer, disabled by default.
- Apply it automatically on the final scheduled retry attempt of a dunning case.
- Let an Admin apply a discount manually on any retry attempt.
- Reduce the renewal order's amount due through an order credit line, not by charging a partial amount.
- Never take a discounted charge silently: notify the customer, and do not apply the discount when no notification can be sent.
- Record discounted recoveries at the discounted amount and make them visible in the Admin and the Activity Log.
- Keep `Dunning` as the owner of the behavior.

## Current Behavior (relevant facts)

- `run-dunning-retry` retries payment on the **existing renewal order**. It does not re-run the renewal workflow (`docs/architecture/dunning.md`, section 3).
- The charged amount is the renewal order total: `executePaymentRetry` calls `loadOrderTotal(container, renewalOrderId)` and passes it to `createOrUpdateOrderPaymentCollectionWorkflow` (`src/workflows/steps/run-dunning-retry.ts`).
- The final attempt is reached when `attemptNo >= dunningCase.max_attempts`, evaluated at execution time against the case's current `max_attempts`.
- `retry-now` (`POST /admin/dunning/:id/retry-now`) calls the same workflow with `ignore_schedule: true`.
- Plan offer subscription discounts are line-item adjustments with code `subscription_discount` (`sync-subscription-cart-pricing`, `label-subscription-order-adjustments`). The pre-adjustment item value is available as `original_total` / `unit_price * quantity`.
- `plan_offer.rules` is a JSON column holding `minimum_cycles`, `trial_enabled`, `trial_days` and `stacking_policy`.
- Medusa 2.20 provides `createOrderCreditLinesWorkflow` (`@medusajs/medusa/core-flows`). It creates a `CREDIT_LINE` order change and requires a non-zero `summary.pending_difference`. A positive credit line may not exceed the pending difference.
- `MRR` is computed from subscription monetary snapshots, not from orders. `LTV` is derived as `MRR / churn_rate` (`docs/architecture/analytics.md`).
- Reorder sends no notifications and emits no domain events today.
- The Cancellation `discount_offer` is only recorded in subscription metadata and is not consumed by renewal pricing, so it cannot be reused here.
- Adding an `ActivityLogEventType` value requires a migration for `subscription_log_event_type_check` and an update of the Admin activity-log filter lists (`.agents/lessons.md`).

## Decisions

| # | Question | Decision |
|---|---|---|
| Q1 | How is the discounted amount charged? | **Change the order.** Add an order credit line to the renewal order, then charge the reduced amount due. No partial charges. |
| Q2 | Does manual `retry-now` consume the automatic discount? | **No.** The automatic discount applies only to the final **scheduled** attempt. Manual retries charge full price unless the Admin explicitly applies a discount (Q6). The final attempt is evaluated against the case's current `max_attempts`, so Admin schedule overrides are respected. |
| Q3 | Where is it configured? | **Per plan offer**, in `plan_offer.rules`, **disabled by default**. |
| Q4 | Scope of the discount | **One renewal order only.** Future renewals are charged at the normal price. |
| Q5 | Which failures qualify? | **All retryable failures.** Terminal failures do not retry, so no discount applies. |
| Q6 | Can an Admin apply it manually? | **Yes**, on any retry attempt, through `retry-now`. |
| Q7 | Percentage base | **Undiscounted base price** of the subscription items (before `subscription_discount` adjustments). |
| Q8 | Reporting | **Recovered revenue is reported at the discounted amount.** |
| Q9 | May the discounted charge be silent? | **No.** The customer must be notified. |

### Derived decisions (confirmed)

- **A1 (Q7 stacking).** Dunning discount amount = `percentage × base item subtotal` (excluding shipping and tax), subtracted from the current amount due. The offer discount stays. Example: base 100, offer discount 10% → order 90; dunning discount 50% of base = 50 → charge **40**.
- **A2 (Q8 vs. MRR).** Because the discount is one-off (Q4), it does **not** change `MRR` or `LTV`, which describe recurring value. "Reported at the discounted amount" applies to recovery reporting: the dunning attempt and case store the amount actually charged, and dunning scheduler summary metrics gain `recovered_with_discount_count` and `recovered_amount`.
- **A3 (Q6 percentage).** The manual action accepts its own percentage (integer 1–99), prefilled in the Admin UI from the offer's configured value when present. It works even when the offer has the feature disabled.
- **A4 (Q4 idempotency).** A discount is applied at most once per dunning case. Once the credit line exists, it stays on the order, and any later attempt for the same case charges the already-reduced amount. A second manual discount on the same case is rejected.
- **A5 (Q9 fail-safe, amended by D1-a).** The customer is notified **before** the discounted charge, through the public Notification Module `createNotifications` on the `email` channel. If the send throws (e.g. no email provider configured), the discount is skipped, the attempt charges full price, and a warning is written to the activity log. No private Medusa API is used.
- **D1-a (decided after Phase 0).** Notification before the charge. Accepted trade-off: if the discounted charge then fails, the customer has been notified about an attempt that did not succeed.

## Proposed Architecture & Data Model

### Plan offer configuration (`plan-offer` domain)

Extend the `rules` JSON shape. **No table migration** is needed, because `rules` is already a JSON column:

```ts
rules: {
  minimum_cycles: number | null
  trial_enabled: boolean
  trial_days: number | null
  stacking_policy: PlanOfferStackingPolicy
  dunning_discount: {
    enabled: boolean          // default false
    percentage: number | null // integer 1–99, required when enabled
  } | null
}
```

- Update `PlanOfferRules` types, normalization in `shared-plan-offer.ts`, and the Admin validators in `src/api/admin/subscription-offers/validators.ts`.
- Existing offers without `dunning_discount` resolve to disabled.
- Effective config uses the existing `variant > product` resolution, read at retry execution time.

### Dunning data model (`dunning` domain, migration required)

`dunning_case`:
- `discount_applied_at: dateTime | null`
- `discount_percentage: number | null`
- `discount_amount: bigNumber | null`
- `discount_source: enum("automatic_final_attempt", "manual") | null`
- `discount_credit_line_id: text | null`

`dunning_attempt`:
- `charged_amount: bigNumber | null` (amount actually sent to the payment provider)
- `discount_applied: boolean` (default `false`): true on the attempt that created the credit line
- `customer_notified_at: dateTime | null`
- `notification_error: text | null`

### Workflow changes

`run-dunning-retry` gains these optional inputs:

```ts
apply_discount?: { percentage: number } // manual only, from retry-now
```

The steps run in this order inside the existing lock:

1. **`resolveDunningDiscountStep`** (new, pure decision). Outputs `{ apply: boolean, percentage, source, skip_reason }`:
   - manual input present → apply with the given percentage, unless the case already has a discount (A4: error);
   - else, scheduled run, `attemptNo === max_attempts`, effective offer has `dunning_discount.enabled` → apply with the offer percentage;
   - else → no discount.
2. **`notifyDunningDiscountStep`** (new, only when `apply: true`). Computes the discount amount (see step 3), then calls `createNotifications` with channel `email`, template `reorder-dunning-discount-applied`, and data: subscription reference, product title, base amount, discount amount, amount to be charged, currency. On error it returns `{ apply: false, skip_reason: "notification_failed", error }` and does not throw, so the attempt continues at full price (A5, D1-a).
3. **`applyDunningDiscountCreditLineStep`** (new, only when the notification succeeded):
   - computes the base item subtotal from renewal order items (pre-adjustment);
   - computes `amount = round(percentage × base)` and caps it so the remaining amount due stays > 0;
   - runs `createOrderCreditLinesWorkflow` with `reference: "dunning_discount"` and `reference_id: dunning_case.id`;
   - persists the discount fields on `dunning_case`;
   - compensation: none for the credit line once payment was attempted (A4). If the step itself fails before payment, nothing is persisted.
4. **Payment execution (minimal change).** Phase 0 confirmed that `order.total` already reflects credit lines, so `executePaymentRetry` keeps charging `loadOrderTotal`. The only change is persisting `charged_amount` on the attempt.
5. **Activity log.** New event type `dunning.discount_applied` with the previous and new amount due and the source. When the discount is skipped because the notification failed, the existing warning path records `skip_reason` and the error on the attempt (`notification_error`).

`process-dunning-retries` job: no change. It already calls the shared workflow, and the decision step distinguishes scheduled runs from manual ones by the existing `ignore_schedule` flag.

### API changes

- `POST /admin/dunning/:id/retry-now` — optional body field `discount: { percentage: number }` (integer 1–99). The route only validates and passes it to the workflow.
- `GET /admin/dunning/:id` — detail DTO gains a `discount` object (`percentage`, `amount`, `source`, `applied_at`) and per-attempt `charged_amount`, `discount_applied`, `customer_notified_at`, `notification_error`.
- Plan offer Admin routes accept and return `rules.dunning_discount`.
- No Store API changes.

### Admin UI

- Plan offer form: a "Dunning discount" section with an enable toggle and a percentage field.
- Dunning case detail: a discount summary card, discount and notification columns in attempt history, and a "Retry now with discount" action (percentage prefilled from the offer, A3), hidden when a discount is already applied.
- Activity log filters: add `dunning.discount_applied` in both filter lists.

### Reporting (A2)

- Dunning scheduler summary metrics: add `recovered_with_discount_count` and `recovered_amount`.
- `MRR` and `LTV` are unchanged.

## Step-by-Step Implementation Plan

### Phase 0: Technical spike (no production code) — done 2026-12-11
- [x] Verify on a running backend that `createOrderCreditLinesWorkflow` succeeds on an unpaid renewal order, and check what happens to `order.total` vs. `summary.pending_difference`.
- [x] Verify how to detect a configured `email` notification provider from the Notification Module.
- [x] Update this spec with the findings.

#### Phase 0 findings (Medusa 2.20.1, throwaway database)

Unpaid order with one item at 100, then a credit line of 40 (`reference: "dunning_discount"`):

| Field | Before | After |
|---|---|---|
| `total` | 100 | **60** |
| `subtotal` / `item_subtotal` / `original_total` | 100 | 100 |
| `credit_line_total` | 0 | 40 |
| `summary.pending_difference` | 100 | 60 |

- `createOrderCreditLinesWorkflow` succeeds on an unpaid order.
- `order.total` reflects credit lines, so the current retry charge source (`loadOrderTotal`) already charges the discounted amount. Risk "credit lines vs. order total" is resolved.
- `createOrUpdateOrderPaymentCollectionWorkflow` without an explicit amount creates a collection of 60.
- `subtotal` and `original_total` keep the undiscounted value, so the A1 base can be read from the order.
- The Notification Module has **no public method to list providers**. Only `listNotifications` / `listAndCountNotifications` exist. The internal `notificationProviderService_.getProviderForChannels(["email"])` returns `[]` by default, but it is a private API.
- A default Medusa install registers only the `local` provider on the `feed` channel. There is **no `email` provider by default**.
- `createNotifications({ channel: "email", ... })` throws `Could not find a notification provider for channel: email` when no provider exists. This is a reliable, public failure signal.
- Consequence: with the A5 fail-safe, a merchant without an email notification provider never gets dunning discounts applied. This must be stated in the Admin UI and the docs.

#### Decision D1 (from Phase 0) — decided: **D1-a**

The A5 precheck cannot use a public API. Options considered:
- **D1-a (recommended):** send the customer notification **before** the discounted charge ("your final payment attempt includes a 50% discount") through the public `createNotifications`. If it throws, skip the discount and charge full price. No private API, and the customer is informed before money is taken. If the discounted charge then fails, the customer has received a notification about an attempt that did not succeed.
- **D1-b:** keep notifying after a successful charge and detect providers through the private `notificationProviderService_`. Matches A5 as written, but depends on a Medusa internal that can change in any release.

### Phase 1: Configuration & data model — done 2026-12-11
- [x] Extend `PlanOfferRules` types, normalization and validators with `dunning_discount`.
- [x] Add the discount fields to `dunning_case` and `dunning_attempt` and generate the dunning migration (`Migration20261211194352`).
- [x] Add `dunning.discount_applied` to `ActivityLogEventType` with the check-constraint migration (`Migration20261211200000`) and both Admin activity-log filter lists.

### Phase 2: Workflow — done 2026-12-12
- [x] Decision logic (`decideDunningDiscount`, `assertValidManualDunningDiscount`).
- [x] Notification-first application with credit line (`applyDunningDiscount`).
- [x] Persist `charged_amount` on every attempt that reaches the charge.
- [x] `dunning.discount_applied` activity log event, written by the workflow through `when()` only when a discount was applied.
- [x] Scheduler summary metrics `recovered_with_discount_count` and `recovered_amount`.

#### Phase 2 implementation notes (deviations from the plan above)

- **Helpers instead of separate workflow steps.** `run-dunning-retry` runs the whole retry (validation, state transition, attempt record, payment, outcome transitions) inside a single step, `runDunningRetryStep`. Splitting it into steps would be a refactor of unrelated logic, so the discount logic lives in `src/workflows/steps/dunning-discount.ts` and is called from that step right before the payment. The pure functions (`decideDunningDiscount`, `calculateDunningDiscountAmount`) contain no I/O.
- **Ordering inside the step.** A manual request is validated right after `validateRetryableCase`, before the case moves to `retrying`. The discount is applied after the attempt record is created and before `executePaymentRetry`.
- **Skipped discount.** When the notification fails, the attempt stores `notification_error`, a structured `dunning.discount` log line with `outcome: "blocked"` is written, and the attempt continues at full price.
- **Credit line failure after a sent notification.** The error propagates and the attempt is blocked through the existing error path, so the customer is never charged full price after being told about a discount.
- **Amount cap.** The discount is capped at 99% of the current order total.
- **Metrics.** `recovered_amount` sums charged amounts across currencies. It is an operational log metric, not a reporting KPI.
- **Activity log.** `dunning.discount_applied` is the first dunning event type that a workflow actually writes. The other documented dunning event types (`dunning.started`, `dunning.retry_executed`, `dunning.recovered`, `dunning.unrecovered`, `dunning.retry_schedule_updated`) have no emitter in `src/` today. That is a pre-existing mismatch with `docs/architecture/activity-log.md` and out of scope here.
- **Not yet exercised by a test.** The default test environment has no `email` notification provider, so with D1-a every discount is skipped there. Phase 4 needs a test notification provider for the `email` channel to cover the applied path.

### Phase 3: Admin API & UI — done 2026-12-12
- [x] Extend the `retry-now` validator and route (`discount: { percentage }`, integer 1–99), and the dunning detail DTO (`discount`, `offer_dunning_discount`, per-attempt `charged_amount`, `discount_applied`, `customer_notified_at`, `notification_error`, and `order.currency_code`).
- [x] Extend the plan offer Admin read model with `rules.dunning_discount` and add it to the rules summary.
- [x] Plan offer create and edit forms share a `DunningDiscountFields` section, including the note about the email notification provider. The dunning detail page gets a "Dunning discount" section, two attempt columns (charged amount, discount and notification status), and a "Retry now with discount" action, hidden once a case has a discount. The activity log filters were already updated in Phase 1.
- Not run: the Playwright E2E suite (it needs a running backend). The plan creation E2E test exercises the form that gained the new section.

### Phase 4: Tests & docs — done 2026-12-12
- [x] Integration tests in a new `integration-tests/http/dunning-discounts.spec.ts` (11 tests) plus a `rules.dunning_discount` test in `plan-offers-routes.spec.ts`. A separate file keeps the discount scenarios together; `dunning-workflows.spec.ts` and `dunning-routes.spec.ts` are unchanged.
- [x] Update `docs/architecture/dunning.md`, `docs/api/admin-dunning.md`, `docs/architecture/plan-offers.md`, `docs/api/admin-plan-offers.md`, `docs/testing/dunning.md`, and `docs/admin/dunning.md`, plus `docs/admin/plan-offers.md` and `docs/architecture/activity-log.md`.
- Implementation notes:
  - The tests create real renewal orders, so credit lines and order totals are real; payment collection and session creation are mocked like in the other dunning workflow tests.
  - Instead of a test notification provider module, the applied path spies on `createNotifications`. The spy records the order total at send time, which proves the email goes out before the credit line. The skipped path uses the real Notification Module, which has no `email` provider in the test environment.
  - Workflow errors reject with a serialized error object, not an `Error` instance, so tests assert `rejects.toMatchObject({ message })` instead of `rejects.toThrow`.
  - Manual localhost check: with Medusa's `local` notification provider on the `email` channel, a manual 50% discount charged 15 instead of 30, logged the email, and wrote `dunning.discount_applied`.
  - Fixed during the localhost check: the attempt timeline table overflowed its card after the two new columns, and the renewal card in the side column overflowed with long IDs.
- Decision (2026-12-12): a skipped discount is not written to the activity log. It stays visible on the attempt (`notification_error`) and in the operational log, and the docs say so.

## Verification & Testing

HTTP integration tests in `integration-tests/http/` (extend `dunning-workflows.spec.ts` and `dunning-routes.spec.ts`, plus `plan-offers-routes.spec.ts`):

- Final scheduled attempt with the offer discount enabled: the notification is sent first, then a credit line is created, the reduced amount is charged, and the case is `recovered`.
- Non-final scheduled attempt: full price, no credit line.
- Offer discount disabled (default): full price on the final attempt.
- Manual `retry-now` without `discount`: full price, even on the final attempt.
- Manual `retry-now` with `discount`: credit line created on a non-final attempt.
- Second discount on the same case: rejected (A4).
- Discounted attempt fails: no second credit line on the next attempt, and the case closes `unrecovered` on the final failure.
- No email notification provider (`createNotifications` throws): discount skipped, no credit line, full price charged, `notification_error` stored, warning logged (A5, D1-a).
- Discounted charge fails after a successful notification: credit line kept (A4), the case follows the normal failure path.
- Stacking (A1): base 100, offer 10%, dunning 50% → charged 40.
- Amount cap: the discount never reduces the amount due to zero or below.
- Plan offer routes: `dunning_discount` validation (disabled by default, percentage required when enabled, range 1–99).
- Activity log: `dunning.discount_applied` event written and filterable.

## Risks

- ~~**Credit lines vs. order total.**~~ Resolved in Phase 0: `order.total` reflects credit lines.
- **Credit line validation.** `createOrderCreditLinesWorkflow` rejects orders with zero pending difference. A renewal order in dunning should always have a positive pending difference, but a partially captured payment would change that.
- **Notification provider detection.** Confirmed in Phase 0: there is no public provider listing. Resolved by D1-a (send first, skip the discount on error).
- **Default installs get no discounts.** A default Medusa install has no `email` provider, so the feature stays inert until the merchant configures one. The Admin plan offer form and the docs must say so.
