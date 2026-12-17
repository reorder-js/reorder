# Spec: Month-End Billing Day Preservation and Package Exclusions

> Status: **approved** (2026-12-17). Open questions resolved with user (`Q1`: native fields `trial_ends_at ?? started_at` only, no `billing_anchor_day` or `locked_price`; `Q2`: Medusa v2 standard `tsconfig.json` exclusions + `tsconfig.typecheck.json` + clean `package.json` `"files"`).

## TLDR & Overview

Two bugs observed in `main` (`10359aa`) are fixed cleanly without introducing `locked_price`, `billing_anchor_day`, or importer feature flags (deferred to a separate future spec):

1. **Month-end and leap-year renewal date drift**: `addSubscriptionCadence` in `src/modules/subscription/utils/effective-next-renewal.ts` and `advanceCadence` in `src/subscription-flows/create-subscription-from-cart.ts` currently advance dates using raw `setUTCMonth` and `setUTCFullYear`. JavaScript overflows invalid day-of-month dates into the next month (for example, `2026-01-31` + 1 month becomes `2026-03-03`, skipping February completely and permanently shifting the billing day).
2. **Non-runtime files compiled into `.medusa/server` and shipped in the npm package**: `tsconfig.json` currently includes `**/*`, while `@medusajs/framework`'s `Compiler.buildPluginBackend` only ignores `integration-tests`, `test`, `unit-tests`, and `src/admin`. As a result, `medusa plugin:build` compiles `scripts/` (including `wipe-test-data.ts`), `e2e/`, `playwright.config.ts`, and `src/**/__tests__/*.spec.ts` into `.medusa/server/`, which `package.json` `"files": [".medusa/server"]` publishes to npm.

Scope boundaries (`docs/roadmap/README.md`):
- Included: `Subscriptions`, `Renewals`, `Dunning` recovery cycle closure, Store/Admin projected renewal date read models, and Medusa v2 standard TypeScript/package build configuration.
- Explicitly excluded: `metadata.locked_price`, `metadata.billing_anchor_day`, `SUBSCRIPTION_IMPORT_FEATURES`, and any Stripe Migration Assistant importer functionality (`Next (Planned)` in roadmap).

## Confirmed Decisions

1. **Billing anchor source (`Q1`)**: `getSubscriptionBillingDay` derives the billing day solely from native subscription fields (`trial_ends_at` if valid, otherwise `started_at` if valid). Importer metadata protocols (`billing_anchor_day`, `locked_price`, `SUBSCRIPTION_IMPORT_FEATURES`) remain deferred.
2. **Medusa v2 packaging standard (`Q2`)**: Keep `package.json` `"files": [".medusa/server"]` clean as recommended by Medusa v2 plugin conventions, restrict root `tsconfig.json` to runtime plugin source (`src/**/*`, `.medusa/types/*`, excluding `src/admin`, `**/*.spec.ts`, `**/*.test.ts`, `src/**/__tests__`), and add `tsconfig.typecheck.json` + `"typecheck"` script in `package.json` to retain full type-checking across `src/`, `scripts/`, `e2e/`, and `playwright.config.ts`.

## Proposed Architecture & Data Model

### Database Schema & Migrations
- **No migrations required.** `subscription.started_at`, `subscription.trial_ends_at`, `subscription.next_renewal_at`, and `renewal_cycle.scheduled_for` already exist.

### 1. Shared Date Cadence Helpers (`src/modules/subscription/utils/effective-next-renewal.ts`)
- Export `SubscriptionBillingDaySource = { started_at?: string | Date | null; trial_ends_at?: string | Date | null }`.
- Add `daysInMonth(year: number, month: number): number` via `Date.UTC(year, month + 1, 0)`.
- Export `getSubscriptionBillingDay(source: SubscriptionBillingDaySource): number | null`:
  - Uses `(toValidDate(source.trial_ends_at) ?? toValidDate(source.started_at))?.getUTCDate() ?? null` so an invalid `trial_ends_at` still safely falls back to `started_at`.
