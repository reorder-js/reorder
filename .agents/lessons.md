# Lessons Learned

In this file, we record recurring patterns, encountered issues, and mistakes to avoid when working with the Reorder plugin.
It should be reviewed at the start of a session and updated after fixing any bug or resolving a complex issue.

## Rules for AI Agents

### Repository Language Constraint

- **Rule**: All files, code comments, documentation, specs, lessons, and commit messages added or modified in the repository on GitHub MUST be written in English. Even if the user interacts with you in another language (e.g., Polish), do not write Polish code comments, skill files, specs, or repository files.
- **Context**: The repository codebase and its meta-configuration (like AI agents instructions) must maintain a unified English language standard.

### Git Commits and Push Approval

- **Rule**: Before proposing a commit or git push to GitHub, always construct a Conventional Commits message format: `type(scope): description` and present it to the user. Wait for the user's explicit approval before proceeding with the commit and push.
- **Context**: Helps the user audit and accept individual changes, ensuring only well-formed commits with correct scopes are pushed.

### Local Dev Server URLs

- **Rule**: Whenever starting the local Medusa backend and storefront dev servers (via `local-dev` skill or scripts), always inspect the output logs for the running ports and immediately provide the clickable local URLs:
  - **Medusa Backend API**: `http://localhost:9000`
  - **Medusa Admin Dashboard**: `http://localhost:9000/app`
  - **Medusa Storefront**: `http://localhost:8000`
    directly to the user.
- **Context**: Prevents leaving the user guessing where the dev server, admin panel, and storefront are hosted when processes run in the background.

### Mandatory Confirmation for Test Data Wipe

- **Rule**: NEVER execute destructive reset or test data wipe scripts (such as `scripts/wipe-test-data.ts` or `wipe-test-data` skill) immediately upon request. Always first explicitly warn the user that 100% of operational data (orders, customers, subscriptions, renewals, dunning, logs, analytics) will be permanently deleted, and wait for their explicit confirmation before proceeding.
- **Context**: Protects against accidental data loss when the user invokes a wipe command or mentions clearing data without realizing the full scope.

### Post-Push Docs Sync

- **Rule**: Whenever you push code to GitHub (e.g. after resolving an issue or implementing a feature), ALWAYS proactively ask the user: "Czy zmiany wymagają aktualizacji dokumentacji (wewnętrznej w reorder/docs lub publicznej Mintlify w ../docs)? Jeśli tak, użyję skilla `sync-docs`."
- **Context**: This ensures both internal technical docs (`reorder/docs/`) and the public documentation repository (`../docs`) stay in sync with codebase changes without the user having to remember it.

### Reseeding & Database Reset Invalidation Checklist

- **Rule**: Whenever performing a full database reset, schema drop, or `yarn seed`:
  1. **Recreate Admin User**: Medusa v2 `seed.ts` does not create an admin user by default. Always recreate the admin account (`yarn medusa user -e admin@medusa-test.com -p supersecret`).
  2. **Sync Publishable API Key**: A fresh seed generates a new `publishable_api_key` in the database. Always check/update `NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY` in the storefront's `.env.local` to match the newly generated key, and restart the storefront dev server.
  3. **Preserve Catalog Inventory**: In transactional data wipes (`wipe-test-data.ts`), never truncate `inventory_item` or catalog tables, as Medusa v2 requires inventory items and levels for cart item creation when `manage_inventory: true`.
- **Context**: Prevents 401 "Invalid email or password" admin login failures, 400 "A valid publishable key is required to proceed with the request" storefront errors, and 500 cart item creation failures.

### Activity Log Event Types Require a Migration

- **Rule**: Adding a value to `ActivityLogEventType` (or `ActivityLogActorType`) is not a types-only change. `subscription_log.event_type` is a Postgres check constraint, so every new value needs a migration in `src/modules/activity-log/migrations/` that drops and re-adds `subscription_log_event_type_check` with the full value list, plus a `down` that restores the previous list. Also add the new value to the Admin activity-log domain filter lists in `src/admin/routes/subscriptions/[id]/page.tsx` and `src/admin/routes/subscriptions/activity-log/page.tsx`, or the event will never be selectable in the timeline filters.
- **Context**: Without the migration, writing the new event type fails at runtime with a check constraint violation even though the code type-checks and builds.

### Payment Provider Isolation on Subscription Payment Method Queries

