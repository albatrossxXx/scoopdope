# API Integration Guide

This guide is for third-party developers building integrations against the platform API. It covers authentication, error handling, webhooks, Stellar wallet integration, rate limiting, versioning, and a quickstart with the most common operations.

For endpoint schemas, see the interactive Swagger documentation at `/api/docs`. For the full list of error codes, see [`docs/api-error-codes.md`](./api-error-codes.md).

## Table of Contents

1. [Quickstart](#1-quickstart)
2. [Authentication](#2-authentication)
3. [Error Handling](#3-error-handling)
4. [Webhooks](#4-webhooks)
5. [Stellar Integration](#5-stellar-integration)
6. [Rate Limiting](#6-rate-limiting)
7. [Versioning](#7-versioning)

---

## 1. Quickstart

All examples assume the API is reachable at `https://api.example.com` (replace with your environment's base URL) and that you have obtained an access token (see [Authentication](#2-authentication)).

Set a couple of shell variables to keep the examples short:

```bash
export API_BASE="https://api.example.com"
export API_TOKEN="<your-access-token>"
```

### 1.1 Authenticate and obtain a token

```bash
curl -X POST "$API_BASE/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "developer@example.com",
    "password": "<your-password>"
  }'
```

Response:

```json
{
  "accessToken": "<jwt>",
  "refreshToken": "<refresh-token>",
  "expiresIn": 900,
  "tokenType": "Bearer"
}
```

### 1.2 List your resources

```bash
curl -X GET "$API_BASE/api/v1/certificates?limit=20&offset=0" \
  -H "Authorization: Bearer $API_TOKEN"
```

### 1.3 Create a resource

```bash
curl -X POST "$API_BASE/api/v1/certificates" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Introduction to Stellar",
    "recipientEmail": "student@example.com",
    "metadata": { "courseId": "course-123" }
  }'
```

### 1.4 Retrieve a single resource

```bash
curl -X GET "$API_BASE/api/v1/certificates/<certificate-id>" \
  -H "Authorization: Bearer $API_TOKEN"
```

### 1.5 Register a webhook

```bash
curl -X POST "$API_BASE/api/v1/webhooks" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://your-app.example.com/webhooks/platform",
    "events": ["certificate.issued", "certificate.revoked"],
    "secret": "<your-webhook-signing-secret>"
  }'
```

> **Note:** Never embed real credentials in source control. Load tokens and secrets from environment variables or a secrets manager.

---

## 2. Authentication

The API uses short-lived **JWT access tokens** paired with **refresh tokens**.

- **Access token**: sent as `Authorization: Bearer <token>`. Default lifetime is 15 minutes (`expiresIn` is returned in seconds).
- **Refresh token**: used to obtain a new access token without re-entering credentials. Store it securely (e.g. an httpOnly cookie or encrypted server-side store).

### 2.1 Token lifecycle

1. `POST /api/v1/auth/login` → returns `accessToken` + `refreshToken`.
2. Call API endpoints with `Authorization: Bearer <accessToken>`.
3. When the access token expires (HTTP `401` with error code `TOKEN_EXPIRED`), call `POST /api/v1/auth/refresh` with the refresh token.
4. Replace the stored access token and retry the failed request.
5. On `REFRESH_TOKEN_EXPIRED` or `REFRESH_TOKEN_REVOKED`, re-authenticate via login.

### 2.2 TypeScript example

```typescript
interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number; // seconds
}

class ApiClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private expiresAt = 0;

  constructor(private readonly baseUrl: string) {}

  async login(email: string, password: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw new Error(`Login failed: ${res.status}`);
    const tokens = (await res.json()) as TokenPair;
    this.storeTokens(tokens);
  }

  private storeTokens(tokens: TokenPair): void {
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
    // Refresh 60 seconds before expiry to avoid races.
    this.expiresAt = Date.now() + (tokens.expiresIn - 60) * 1000;
  }

  private async refresh(): Promise<void> {
    if (!this.refreshToken) throw new Error('No refresh token available');
    const res = await fetch(`${this.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: this.refreshToken }),
    });
    if (!res.ok) {
      // Refresh token is invalid/expired — force re-login.
      this.accessToken = null;
      this.refreshToken = null;
      throw new Error('Refresh failed; re-authentication required');
    }
    const tokens = (await res.json()) as TokenPair;
    this.storeTokens(tokens);
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.accessToken || Date.now() >= this.expiresAt) {
      await this.refresh();
    }

    const doFetch = () =>
      fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
        },
      });

    let res = await doFetch();

    // Handle token expiry mid-flight: refresh once and retry.
    if (res.status === 401) {
      const body = await res.clone().json().catch(() => ({}));
      if (body?.code === 'TOKEN_EXPIRED') {
        await this.refresh();
        res = await doFetch();
      }
    }

    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(`API error ${res.status}: ${error.code ?? 'UNKNOWN'}`);
    }
    return (await res.json()) as T;
  }
}