- Update `addSubscriptionCadence(anchor: Date, interval: SubscriptionFrequencyInterval, value: number, billingDay: number | null = null): Date`:
  - `WEEK`: preserves `next.setUTCDate(next.getUTCDate() + value * 7)`.
  - `MONTH` / `YEAR`:
    - Check `isMonthEnd = currentDay === daysInMonth(anchor.getUTCFullYear(), anchor.getUTCMonth())`.
    - When `isMonthEnd && billingDay !== null`, target `day = Math.max(billingDay, currentDay)`; otherwise keep `currentDay` (so non-month-end schedules intentionally moved or already drifted are not pulled back).
    - Reset `next.setUTCDate(1)` before adding `months` (`value` or `value * 12`) so JS never overflows across months, then set `next.setUTCDate(Math.min(day, daysInMonth(next.getUTCFullYear(), next.getUTCMonth())))`.
- Update `getEffectiveNextRenewalAt` to accept `& SubscriptionBillingDaySource` and pass `getSubscriptionBillingDay(input)` to `addSubscriptionCadence`.

### 2. Checkout, Renewal Execution, Dunning Recovery, and Read Models
- `src/subscription-flows/create-subscription-from-cart.ts`: replace local `advanceCadence` with `addSubscriptionCadence(startedAt, validatedCart.frequency_interval, validatedCart.frequency_value, startedAt.getUTCDate())`.
- `src/workflows/steps/process-renewal-cycle.ts`: add `started_at: Date` to `SubscriptionRecord` (`trial_ends_at` already exists) and pass `getSubscriptionBillingDay(subscription)` to `addSubscriptionCadence`.
- `src/workflows/utils/close-recovered-renewal-cycle.ts`, `src/workflows/steps/run-dunning-retry.ts`, and `src/workflows/steps/mark-dunning-recovered.ts`: add `started_at` and `trial_ends_at` to `CloseRecoveredRenewalCycleSubscription` and `SubscriptionRecord`, and pass `getSubscriptionBillingDay(input.subscription)` to `addSubscriptionCadence`.
- `src/workflows/steps/pause-subscription.ts` and `src/workflows/skip-next-delivery.ts`: add `started_at` and `trial_ends_at` to `SubscriptionWorkflowRecord` and pass them to all three `getEffectiveNextRenewalAt` calls in `skipNextDeliveryWorkflow`.
- `src/modules/subscription/utils/admin-query.ts`: include `"started_at"` in `listFields` (alongside existing `"trial_ends_at"`, removing duplicate `"started_at"` from `detailFields`), pass `started_at` and `trial_ends_at` in `mapListItem` and `mapOrderSubscriptionSummary`, and query `"subscription.started_at"` and `"subscription.trial_ends_at"` in `getAdminOrderSubscriptionSummary`.
- `src/modules/renewal/utils/admin-query.ts`: add `"started_at"` and `"trial_ends_at"` to `subscriptionFields`, `SubscriptionRecord`, `RenewalAdminSubscriptionProjection`, `getSubscriptionSummaryMap`, and `getEffectiveScheduledFor`.
- `src/api/store/customers/me/subscriptions/utils.ts`: add `"started_at"` and `"trial_ends_at"` to `SubscriptionStoreListItem` (inherited by `SubscriptionStoreDetailRecord`) and both `listStoreCustomerSubscriptions` and `getStoreSubscriptionDetailResponse` queries and `getEffectiveNextRenewalAt` calls.

