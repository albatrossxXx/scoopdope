# Scholarship Fund Contract

## Recipient Eligibility Validation (Issue #1528)

### Design Decision

Disbursements are validated against on-chain eligibility data using **Option B — Certificate verification**.

Before any funds are released, `disburse(to: Address, amount: i128, certificate_id: u64)` cross-invokes the `CertificateContract` and requires that:

1. The certificate exists and `certificate.owner == to`.
2. The certificate is not revoked (`!is_revoked(certificate_id)`).

If either check fails, the contract panics and no funds are transferred. This reuses existing on-chain credential data rather than maintaining a separate whitelist, keeping eligibility in a single source of truth.

### Behaviour

- **Eligible recipient** (valid, non-revoked certificate owned by `to`): disbursement succeeds.
- **Ineligible recipient** (missing, revoked, or mismatched certificate): disbursement panics.

### Tests

Snapshot tests cover both paths:

- `test_disburse_to_eligible_recipient_succeeds`
- `test_disburse_to_ineligible_recipient_panics`
