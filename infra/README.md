# Infrastructure (Terraform)

Terraform state is stored in a remote, locked backend (AWS S3 + DynamoDB) so
concurrent runs are serialised and state is never kept on a local machine.

## Remote state backend

`backend.tf` configures the S3 backend:

- Bucket: `scoopdope-tfstate`
- Key: `prod/terraform.tfstate`
- Region: `us-east-1`
- Encryption: enabled
- Lock table: `scoopdope-tfstate-lock` (DynamoDB)

## Bootstrap (one-time)

The S3 bucket and DynamoDB lock table must exist before the remote backend can
be initialised. Create them with the bootstrap root module:

```bash
cd infra/bootstrap
terraform init
terraform apply
```

This creates the versioned, encrypted S3 bucket and the DynamoDB lock table.
The bootstrap module keeps its own local state; do not commit it.

## Using the remote backend

After bootstrapping, initialise the main configuration against the remote
backend:

```bash
cd infra
terraform init -migrate-state
terraform plan
terraform apply
```

## CI authentication

GitHub Actions authenticates to AWS via OIDC (no static AWS keys). The
workflow assumes an IAM role through `aws-actions/configure-aws-credentials`
using the repository's OIDC provider.
