# Roadmap: Partner Dashboard v1 (approved design rev 3)

- [x] Stage 1 Foundation: schema, RLS, audit, agreement, invites, rate versions (full schema for all stages created)
- [x] Stage 2 Prospects & pipeline: register-prospect, matching, activities, flags
- [x] Stage 3 Attribution: resolver, precedence, first-paid claim, relationship checks
- [x] Stage 4 Commissions: webhook dedupe, ledger, refunds/disputes, payouts
- [x] Stage 5 Demo scheduler: holds, overlap constraint, Google events
- [x] Stage 6 Dashboards & reporting (partner_report + partner_report_monthly, admin Reporting panel, partner performance card) — pilot with one real partner still open

## Pull-request checks
- [x] Selected security fixes: account and invitation access, feedback and blog validation, private phone logs, checkout destinations, booking codes, internal email triggers, device ownership, outbound credit checks, caller-only texts; 22 selected findings marked fixed, 134 tests pass, deployed services reject unauthorized requests, schedules remain active. Netlify call and phone-log protections require publishing; five existing MCP lint errors remain outside scope.
- [x] Add full app typechecking and lint, edge-function tests, production dependency auditing, and secret-leak scanning without deployment secrets.
- [x] Validate workflow syntax and run available checks: 108 Vitest + 6 Deno tests pass; lint reports 513 existing errors; npm audits report 19 high and 3 critical findings across the two lockfiles (may overlap). Secret scanner smoke-tested on a clean fixture. Full typechecks and commit-range scanning await GitHub execution; unrelated fixes excluded.
- [x] Second round of selected security fixes (49 selected): 44 fixed, 3 kept by design (team invite emails x2, partner demo invites), 151 tests pass, 26 backend functions redeployed. Netlify-side changes (outbound test calls, logs, voice preview) go live on publish.
- [ ] Waiting on owner decision: public "Try Ringster" demo call still dials any number a visitor types (fix = text a code to the number first); campaign consent is still the customer's own attestation (now server-stamped, cannot be independently verified).
