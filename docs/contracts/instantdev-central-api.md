# InstantDev Central Brain — CLI API Contract (v1 Draft)

This document defines the HTTP+JSON contract between the AIGov CLI (Local Brain) and InstantDev (Central Brain).

## Security & Isolation Invariants
- **No Credentials in Transit to Central:** User API keys, endpoint tokens, OAuth/session material for external tools, and raw prompt/response text (unless policy explicitly enables content logging) **never** appear in any request payload.
- **Tenant Isolation (`H-010`):** Every authenticated endpoint is scoped by `org_id` / `tenant_id` derived from the verified bearer token. Cross-tenant resource/audit access must return `403 Forbidden` or `404 Not Found`.

---

## 1. Authentication (OAuth 2.0 Device Authorisation Flow)

### `POST /v1/oauth/device/code`
Initiates terminal login (`aigov login`).
- **Response `200`:**
  ```json
  {
    "device_code": "opaque-device-code",
    "user_code": "WDJB-MJHT",
    "verification_uri": "https://app.instantdev.example/activate",
    "verification_uri_complete": "https://app.instantdev.example/activate?user_code=WDJB-MJHT",
    "expires_in": 600,
    "interval": 5
  }
  ```

### `POST /v1/oauth/token`
Polls for token or exchanges a refresh token.
- **Request:** `{ "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": "..." }` or `{ "grant_type": "refresh_token", "refresh_token": "..." }`
- **Response `200`:**
  ```json
  {
    "access_token": "jwt-short-lived",
    "refresh_token": "opaque-refresh-token",
    "token_type": "Bearer",
    "expires_in": 900
  }
  ```

### `POST /v1/oauth/revoke`
Revokes refresh/access tokens on `aigov logout`.

### `GET /v1/me`
Returns identity for `aigov whoami`.
- **Response `200`:**
  ```json
  {
    "user_id": "usr_...",
    "email": "dev@example.com",
    "org_id": "org_...",
    "tenant_id": "ten_...",
    "roles": ["developer"],
    "effective_policy_version": "pol_v12"
  }
  ```

---

## 2. Signed Policy Bundle

### `GET /v1/policy/bundle`
Returns the signed policy bundle and resource allow-list for the authenticated user/org.
- **Response `200`:**
  ```json
  {
    "bundle_id": "bnd_...",
    "org_id": "org_...",
    "policy_version": "pol_v12",
    "issued_at": "2026-12-02T07:00:00Z",
    "expires_at": "2026-12-09T07:00:00Z",
    "algorithm": "Ed25519",
    "key_id": "key_2026_12",
    "payload": {
      "rules": {},
      "resource_allowlist": []
    },
    "signature": "base64url-signature"
  }
  ```

---

## 3. User-Owned Resource Registration

### `POST /v1/resources`
Registers or updates metadata for a user-owned resource (`aigov resource add`).
- **Request:**
  ```json
  {
    "alias": "my-ollama",
    "kind": "local_llm",
    "provider": "ollama",
    "scope": "personal",
    "models": [{ "name": "llama3.1:8b", "version": "sha256:..." }],
    "account_alias": null
  }
  ```
- **Response `201`:** Returns resource record including `resource_id` and `approval_state` (`pending | approved | denied | revoked`).

### `DELETE /v1/resources/:resource_id`
Marks a resource `revoked` in Central (`aigov resource remove`).

---

## 4. Durable Usage & Audit Sync

### `POST /v1/sync/events`
Idempotent batch ingestion for queued usage records and audit event hashes/findings (`D-003`).
- **Request:** `{ "idempotency_key": "uuid", "events": [...], "usage": [...] }`
- **Response `202`:** `{ "accepted": 12, "duplicates": 0 }`