// Usage
const client = new ApiClient('https://api.example.com');
await client.login('developer@example.com', process.env.API_PASSWORD!);
const certificates = await client.request('/api/v1/certificates?limit=20');
```

### 2.3 Python example

```python
import os
import time
from typing import Any, Optional

import requests


class ApiClient:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.access_token: Optional[str] = None
        self.refresh_token: Optional[str] = None
        self.expires_at: float = 0.0
        self.session = requests.Session()

    def login(self, email: str, password: str) -> None:
        resp = self.session.post(
            f"{self.base_url}/api/v1/auth/login",
            json={"email": email, "password": password},
            timeout=10,
        )
        resp.raise_for_status()
        self._store_tokens(resp.json())

    def _store_tokens(self, tokens: dict[str, Any]) -> None:
        self.access_token = tokens["accessToken"]
        self.refresh_token = tokens["refreshToken"]
        # Refresh 60 seconds before expiry to avoid races.
        self.expires_at = time.time() + (tokens["expiresIn"] - 60)

    def _refresh(self) -> None:
        if not self.refresh_token:
            raise RuntimeError("No refresh token available")
        resp = self.session.post(
            f"{self.base_url}/api/v1/auth/refresh",
            json={"refreshToken": self.refresh_token},
            timeout=10,
        )
        if not resp.ok:
            # Refresh token is invalid/expired — force re-login.
            self.access_token = None
            self.refresh_token = None
            raise RuntimeError("Refresh failed; re-authentication required")
        self._store_tokens(resp.json())

    def request(self, method: str, path: str, **kwargs: Any) -> Any:
        if not self.access_token or time.time() >= self.expires_at:
            self._refresh()

        headers = {
            **kwargs.pop("headers", {}),
            "Authorization": f"Bearer {self.access_token}",
            "Content-Type": "application/json",
        }

        resp = self.session.request(
            method, f"{self.base_url}{path}", headers=headers, timeout=10, **kwargs
        )

        # Handle token expiry mid-flight: refresh once and retry.
        if resp.status_code == 401:
            body = resp.json() if resp.content else {}
            if body.get("code") == "TOKEN_EXPIRED":
                self._refresh()
                headers["Authorization"] = f"Bearer {self.access_token}"
                resp = self.session.request(
                    method, f"{self.base_url}{path}", headers=headers, timeout=10, **kwargs
                )

        if not resp.ok:
            error = resp.json() if resp.content else {}
            raise RuntimeError(
                f"API error {resp.status_code}: {error.get('code', 'UNKNOWN')}"
            )
        return resp.json()


# Usage
client = ApiClient("https://api.example.com")
client.login("developer@example.com", os.environ["API_PASSWORD"])
certificates = client.request("GET", "/api/v1/certificates", params={"limit": 20})
```

### 2.4 Security best practices

- Never log access or refresh tokens.
- Store refresh tokens server-side; do not expose them to browser JavaScript.
- Rotate refresh tokens on every use if the API returns a new one.
- Revoke tokens on logout via `POST /api/v1/auth/logout`.

---

## 3. Error Handling

All errors return a JSON body with a stable machine-readable `code`:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "recipientEmail must be a valid email address",
  "details": { "field": "recipientEmail" },
  "requestId": "req_01HZX..."
}
```

Always log `requestId` — support can use it to trace a request end-to-end.

### 3.1 Error code reference

The following codes are defined in [`docs/api-error-codes.md`](./api-error-codes.md). Retry guidance is included for each.