### 3. Medusa v2 Plugin Build & Typecheck Configuration
- `tsconfig.json`: set `"include": ["src/**/*", ".medusa/types/*"]` and add `"**/*.spec.ts"`, `"**/*.test.ts"`, `"src/**/__tests__"` to `"exclude"` so `medusa plugin:build` emits only production plugin code under `.medusa/server/src/`.
- `tsconfig.typecheck.json`: extend `./tsconfig.json` with `"noEmit": true`, `"include": ["src/**/*", "scripts/**/*", "e2e/**/*", "playwright.config.ts", ".medusa/types/*"]`, and `"exclude": ["node_modules", ".medusa/server", ".medusa/admin", "src/admin", ".cache"]`.
- `package.json`: keep `"files": [".medusa/server"]` and add `"typecheck": "tsc -p tsconfig.typecheck.json --noEmit"` to `"scripts"`.

## Step-by-Step Implementation Plan

### Phase 1: Date Cadence Logic & Callers
- [ ] Update `src/modules/subscription/utils/effective-next-renewal.ts` with `daysInMonth`, `getSubscriptionBillingDay`, `addSubscriptionCadence`, and `getEffectiveNextRenewalAt`.
- [ ] Update `src/subscription-flows/create-subscription-from-cart.ts`, `src/workflows/steps/process-renewal-cycle.ts`, `src/workflows/utils/close-recovered-renewal-cycle.ts`, `src/workflows/steps/run-dunning-retry.ts`, `src/workflows/steps/pause-subscription.ts`, and `src/workflows/skip-next-delivery.ts`.
- [ ] Update read models in `src/modules/subscription/utils/admin-query.ts`, `src/modules/renewal/utils/admin-query.ts`, and `src/api/store/customers/me/subscriptions/utils.ts`.

### Phase 2: Build & Package Configuration
- [ ] Update `tsconfig.json`, add `tsconfig.typecheck.json`, and add `"typecheck"` script in `package.json`.

### Phase 3: Tests, Docs, and Verification
- [ ] Add unit tests in `src/modules/subscription/__tests__/effective-next-renewal.spec.ts`.
- [ ] Add HTTP integration tests in `integration-tests/http/renewals-workflows.spec.ts`, `integration-tests/http/dunning-workflows.spec.ts`, and `integration-tests/http/subscriptions-workflows.spec.ts` (including store list/detail projection and admin order summary).
- [ ] Update `docs/architecture/renewals.md`, `docs/architecture/subscriptions.md`, `docs/testing/renewals.md`, `docs/testing/dunning.md`, `docs/testing/subscriptions.md`, and `.agents/lessons.md`.
- [ ] Run `corepack yarn build`, `corepack yarn typecheck`, `tsc -p src/admin/tsconfig.json --noEmit`, inspect `.medusa/server/` contents, and run module + targeted HTTP integration tests.

## Verification & Testing

- Unit tests (`src/modules/subscription/__tests__/effective-next-renewal.spec.ts`): month-end preservation, leap-year `Feb 29`, non-leap `Feb 28` stability, invalid/null `trial_ends_at` fallback, `billingDay = null`, intentional mid-month day preservation, `getEffectiveNextRenewalAt` after skip.
- HTTP integration tests:
  - `renewals-workflows.spec.ts`: `processRenewalCycleWorkflow` preserving day 31 across `Feb 28 -> Mar 31` for both `started_at` and `trial_ends_at`; `listAdminRenewals` `effective_scheduled_for` when `skip_next_cycle: true`.
  - `dunning-workflows.spec.ts`: `markDunningRecoveredWorkflow` and `runDunningRetryWorkflow` advancing `Feb 28 -> Mar 31` on recovery.
  - `subscriptions-workflows.spec.ts`: `listAdminSubscriptions`, `getAdminSubscriptionDetail`, `getAdminOrderSubscriptionSummary`, `skipNextDeliveryWorkflow` activity-log `effective_next_renewal_at`, and Store list/detail `effective_next_renewal_at`.
- Build & package checks:
  - `corepack yarn build` produces `.medusa/server/src/` without `scripts/`, `e2e/`, `playwright.config.js`, or `*.spec.js` files.
  - `corepack yarn typecheck` and `npx tsc -p src/admin/tsconfig.json --noEmit` succeed with 0 errors.