- **Rule**: When querying or listing customer payment methods for a subscription, always verify that `provider_id` exists in the subscription's `payment_context`. If `provider_id` is null or not configured, return `{ payment_provider_id: null, payment_methods: [] }` immediately. Never pass `provider_id: null` to core Medusa Payment Module listing utilities, as Medusa treats a null provider ID as querying across all account holders and providers, which leaks unrelated customer payment methods across different gateways.
- **Context**: In Store and Admin APIs, subscriptions that were created without an initialized payment provider context must not expose saved cards from other providers or gateways.

## General Lessons

### Zod must be imported from the Medusa re-export in backend code

- **Zod imports**: In backend code (`src/api/`, `src/workflows/`, `src/modules/`, `src/jobs/`), import Zod as `import { z } from "@medusajs/framework/zod"`, never from `"zod"`. Admin dashboard customizations under `src/admin/` keep importing from `"zod"` directly, since the dashboard supplies it.

### Admin widget zones must not use deprecated position suffixes

- **Widget zones**: In Medusa >= 2.17.2 with Layout Composer, admin widget injection zones must specify the base zone (e.g. `order.details`), never legacy position suffixes like `.before`, `.after`, or `.side.after`. The merchant/administrator controls visual positioning via the dashboard's Editor view (Layout Composer), while plugins must never attempt to enforce or migrate layout configuration directly in database tables.

* **Publishable API Key Mismatch**: If Storefront throws `Error: A valid publishable key is required to proceed with the request`, the key in `.env.local` (`NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY`) is out of sync with the active key in the Medusa backend database (table `api_key` where `type = 'publishable'`).
* **Missing Inventory on Cart Line Items**: In Medusa v2, `addToCartWorkflow` checks inventory levels for all variants with `manage_inventory: true`. If `inventory_item` or `inventory_level` rows are missing, `POST /store/carts/:id/line-items` will fail with a 500 error.
* **Subscription MRR on First Billing Cycle**: Newly created subscriptions do not have a renewal cycle record yet (`latestRenewal` is null). Analytics daily snapshots must resolve the latest order from linked subscription orders (including the initial checkout order) rather than exclusively checking renewal cycles to avoid calculating MRR as unavailable or zero before the first renewal.
* **Yarn Version and Toolchain**: The repository pins `yarn@4.4.1` via `packageManager`, but the globally installed Yarn is `1.22`. Running `yarn install` or `yarn build` directly fails with a Corepack error and installs nothing. Use `corepack yarn <command>` (or enable Corepack once) for any Yarn invocation in this repository.
* **Migration Generators Need a Live Database**: `medusa plugin:db:generate` connects to Postgres before generating anything, so it cannot be used to refresh `.snapshot-medusa-*.json` when the local database is down. Hand-written constraint migrations are still valid, but the module snapshot stays stale until the generator is run against a live database.
* **Analytics Daily Snapshot Order Resolution**: When resolving `latestOrderId` for daily metric snapshots, always prefer `latestRenewal.generated_order_id` (representing the most recent renewal order) and fallback to `latestOrderBySubscription` (representing initial order creation) so that both renewal-generated orders and initial orders are properly captured.


* **E2E Prompt Scoping**: A Medusa Drawer remains open beneath its confirmation `alertdialog`; target the confirmation by `role="alertdialog"` and accessible name rather than a generic dialog locator to avoid strict-mode conflicts.
* **E2E Tests & Vite Dependency Cache Invalidation**: Browser E2E tests (`yarn test:e2e`) run against the local Medusa backend (`my-medusa-store`), which pre-bundles plugin admin code in `node_modules/.vite/deps`. If backend admin UI behavior is stale or diverges from the current plugin source (e.g., outdated form validation logic), rebuild and push the plugin (`yarn build && npx yalc push`), clear Vite cache (`rm -rf ../my-medusa-store/node_modules/.vite`), and restart `medusa-backend`. Ensure Playwright binaries are installed via `npx playwright install chromium`.
* **Nullable Number Inputs in React Hook Form**: When registering optional number inputs validated by Zod's `.positive().nullable()`, never use `setValueAs: (value) => value === "" ? null : Number(value)`. Untouched fields initialized with `null` in `defaultValues` pass `null` to `setValueAs` on submit; since `null === ""` is `false`, `Number(null)` evaluates to `0`, failing Zod's positive constraint with `"Number must be greater than 0"`. Always check `value === "" || value === null || value === undefined ? null : Number(value)`.
* **Integration Tests Worker Concurrency vs in-band OOM**: Running all backend HTTP integration tests with Jest's `--runInBand` in a single Node process causes cumulative heap growth (~200 MB per test suite) from repeated Medusa v2 container initializations and MikroORM/Knex metadata caches, eventually exhausting the default 4 GB V8 heap limit (`JavaScript heap out of memory`). Use `--maxWorkers=2` instead of `--runInBand` so tests run in isolated worker processes, eliminating the memory leak and cutting execution time by more than half without database or port collisions.