| Code | HTTP Status | Meaning | Retry? |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Malformed request syntax or body | No — fix the request |
| `VALIDATION_ERROR` | 422 | Request body failed schema validation | No — fix the payload |
| `UNAUTHORIZED` | 401 | Missing or invalid credentials | No — re-authenticate |
| `TOKEN_EXPIRED` | 401 | Access token has expired | Yes — refresh token, then retry once |
| `REFRESH_TOKEN_EXPIRED` | 401 | Refresh token has expired | No — re-login |
| `REFRESH_TOKEN_REVOKED` | 401 | Refresh token was revoked | No — re-login |
| `FORBIDDEN` | 403 | Authenticated but not permitted | No — check scopes/roles |
| `NOT_FOUND` | 404 | Resource does not exist | No |
| `CONFLICT` | 409 | Resource already exists or state conflict | No — resolve conflict |
| `RATE_LIMITED` | 429 | Too many requests | Yes — back off per `Retry-After` |
| `PAYLOAD_TOO_LARGE` | 413 | Request body exceeds size limit | No — reduce payload |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | `Content-Type` not supported | No — send `application/json` |
| `INTERNAL_ERROR` | 500 | Unexpected server error | Yes — exponential backoff, max 5 attempts |
| `SERVICE_UNAVAILABLE` | 503 | Temporary outage or maintenance | Yes — exponential backoff, max 5 attempts |
| `GATEWAY_TIMEOUT` | 504 | Upstream timeout | Yes — exponential backoff, max 5 attempts |
| `WEBHOOK_DELIVERY_FAILED` | 502 | Webhook endpoint unreachable | Yes — the platform retries automatically |

> If `docs/api-error-codes.md` adds new codes, they will be reflected here in the next guide revision. Treat unknown codes as non-retryable unless the HTTP status is `429`, `5xx`, or `408`.

### 3.2 Retry guidance

- **Retryable**: `TOKEN_EXPIRED` (after refresh), `RATE_LIMITED`, `INTERNAL_ERROR`, `SERVICE_UNAVAILABLE`, `GATEWAY_TIMEOUT`, and any `5xx`/`408`.
- **Non-retryable**: all `4xx` codes except `408`, `429`, and `TOKEN_EXPIRED`.
- Use **exponential backoff with jitter** (see [Rate Limiting](#6-rate-limiting)).
- Cap retries at **5 attempts** for `5xx` errors.
- Make retries **idempotent**: send an `Idempotency-Key` header on `POST` requests so retries do not create duplicates.

```typescript
async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 5,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      attempt++;
      const status: number | undefined = err?.status;
      const retryable =
        status === 429 || status === 408 || (status !== undefined && status >= 500);
      if (!retryable || attempt >= maxAttempts) throw err;

      const base = status === 429 ? 2000 : 500 * 2 ** (attempt - 1);
      const jitter = Math.random() * base * 0.5;
      await new Promise((r) => setTimeout(r, base + jitter));
    }
  }
}
```

---

## 4. Webhooks

Webhooks let your application receive real-time notifications when events occur on the platform.

### 4.1 Registering a webhook

```bash
curl -X POST "$API_BASE/api/v1/webhooks" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://your-app.example.com/webhooks/platform",
    "events": ["certificate.issued", "certificate.revoked"],
    "secret": "<your-webhook-signing-secret>"
  }'
```

The response includes a `webhookId` and the `secret` (only returned once — store it securely).

### 4.2 Event types

| Event | Description |
| --- | --- |
| `certificate.issued` | A certificate was issued and anchored on Stellar |
| `certificate.revoked` | A previously issued certificate was revoked |
| `certificate.updated` | Certificate metadata was updated |
| `wallet.linked` | A Stellar wallet was linked to an account |
| `wallet.unlinked` | A Stellar wallet was unlinked |
| `payment.completed` | A payment was confirmed |
| `payment.failed` | A payment failed |

### 4.3 Payload schema

Every webhook delivery is a `POST` with `Content-Type: application/json` and the following envelope:

```json
{
  "id": "evt_01HZX...",
  "type": "certificate.issued",
  "createdAt": "2025-01-15T12:34:56Z",
  "apiVersion": "2025-01-01",
  "data": {
    "certificateId": "cert_123",
    "recipientEmail": "student@example.com",
    "stellarTransactionHash": "a1b2c3...",
    "issuedAt": "2025-01-15T12:34:56Z"
  }
}
```

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Unique event ID (use for deduplication) |
| `type` | string | Event type (see table above) |
| `createdAt` | string (ISO 8601) | When the event occurred |
| `apiVersion` | string | API version that produced the event |
| `data` | object | Event-specific payload |

### 4.4 Signature verification

Each delivery includes headers:

- `X-Webhook-Signature`: hex-encoded HMAC-SHA256 of the raw request body using your webhook secret.
- `X-Webhook-Timestamp`: Unix timestamp (seconds) when the delivery was signed.
- `X-Webhook-Id`: the event ID.

Verify the signature **before** parsing the body, and reject deliveries older than 5 minutes to prevent replay attacks.

#### TypeScript (Express)

```typescript
import crypto from 'crypto';
import express from 'express';

const app = express();

// IMPORTANT: use the raw body for signature verification.
app.post(
  '/webhooks/platform',
  express.raw({ type: 'application/json' }),
  (req, res) => {
    const signature = req.header('X-Webhook-Signature') ?? '';
    const timestamp = req.header('X-Webhook-Timestamp') ?? '';
    const secret = process.env.WEBHOOK_SECRET!;

    // Reject stale deliveries (> 5 minutes).
    const age = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!timestamp || Number.isNaN(age) || age > 300) {
      return res.status(400).send('Stale webhook');
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${req.body.toString('utf8')}`)
      .digest('hex');

    const valid =
      signature.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));

    if (!valid) return res.status(401).send('Invalid signature');

    const event = JSON.parse(req.body.toString('utf8'));
    // Deduplicate by event.id before processing.
    console.log('Received event', event.id, event.type);

    // Acknowledge quickly; process asynchronously.
    res.status(200).send('OK');
  },
);
```

#### Python (Flask)

```python
import hashlib
import hmac
import os
import time

