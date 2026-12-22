# Production Deployment Guide

A comprehensive, step-by-step guide for deploying the scoopdope platform to a production environment. This guide covers environment preparation, containerized deployment using Docker Compose, and Stellar/Soroban mainnet integration.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Prerequisites & Server Requirements](#2-prerequisites--server-requirements)
3. [Environment Configuration](#3-environment-configuration)
4. [Docker Production Deployment](#4-docker-production-deployment)
5. [Stellar Mainnet Configuration](#5-stellar-mainnet-configuration)
6. [Reverse Proxy & SSL/TLS Setup](#6-reverse-proxy--ssltls-setup)
7. [Database Migrations & Initial Setup](#7-database-migrations--initial-setup)
8. [Health Checks & Verification](#8-health-checks--verification)
9. [Operations, Monitoring & Rollbacks](#9-operations-monitoring--rollbacks)
10. [Contract Storage TTL Management](#10-contract-storage-ttl-management)

---

## 1. Architecture Overview

The scoopdope production stack consists of five interconnected layers:

```
                          Internet (HTTPS / Port 443)
                                      │
                                      ▼
                        ┌───────────────────────────┐
                        │   Reverse Proxy (Nginx)   │
                        │    SSL / TLS Termination  │
                        └─────────────┬─────────────┘
                                      │
                 ┌────────────────────┴────────────────────┐
                 ▼                                         ▼
      ┌─────────────────────┐                   ┌─────────────────────┐
      │  Frontend (Next.js) │                   │  Backend (NestJS)   │
      │   Port 3001 (SSR)   │                   │    Port 3000 (API)  │
      └─────────────────────┘                   └──────────┬──────────┘
                                                           │
                                ┌──────────────────────────┼──────────────────────────┐
                                ▼                          ▼                          ▼
                     ┌──────────────────┐       ┌──────────────────┐       ┌──────────────────────┐
                     │ PostgreSQL (v16) │       │   Redis (v7)     │       │   Stellar Mainnet    │
                     │ Relational Data  │       │ Cache & Sessions │       │ Horizon & Soroban RPC│
                     └──────────────────┘       └──────────────────┘       └──────────────────────┘
```

- **Frontend (`apps/frontend`)**: Next.js 14 application serving client views, wallet connections, and learner interfaces.
- **Backend (`apps/backend`)**: NestJS REST API exposing `/v1` routes with JWT authentication, RBAC, and blockchain services.
- **Database**: PostgreSQL 16 storing persistent application data with TypeORM migrations.
- **Cache**: Redis 7 handling session caching, idempotency keys, and rate-limiting counters.
- **Blockchain**: Stellar Mainnet executing Soroban smart contracts (credentials, tokens, analytics).

---

## 2. Prerequisites & Server Requirements

### Minimum Hardware Specifications

| Component | Minimum Specification | Recommended Specification |
|-----------|----------------------|---------------------------|
| **CPU** | 2 vCPU cores | 4 vCPU cores |
| **RAM** | 4 GB | 8 GB |
| **Disk** | 40 GB NVMe SSD | 80+ GB NVMe SSD |
| **Network** | 100 Mbps egress | 1 Gbps egress |

### Required Host Software

Ensure the host operating system (Ubuntu 22.04 LTS or newer recommended) has the following packages installed:

```bash
# Update package index and install dependencies
sudo apt-get update && sudo apt-get install -y \
    ca-certificates \
    curl \
    gnupg \
    lsb-release \
    git \
    jq

# Install Docker Engine and Docker Compose plugin (v2)
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
  $(lsb_release -cs) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin

# Verify installation
docker --version
docker compose version
```

### Stellar CLI (For Contract Deployment)

Install Stellar CLI on the deployment bastion or CI server to manage contract operations:

```bash
curl https://github.com/stellar/stellar-cli/releases/download/v21.5.0/stellar-cli-21.5.0-x86_64-unknown-linux-gnu.tar.gz | tar xz
sudo mv stellar /usr/local/bin/
stellar --version
```

---

## 3. Environment Configuration

### 3.1 Creating the Production `.env` File

Never commit production secrets to Git. Copy the environment template and populate it with production values:

```bash
cp .env.example .env.production
chmod 600 .env.production
```

### 3.2 Production Environment Variables Reference

| Variable | Required | Production Value / Description | Example |
|----------|----------|--------------------------------|---------|
| `NODE_ENV` | Yes | Must be set to `production`. Disables TypeORM auto-sync and enables optimized caching. | `production` |
| `PORT` | Yes | HTTP port for the NestJS API server. | `3000` |
| `LOG_LEVEL` | No | Logging verbosity (`warn`, `info`, `error`). | `info` |
| `LOG_FORMAT` | No | Structured log output. In production, use `json` for aggregation. | `json` |
| `DATABASE_HOST` | Yes | PostgreSQL host (container name `postgres` in Docker Compose, or managed cloud host). | `postgres` |
| `DATABASE_PORT` | Yes | PostgreSQL port. | `5432` |
| `DATABASE_NAME` | Yes | Database name. | `scoopdope` |
| `DATABASE_USER` | Yes | Database username. Use a dedicated non-superuser role. | `scoopdope_user` |
| `DATABASE_PASSWORD` | Yes | Cryptographically secure random password (minimum 32 characters). | *(secure password)* |
| `REDIS_URL` | Yes | Redis connection string. `redis://redis:6379` in Docker Compose or authenticated URL. | `redis://redis:6379` |
| `JWT_SECRET` | Yes | High-entropy secret key for signing auth tokens (minimum 64 characters). | *(64-byte hex or base64)* |
| `JWT_EXPIRES_IN` | No | Token expiration duration. | `1d` |
| `STELLAR_NETWORK` | Yes | Must be `mainnet` in production. | `mainnet` |
| `STELLAR_HORIZON_URL` | Yes | Stellar Horizon mainnet endpoint. | `https://horizon.stellar.org` |
| `SOROBAN_RPC_URL` | Yes | Soroban RPC mainnet endpoint. | `https://soroban.stellar.org` |
| `STELLAR_SECRET_KEY` | Yes | Mainnet issuer/distribution secret key (starts with `S`). Kept strictly confidential. | `S...` |
| `STELLAR_PUBLIC_KEY` | Yes | Public key corresponding to `STELLAR_SECRET_KEY` (starts with `G`). | `G...` |
| `ANALYTICS_CONTRACT_ID` | Yes | Mainnet Soroban contract ID for the Analytics contract (starts with `C`). | `C...` |
| `TOKEN_CONTRACT_ID` | Yes | Mainnet Soroban contract ID for the Reward Token contract. | `C...` |
| `CERTIFICATE_CONTRACT_ID`| Yes | Mainnet Soroban contract ID for Certificate issuance. | `C...` |
| `GOVERNANCE_CONTRACT_ID` | Yes | Mainnet Soroban contract ID for Governance. | `C...` |
| `NEXT_PUBLIC_API_URL` | Yes | Public URL pointing to backend API (through reverse proxy). | `https://api.yourdomain.com` |
| `NEXT_PUBLIC_STELLAR_NETWORK` | Yes | Client network identifier. | `mainnet` |

### 3.3 Generating Production Secrets

Generate secure secrets using OpenSSL:

```bash
# Generate 64-character JWT secret
openssl rand -hex 32

# Generate secure PostgreSQL password
openssl rand -base64 24
```

---

## 4. Docker Production Deployment

scoopdope provides an optimized `docker-compose.prod.yml` configuration configured with restart policies, resource limits, and health checks.

### 4.1 Production Compose File Structure

The `docker-compose.prod.yml` defines the following isolated services:
- **`postgres`**: Alpine-based PostgreSQL 16 with persistent volume `postgres_data` and memory limits (1GB limit, 512MB reservation).
- **`redis`**: Alpine-based Redis 7 with AOF persistence enabled and memory limits (512MB limit, 256MB reservation).
- **`backend`**: Multi-stage NestJS container with dependency installation, production build, non-root user execution, and health dependencies on `postgres` and `redis`.
- **`frontend`**: Standalone Next.js 14 container with built assets and production runtime.

### 4.2 Building and Launching Containers

Deploy the production stack using Docker Compose:

```bash
# Export the environment file location
export COMPOSE_FILE=docker-compose.prod.yml
export COMPOSE_ENV_FILES=.env.production

# Build the containers with cache checking
docker compose -f docker-compose.prod.yml --env-file .env.production build

# Start services in detached mode
docker compose -f docker-compose.prod.yml --env-file .env.production up -d

# Verify all containers are running and healthy
docker compose -f docker-compose.prod.yml --env-file .env.production ps
```

Expected output:
```
NAME                    IMAGE               COMMAND                  SERVICE    STATUS
scoopdope-backend-1     scoopdope-backend   "node dist/main"         backend    Up (healthy)
scoopdope-frontend-1    scoopdope-frontend  "node server.js"         frontend   Up
scoopdope-postgres-1    postgres:16-alpine  "docker-entrypoint.s…"   postgres   Up (healthy)
scoopdope-redis-1       redis:7-alpine      "docker-entrypoint.s…"   redis      Up (healthy)
```

### 4.3 Inspecting Container Logs

Stream logs from individual or all services:

```bash
# Follow logs for the backend API
docker compose -f docker-compose.prod.yml --env-file .env.production logs -f backend

# Follow logs for all services with timestamps
docker compose -f docker-compose.prod.yml --env-file .env.production logs -f -t
```

---

## 5. Stellar Mainnet Configuration

Deploying smart contracts and issuing credentials on Stellar Mainnet requires real XLM balances and strict operational security.

### 5.1 Mainnet Keypair & Security Architecture

1. **Issuer Keypair vs Distribution Keypair**:
   - **Issuer Account (Cold Storage)**: Creates and authors the token contracts. Keep this key offline (hardware wallet / cold storage).
   - **Distribution Account (Hot Wallet)**: Configured in `STELLAR_SECRET_KEY` on the backend server. Used solely for signing credential verification and reward transactions.
2. **Account Funding**:
   - Ensure the Distribution Account has at least **20-50 XLM** on Mainnet to satisfy the base reserve requirement and pay network transaction fees (base fee: 100 stroops / 0.00001 XLM).
   - Verify balance using Stellar CLI:
     ```bash
     stellar account info --source GYOUR_PUBLIC_KEY --network mainnet
     ```

### 5.2 Network Constants for Mainnet

Ensure your `.env.production` includes:

```bash
STELLAR_NETWORK=mainnet
STELLAR_HORIZON_URL=https://horizon.stellar.org
SOROBAN_RPC_URL=https://soroban.stellar.org
```

Network passphrase for verification in code/scripts:
```
Public Global Stellar Network ; September 2015
```

### 5.3 Building and Deploying Contracts to Mainnet

1. **Compile Optimized WASM**:
   ```bash
   rustup target add wasm32-unknown-unknown
   ./scripts/build.sh
   ```

2. **Deploy Each Contract to Mainnet**:
   ```bash
   # Deploy analytics contract
   ./scripts/deploy.sh mainnet analytics

   # Deploy token contract
   ./scripts/deploy.sh mainnet token

   # Deploy certificate contract
   ./scripts/deploy.sh mainnet certificate

   # Deploy governance contract
   ./scripts/deploy.sh mainnet governance
   ```

3. **Verify Deployment & Record Addresses**:
   The deployment script automatically logs the assigned contract IDs to `scripts/deployed-contracts.json`.
   Copy the generated contract IDs into your `.env.production`:
   ```bash
   ANALYTICS_CONTRACT_ID=C...
   TOKEN_CONTRACT_ID=C...
   CERTIFICATE_CONTRACT_ID=C...
   GOVERNANCE_CONTRACT_ID=C...
   ```

4. **Soroban State TTL (Rent) Management**:
   Mainnet Soroban contracts require periodic rent renewal for instance and storage data. TTL extension is automated by the backend (see [Section 10](#10-contract-storage-ttl-management)); for a one-off manual extension use:
   ```bash
   stellar contract extend --network mainnet --id $ANALYTICS_CONTRACT_ID --durability persistent --ledgers-to-extend 500000
   ```

### 5.4 XLM Balance Monitoring & Top-Up Procedure

Every Stellar transaction (certificate issuance, reward minting, contract calls) consumes XLM for fees. If the distribution account (`STELLAR_SECRET_KEY` / `STELLAR_PUBLIC_KEY`) runs out of XLM, all Stellar operations fail with `INSUFFICIENT_BALANCE`, blocking certificate issuance for every student.

#### Thresholds

| Level | Condition | Action |
|-------|-----------|--------|
| **WARNING** | Balance < **50 XLM** | Top up during the next business day; alert is sent to Slack. |
| **CRITICAL** | Balance < **10 XLM** | Top up immediately; urgent PagerDuty/Slack alert fires. |

A nightly GitHub Actions workflow runs `scripts/health-check.sh`, which checks the balance and fails the job when a threshold is breached. The backend also emits the Prometheus gauge `stellar_account_xlm_balance` (in XLM) so alerting rules can fire continuously.

#### Checking the Balance Manually

Via Horizon:

```bash
curl -sf "$STELLAR_HORIZON_URL/accounts/$STELLAR_PUBLIC_KEY" \
  | jq -r '.balances[] | select(.asset_type == "native") | .balance'
```

Via Stellar CLI:

```bash
stellar account info --source "$STELLAR_PUBLIC_KEY" --network mainnet
```

Via the health-check script (uses the same thresholds as the nightly job):

```bash
STELLAR_HORIZON_URL=https://horizon.stellar.org \
STELLAR_PUBLIC_KEY=GYOUR_PUBLIC_KEY \
  ./scripts/health-check.sh
```

#### Top-Up Procedure

1. **Confirm the current balance** using one of the commands above and note the shortfall against the 50 XLM warning threshold.
2. **Send XLM from the funding source** (cold issuer account, exchange withdrawal, or treasury wallet) to the distribution account public key (`STELLAR_PUBLIC_KEY`). A top-up to ~100 XLM gives comfortable headroom for several weeks of fees.
   - From another Stellar account you control:
     ```bash
     stellar tx new payment \
       --source "$FUNDING_SECRET_KEY" \
       --destination "$STELLAR_PUBLIC_KEY" \
       --asset native \
       --amount 100 \
       --network mainnet
     ```
   - From an exchange: withdraw XLM to the `STELLAR_PUBLIC_KEY` address, including the memo if the exchange requires one.
3. **Wait for ledger confirmation** (typically 5–10 seconds) and re-check the balance with the Horizon query above. The native balance should reflect the new amount.
4. **Verify a transaction succeeds** by issuing a test certificate or calling the balance endpoint:
   ```bash
   curl -f https://api.yourdomain.com/api/v1/stellar/balance/$STELLAR_PUBLIC_KEY
   ```
5. **Record the top-up** in the operations log (date, amount, funding source, transaction hash) for audit purposes.

#### Verifying the Prometheus Gauge & Alert Rule

After topping up, confirm monitoring has picked up the new balance:

```bash
# Query the gauge from Prometheus
curl -s "http://localhost:9090/api/v1/query?query=stellar_account_xlm_balance" | jq .
```

The returned value should match the Horizon balance. The alert rule (`StellarAccountXlmBalanceLow` / `StellarAccountXlmBalanceCritical`) evaluates this gauge; once the balance is above 50 XLM the alert should resolve automatically on the next scrape/evaluation interval. If the gauge is missing, check that the backend's `/metrics` endpoint is being scraped and that `STELLAR_PUBLIC_KEY` is set in the backend environment.

---

## 6. Reverse Proxy & SSL/TLS Setup

Place Nginx in front of Docker containers for TLS termination, gzip/brotli compression, and security headers.

### 6.1 Sample Nginx Configuration (`/etc/nginx/sites-available/scoopdope`)

```nginx
# Rate limiting zone
limit_req_zone $binary_remote_addr zone=api_limit:10m rate=30r/s;

# Redirect HTTP to HTTPS
server {
    listen 80;
    listen [::]:80;
    server_name scoopdope.yourdomain.com api.yourdomain.com;
    return 301 https://$host$request_uri;
}

# Main Application & API Server
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name scoopdope.yourdomain.com;

    # SSL Certificates (managed via Certbot)
    ssl_certificate /etc/letsencrypt/live/scoopdope.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/scoopdope.yourdomain.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;

    # Security Headers
    add_header X-Frame-Options "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://horizon.stellar.org https://soroban.stellar.org;" always;

    # API Proxy Routing
    location /api/ {
        limit_req zone=api_limit burst=20 nodelay;
        proxy_pass http://127.0.0.1:3000/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 90;
    }

    # Frontend Proxy Routing
    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable the configuration and obtain SSL certificates via Certbot:

```bash
sudo ln -s /etc/nginx/sites-available/scoopdope /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx

# Issue Let's Encrypt certificates
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d scoopdope.yourdomain.com -d api.yourdomain.com
```

---

## 7. Database Migrations & Initial Setup

TypeORM schema synchronization (`synchronize: true`) is **disabled** in production to prevent unintentional data drops. Schema changes must be applied via migrations.

### 7.1 Running Pending Migrations

Run database migrations inside the running backend container:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec backend npm run migration:run
```

### 7.2 Inspecting Migration Status

To check which migrations have been applied:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec backend npm run migration:show
```

---

## 8. Health Checks & Verification

After deployment, perform verification checks to ensure all subsystems are functioning.

### 8.1 API & Database Health Check

```bash
curl -f https://api.yourdomain.com/api/v1/health
```

Expected response (`200 OK`):
```json
{
  "status": "ok",
  "info": {
    "database": { "status": "up" },
    "redis": { "status": "up" }
  }
}
```

### 8.2 Stellar Mainnet Connectivity Verification

Query the distribution wallet balance via the API:

```bash
curl -f https://api.yourdomain.com/api/v1/stellar/balance/GYOUR_DISTRIBUTION_PUBLIC_KEY
```

Expected response:
```json
{
  "balances": [
    {
      "asset_type": "native",
      "balance": "48.5000000"
    }
  ]
}
```

---

## 9. Operations, Monitoring & Rollbacks

### 9.1 Zero-Downtime Deployment & Updates

When updating to a new version:

```bash
# 1. Fetch latest changes
git pull origin main

# 2. Rebuild images with new commit
docker compose -f docker-compose.prod.yml --env-file .env.production build backend frontend

# 3. Apply any database migrations
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm backend npm run migration:run

# 4. Restart containers with zero downtime
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --no-deps backend frontend

# 5. Clean up old dangling images
docker image prune -f
```

### 9.2 Automated Database Backups

Configure a daily cron job for PostgreSQL backups:

```bash
# Create backup directory
sudo mkdir -p /var/backups/scoopdope

# Add cron task: /etc/cron.d/scoopdope-db-backup
0 3 * * * root docker exec scoopdope-postgres-1 pg_dump -U scoopdope scoopdope | gzip > /var/backups/scoopdope/db-$(date +\%Y\%m\%d-\%H\%M\%S).sql.gz

# Retain backups for 30 days
0 4 * * * root find /var/backups/scoopdope/ -name "*.sql.gz" -mtime +30 -delete
```

### 9.3 Rollback Procedure

If a deployment fails:

1. **Revert Application Containers**:
   ```bash
   # Re-tag previous known stable image or checkout previous commit
   git checkout <PREVIOUS_COMMIT_TAG>
   docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
   ```

2. **Revert Database Migration (if needed)**:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.production exec backend npm run migration:revert
   ```

3. **Restore Database from Backup (disaster recovery)**:
   ```bash
   gunzip < /var/backups/scoopdope/db-YYYYMMDD-HHMMSS.sql.gz | \
     docker exec -i scoopdope-postgres-1 psql -U scoopdope -d scoopdope
   ```

---

## 10. Contract Storage TTL Management

### 10.1 Why TTL Management Matters

Soroban storage entries (`instance` and `persistent`) have a **Time To Live (TTL)** measured in ledgers. When an entry's TTL reaches zero, the entry is **permanently deleted** from the ledger and cannot be recovered. For scoopdope contracts this would mean irreversible loss of:

- Certificate records
- Reputation scores
- Governance proposals and votes
- Token balances and analytics state

At ~5 seconds per ledger, 100,000 ledgers is roughly **6 months** of remaining lifetime. All contracts therefore expose a maintenance entrypoint and the backend renews TTLs automatically on a monthly schedule.

### 10.2 The `extend_ttl` Contract Entrypoint

Every scoopdope contract (analytics, token, certificate, governance) implements:

```rust
pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
    env.storage().instance().extend_ttl(threshold, extend_to);
}
```

- `threshold`: only extend if the current TTL is below this many ledgers.
- `extend_to`: the new TTL (in ledgers) to set when the threshold is met.

The backend calls this with a threshold of `100_000` and an extension target of `500_000` ledgers (~2.5 years), so entries are renewed well before they can expire.

### 10.3 Automated Monthly Renewal (Backend Cron Job)

The backend runs a scheduled job decorated with `@Cron('0 0 1 * *')` (00:00 on the first day of every month). It iterates over all configured contract IDs (`ANALYTICS_CONTRACT_ID`, `TOKEN_CONTRACT_ID`, `CERTIFICATE_CONTRACT_ID`, `GOVERNANCE_CONTRACT_ID`) and submits an `extend_ttl` invocation for each, signed by the distribution account.

Requirements for the job to succeed:

- `STELLAR_SECRET_KEY` must be funded with enough XLM to pay fees for the four invocations.
- `SOROBAN_RPC_URL` must be reachable from the backend container.
- The backend process must be running with the scheduler enabled (default in production).

Job results are logged; check them with:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production logs backend | grep -i extend_ttl
```

### 10.4 Manual TTL Extension

If the cron job was missed (e.g. backend downtime) or you want to renew immediately after a deployment, invoke the contract entrypoint directly:

```bash
# Extend the instance TTL of a single contract (threshold 100k, extend to 500k ledgers)
stellar contract invoke \
  --network mainnet \
  --id $CERTIFICATE_CONTRACT_ID \
  --source $STELLAR_SECRET_KEY \
  -- extend_ttl --threshold 100000 --extend_to 500000
```

Repeat for each contract ID, or use the maintenance script:

```bash
./scripts/extend-ttl.sh mainnet
```

### 10.5 Monitoring & Alerting

A monitoring check queries the remaining TTL of each contract's storage entries. An **alert is raised when the minimum remaining TTL drops below 100,000 ledgers (~6 months)**. The alert is surfaced through the backend monitoring/logging pipeline and should be routed to the on-call channel.

### 10.6 Responding to a TTL Alert

When a TTL alert fires:

1. **Confirm the current TTL** for the affected contract (via the monitoring endpoint or `stellar contract invoke` read call).
2. **Check the cron job logs** for failures (RPC errors, insufficient XLM balance, missing contract ID).
3. **Run a manual extension immediately** using the command in [Section 10.4](#104-manual-ttl-extension).
4. **Verify the new TTL** is above the 100,000-ledger threshold.
5. **Fix the root cause** (top up the distribution account, correct `SOROBAN_RPC_URL`, restart the backend) so the next monthly run succeeds.
6. **Record the incident** and, if the alert was caused by a missed schedule, confirm the next `@Cron('0 0 1 * *')` run completes successfully.
