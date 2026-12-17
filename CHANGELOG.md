## [1.2.0] - 2026-12-17

### Features
- **dunning:** add automatic and manual dunning discounts via order credit lines, offer configuration, email notifications, and Admin UI/API support (e0aeb9d, c5d7c03, 97915b2, 4c8e542)

### Fixes
- **payments:** capture renewal and dunning payments via Medusa `capturePaymentWorkflow` so orders receive `"capture"` transactions, updated `order_summary` paid totals, and `payment.captured` events (bffdbf8, closes #16)
- **renewals:** preserve month-end billing days across shorter months and scope `medusa plugin:build` output to runtime source files (2419465)
- **renewals:** reapply subscription discounts on renewal orders with synchronized `order_summary` totals and plan-change snapshot refreshes (10359aa, closes #13)
- **dunning:** synchronize renewal cycle closure on recovery and block dunning-owned cycles from duplicate renewal retries (513d89c, closes #12)
- **dunning:** keep attempt timeline and renewal card inside the dunning case detail layout (328015c)

### Chores & Docs
- **deps:** bump `@medusajs/*` dependencies and peerDependencies to `2.20.1` (8b3c951)
- **test & docs:** add HTTP integration tests and documentation for dunning discounts, cycle sync, renewal discounts, and payment capture transactions (fa35fd4, 6313cdc, 775f5c9, 30a563c)

## [1.1.1] - 2026-10-25

### Fixes
- **dunning:** handle single payment collection object returned on retry workflow (e887a1c, closes #11)

### Chores & Docs
- **docs(roadmap):** simplify and consolidate public roadmap (ecd3707)
- **docs(agents):** update sync-docs, create-spec, and AGENTS.md with roadmap guidelines (f093393)

## [1.1.0] - 2026-09-06

### Features
- **subscriptions:** add payment method management for off-session renewals (758448e)
- **admin:** add hover tooltips to trend charts (7ac6a47)
- **analytics:** replace active trend with created subscriptions bar chart (8677886)
- **local-dev:** add subscription storefront discovery and concurrent startup (4c6fdb8)
- **local-dev:** enhance local-dev skill with clean port management and dual background tasks (13bee89)
- **ai:** restructure guidelines, introduce agent skills, add 2-stage sync-docs skill, and automate local dev sync script (1afae9e, 68173a8, d843fc3)
- **testing:** add wipe-test-data script and skill with safety confirmation (9d2995f)
- **testing:** add Playwright E2E PoC for admin subscriptions list (1787fb5)

### Fixes
- **subscriptions:** resolve payment method API leak and add test coverage (28690f9)
- **analytics:** namespace module alias to avoid medusa collision (3cd909b)
- **analytics:** resolve latest order fallback for renewal cycles in daily snapshots (af32d79)
- **analytics:** include initial subscription order in MRR calculation (2f83bbc)
- **admin:** update widget zones and docs to comply with layout composer (e9bb8ba)
- **local-dev:** extract publishable token in sync script and clarify restart steps (dad001d)
- **dev-env:** preserve inventory in wipe script and auto-sync publishable key (586d5d4)

### Chores & Docs
- **docs:** redesign README with social proof, screenshots, new hero, and Why Reorder section
- **chore:** add release-plugin skill for automated publishing (179e2a1)
- **test:** implement E2E specs for plan creation, cancellation, pause-resume, and renewals
- **test(integration):** use worker concurrency to prevent in-band OOM (8e11e82)
- **chore:** update to latest medusa (6fd3a9f)