### Payment Collection Return Shape in Medusa Core Flows

- **Rule**: Never assume `createOrUpdateOrderPaymentCollectionWorkflow` returns an array at runtime. Always unwrap its result using an array guard:
  `const raw = paymentCollections.result as PaymentCollectionDTO | PaymentCollectionDTO[] | undefined; const paymentCollection = Array.isArray(raw) ? raw[0] : raw;`
- **Context**: In Medusa v2 (`@medusajs/core-flows`), `createOrUpdateOrderPaymentCollectionWorkflow` has two branches. When creating a new payment collection, it delegates to `createOrderPaymentCollectionWorkflow` (which returns an array). When updating an existing collection (e.g. during dunning retries or order updates), it calls `updatePaymentCollectionStep`, which delegates to `paymentModuleService.updatePaymentCollections(selector, data)`. Because `data` is a single object, `@medusajs/payment` returns a single `PaymentCollectionDTO` object rather than an array. Indexing with `[0]` on an object evaluates to `undefined`, causing dunning retries to fail before contacting the payment provider.

### `plugin:db:generate` Emits Migrations for Unrelated Modules

- **Rule**: After running `npx medusa plugin:db:generate`, review every generated file. Keep only the migrations and snapshot changes for the module you changed. Discard the rest (delete new migration files, `git restore` changed snapshots). Known drift as of 2026-12-11: `analytics` (the snapshot does not match the renamed module alias, so the generator tries to re-create `subscription_metrics_daily`) and `activity-log` (the snapshot predates the hand-written check-constraint migrations, so the generator re-emits the current event type list).
- **Context**: The command regenerates every module in the plugin. Committing the unrelated output would add a migration that re-creates an existing analytics table and a no-op activity-log migration.

### Node.js 25 Breaks Medusa CLI and Tests in This Repository

- **Rule**: Use Node.js 22 LTS (the `engines` field allows `^20.19.0 || >=22.12.0`). On Node.js 25 the Medusa CLI and Jest fail at startup with `Cannot read properties of undefined (reading 'prototype')` in `buffer-equal-constant-time`. Node.js 25 also no longer bundles Corepack, which this repository needs for `yarn@4.4.1`.
- **Context**: Node.js 25 removed `buffer.SlowBuffer`, which `buffer-equal-constant-time` (pulled in through `jwa@1.4.1`) patches at load time. A temporary workaround is `NODE_OPTIONS="--require <file>"` with a file that sets `require("buffer").SlowBuffer = require("buffer").Buffer`, but do not commit it.

### Workflow Errors Reject With a Plain Object in Integration Tests

- **Rule**: To assert that `someWorkflow(container).run(...)` fails, use `await expect(promise).rejects.toMatchObject({ message: expect.stringMatching(/.../) })`, not `rejects.toThrow(...)`.
- **Context**: Medusa's workflow engine rejects with a serialized error object, not an `Error` instance. `rejects.toThrow` then reports "Received function did not throw" even though the step threw the expected `MedusaError`, which looks like a missing guard in the business logic.

### Spying on Medusa Module Service Methods

- **Rule**: When asserting the arguments of a spied module service method (for example `createNotifications`), read `spy.mock.calls[0][0]` instead of using `toHaveBeenCalledWith(payload)`.
- **Context**: Module service methods receive a second, framework-injected `MedusaContext` argument, so `toHaveBeenCalledWith` with only the payload never matches.

### Dunning Recovery Must Close the Renewal Cycle and Guard All Dunning-Owned Cycles

- **Rule**: Both `run-dunning-retry` (on payment recovery) and `mark-dunning-recovered` must close the originating `renewal_cycle` (`succeeded`, `processed_at`, `generated_order_id`, `last_error = null`), ensure `renewal_cycle <-> order` and `subscription <-> order` links exist, apply any `applied_pending_update_data`, advance `subscription.next_renewal_at` and `last_renewal_at` (respecting cancelled subscriptions), and run `ensureNextRenewalCycleStep` while holding the `dunning:${id}` lock. Reset `transitionedToRetrying = false` as soon as the `dunning_case` outcome is persisted so post-capture failures never revert `recovered` back to `retry_scheduled`. In `Renewals`, both `listDueRenewalCyclesForProcessing` and `processRenewalCycleStep` / `forceRenewalCycleStep` must skip/block any `failed` cycle that has a `dunning_case` in **any** status—including `unrecovered`—because `unrecovered` leaves the subscription `past_due` and would otherwise trigger an infinite 5-minute order/charge loop.
- **Context**: Without closing the cycle and blocking all dunning-owned `failed` cycles at both scheduler and workflow boundaries, recovered renewals get double-charged and active or `unrecovered` dunning cases loop every 5 minutes creating duplicate unpaid orders and off-session payment attempts.

