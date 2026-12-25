# Contract ABI Reference

Machine-readable ABIs live in [`contracts/abis`](../contracts/abis). This page documents
behaviour and limits that the JSON cannot express.

## Certificate contract

### `batch_revoke(admin: Address, ids: Vec<u64>, reason: String)`

Revokes several certificates in one transaction. Admin only.

- **Limit:** at most **100** ids per call; split larger sets into several calls.
  Network resource limits (ledger writes, event size) may be reached earlier, especially
  with a long `reason`, so simulate the transaction and use smaller batches if it fails.
- **Atomic:** if any id fails, the whole batch is rolled back.
- **Events:** one `revoke` event per certificate, identical to `revoke_certificate`.

| Panic message | Cause |
| --- | --- |
| `Only admin can revoke` | `admin` is not the stored administrator |
| `Batch size exceeds maximum of 100` | More than 100 ids were passed |
| `Certificate not found` | An id does not exist |
| `Certificate already revoked` | An id was already revoked, or is listed twice |