from flask import Flask, request

app = Flask(__name__)


@app.post("/webhooks/platform")
def handle_webhook():
    signature = request.headers.get("X-Webhook-Signature", "")
    timestamp = request.headers.get("X-Webhook-Timestamp", "")
    secret = os.environ["WEBHOOK_SECRET"].encode()

    # Reject stale deliveries (> 5 minutes).
    try:
        age = abs(time.time() - float(timestamp))
    except (TypeError, ValueError):
        return "Stale webhook", 400
    if age > 300:
        return "Stale webhook", 400

    raw_body = request.get_data(as_text=True)
    expected = hmac.new(
        secret, f"{timestamp}.{raw_body}".encode(), hashlib.sha256
    ).hexdigest()

    if not hmac.compare_digest(signature, expected):
        return "Invalid signature", 401

    event = request.get_json()
    # Deduplicate by event["id"] before processing.
    print("Received event", event["id"], event["type"])

    # Acknowledge quickly; process asynchronously.
    return "OK", 200
```

### 4.5 Delivery semantics

- Deliveries are **at-least-once**. Deduplicate using `event.id`.
- Respond with `2xx` within **5 seconds**; otherwise the delivery is retried.
- Failed deliveries are retried with exponential backoff for up to **24 hours**.
- Use the webhook management endpoints (`GET /api/v1/webhooks`, `DELETE /api/v1/webhooks/{id}`) to inspect or remove registrations.

---

## 5. Stellar Integration

The platform anchors certificates on the Stellar network. This section explains how to link a Stellar wallet and what happens when a certificate is issued.

### 5.1 Linking a Stellar wallet

1. **Generate a keypair** (or use an existing Stellar wallet). The user's public key (`G...`) is what you link; the secret key never leaves the user's control.
2. **Request a linking challenge**:

   ```bash
   curl -X POST "$API_BASE/api/v1/wallets/link/challenge" \
     -H "Authorization: Bearer $API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{ "publicKey": "GABC...XYZ" }'
   ```

   Response:

   ```json
   {
     "challenge": "platform-link:nonce-123",
     "expiresAt": "2025-01-15T12:40:00Z"
   }
   ```

3. **Sign the challenge** with the wallet's secret key (using a Stellar SDK such as `@stellar/stellar-sdk` for TypeScript or `stellar-sdk` for Python).
4. **Submit the signed challenge**:

   ```bash
   curl -X POST "$API_BASE/api/v1/wallets/link" \
     -H "Authorization: Bearer $API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{
       "publicKey": "GABC...XYZ",
       "challenge": "platform-link:nonce-123",
       "signature": "<base64-signature>"
     }'
   ```

5. On success, the response returns the linked wallet record and a `wallet.linked` webhook event is emitted.

> **Note:** A wallet can only be linked to one account at a time. Attempting to link an already-linked wallet returns `CONFLICT`.

### 5.2 What happens when a certificate is issued

When you create a certificate (`POST /api/v1/certificates`):

1. The platform validates the request and creates a certificate record.
2. If the recipient has a linked Stellar wallet (or one is supplied in the request), the platform builds a Stellar transaction containing the certificate hash and metadata.
3. The transaction is submitted to the Stellar network and confirmed.
4. The certificate record is updated with `stellarTransactionHash` and `status: "issued"`.
5. A `certificate.issued` webhook event is delivered with the transaction hash.

If the recipient has **no linked wallet**, the certificate is created in `pending_wallet` status and anchored once a wallet is linked. You can poll `GET /api/v1/certificates/{id}` or listen for `certificate.issued`.

### 5.3 Verifying a certificate on-chain

Use the `stellarTransactionHash` from the certificate record to look up the transaction on a Stellar explorer (e.g. Stellar Expert) or via Horizon:

```bash
curl "https://horizon.stellar.org/transactions/<stellarTransactionHash>"
```

---

## 6. Rate Limiting

The API enforces per-token rate limits. Every response includes rate-limit headers:

| Header | Description |
| --- | --- |
| `X-RateLimit-Limit` | Maximum requests allowed in the current window |
| `X-RateLimit-Remaining` | Requests remaining in the current window |
| `X-RateLimit-Reset` | Unix timestamp (seconds) when the window resets |
| `Retry-After` | Seconds to wait before retrying (present on `429` responses) |

### 6.1 Back-off algorithm

When you receive `429 RATE_LIMITED`:

1. Read `Retry-After` if present and sleep that many seconds.
2. Otherwise, compute `wait = min(base * 2^attempt, maxWait)` with `base = 1s`, `maxWait = 60s`.
3. Add **jitter**: `wait += random(0, wait * 0.5)`.
4. Retry up to **5 times**, then surface the error.

```typescript
async function fetchWithBackoff(url: string, init: RequestInit): Promise<Response> {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(url, init);
    if (res.status !== 429) return res;

    const retryAfter = Number(res.headers.get('Retry-After'));
    const base = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : Math.min(1000 * 2 ** attempt, 60_000);
    const wait = base + Math.random() * base * 0.5;
    await new Promise((r) => setTimeout(r, wait));
  }
  throw new Error('Rate limit exceeded after retries');
}
```

### 6.2 Best practices

- Watch `X-RateLimit-Remaining` and proactively slow down when it drops below 10% of the limit.
- Batch reads where possible and cache responses that change infrequently.
- Use webhooks instead of polling to reduce request volume.

---

## 7. Versioning

The API is versioned in the URL path: `/api/v1/...`. Breaking changes are introduced only in new major versions (`/api/v2/...`).

### 7.1 Pinning to a version

- Always call a versioned path (`/api/v1/...`); unversioned paths are not supported.
- Optionally send an `X-API-Version` header to pin to a specific dated revision within a major version (e.g. `X-API-Version: 2025-01-01`). If omitted, the latest revision of the major version is used.
- Webhook payloads include `apiVersion` so you can branch on the revision that produced the event.

```bash
curl -X GET "$API_BASE/api/v1/certificates" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "X-API-Version: 2025-01-01"
```

### 7.2 Migration timeline

| Phase | Duration | What happens |
| --- | --- | --- |
| Announcement | Day 0 | New major version released; changelog published |
| Parallel support | 6 months | Old and new versions both supported |
| Deprecation warnings | 3 months | Old version returns `Deprecation` and `Sunset` headers |
| Sunset | Day 270 | Old version returns `410 Gone` |

- Deprecated endpoints include `Deprecation: true` and `Sunset: <date>` response headers.
- Subscribe to the changelog or watch the repository releases to be notified of new versions.
- Test against the new version in a staging environment before the sunset date.

---

## Further Reading

- [API Error Codes](./api-error-codes.md)
- Interactive Swagger documentation: `/api/docs`
- Repository README for setup and local development instructions