### Renewal Order Discounts Must Use `original_total`, `is_tax_inclusive: true`, and Sync `order_summary`

- **Rule**: When applying `subscription_discount` line item adjustments to Medusa v2 renewal orders via `orderModule.upsertOrderLineItemAdjustments`, compute the discount against `item.original_total` (loaded via `query.graph` with `"total"` in `fields`, falling back to `unit_price * quantity`), persist the adjustment with `is_tax_inclusive: true`, and immediately synchronize the persisted `order_summary` totals (`current_order_total`, `original_order_total`, `credit_line_total`, `pending_difference`, `accounting_total`, and `raw_*`). Avoid pre-setting `adjustments` in `createOrderWorkflow` without `unit_price` (dropped), avoid `unit_price` overrides (marks `is_custom_price: true`), and avoid `applyChangesToOrder` (drops `provider_id` on adjustments and bumps order version).
- **Context**: Percentage discounts computed from net `unit_price * quantity` or without `is_tax_inclusive: true` diverge from checkout (`sync-subscription-cart-pricing`) on tax-exclusive regions, and `upsertOrderLineItemAdjustments` alone leaves `order_summary` rows stale in Postgres.

### Rebuild Plugin Before Running HTTP Integration Tests

- **Rule**: Always run `corepack yarn build` before `corepack yarn test:integration:http` (or targeted HTTP Jest tests) because `integration-tests/medusa-config.ts` loads the plugin from `.medusa/server` via `package.json` `exports`, not directly from `src/`.
- **Context**: Running HTTP integration specs after editing `src/` without rebuilding executes stale compiled workflows in `.medusa/server`.

### Date Arithmetic at the End of a Month

- **Rule**: Never advance a subscription billing date with raw `setUTCMonth` or `setUTCFullYear`. Use `addSubscriptionCadence` with `getSubscriptionBillingDay`, and keep both `processRenewalCycleStep` and `closeRecoveredRenewalCycle` (plus Admin/Store `getEffectiveNextRenewalAt` read models) passing `started_at` and `trial_ends_at`.
- **Context**: JavaScript overflows invalid day-of-month values into the next month (`31 Jan + 1 month -> 3 Mar`), skipping February and permanently drifting the billing day; clamping alone would stay stuck on the 28th.

### Keep Non-Runtime Files Out of `medusa plugin:build` Output via `tsconfig.json`

- **Rule**: Medusa's `Compiler.buildPluginBackend` compiles everything matched by root `tsconfig.json` except `["integration-tests", "test", "unit-tests", "src/admin"]`. Keep root `tsconfig.json` scoped to production source (`"include": ["src/**/*", ".medusa/types/*"]`, excluding `**/*.spec.ts`, `**/*.test.ts`, and `src/**/__tests__`) so `package.json` stays on the standard `"files": [".medusa/server"]` without shipping `scripts/` (such as `wipe-test-data.js`), `e2e/`, or unit tests; use `tsconfig.typecheck.json` (`corepack yarn typecheck`) to type-check scripts and E2E files.
- **Context**: With `"include": ["**/*"]` in `tsconfig.json`, `medusa plugin:build` emitted `scripts/`, `e2e/`, `playwright.config.js`, and `*.spec.js` into `.medusa/server/`.

### Order-Linked Payment Captures Must Use `capturePaymentWorkflow`

- **Rule**: Never capture order payments in renewals or dunning by calling `paymentModule.capturePayment(...)` directly. Always invoke `capturePaymentWorkflow(container).run({ input: { payment_id, amount } })` after `createOrUpdateOrderPaymentCollectionWorkflow` and `paymentModule.authorizePaymentSession`, and extract workflow errors via `getDunningErrorMessage` / `getRenewalErrorMessage` rather than `error instanceof Error`. In mocked integration suites that replace `createOrUpdateOrderPaymentCollectionWorkflow`, also mock `capturePaymentWorkflow` so `useRemoteQueryStep` on `order_payment_collection` never runs with `payment_collection_id: undefined`.
- **Context**: Calling `paymentModule.capturePayment` directly creates a payment capture without writing the `"capture"` `order_transaction`, updating `order_summary.paid_total` / `pending_difference`, or emitting `payment.captured`; additionally, `capturePaymentWorkflow` rejects with serialized plain objects rather than `Error` instances.
