# heron-transfer

Azure Function (Node 22, v4 programming model) that copies Heron's test videos from one blob
container to another with the Function's managed identity. Demo code for the *Architecture Under
Fire* mission (CloudChrono): it holds no secret.

## Routes

| Method | Route | Auth | Effect |
|---|---|---|---|
| GET | `/api/transfers/health` | anonymous | `200 {"ok":true,"source":"<account>/<container>","target":"<account>/<container>"}`, or `503 {"ok":false,"missing":[...]}` naming the app settings that are missing. |
| POST | `/api/transfers` | see below | Copies blobs from the source to the target and answers `202 {"ok","copied","failed"}` (`502` when every copy failed). Optional body: `{"prefix": "…", "limit": 20}` (100 at most). |

## Settings

| Setting | Example | Role |
|---|---|---|
| `SOURCE_ACCOUNT` | `<source account name>` | source storage account |
| `SOURCE_CONTAINER` | `trials` | source container |
| `TARGET_ACCOUNT` | `<target account name>` | target storage account |
| `TARGET_CONTAINER` | `videos-dev` | target container |
| `AUTH_TENANT_ID` | `<tenant GUID>` | Entra tenant that issues the callers' tokens |
| `AUTH_AUDIENCE` | `api://<appId>` | audience the token must carry; empty turns the caller check off |
| `AUTH_REQUIRED_ROLE` | `Transfers.Request` | app role the token must carry; empty accepts any valid token for the audience |
| `AZURE_CLIENT_ID` | optional | user-assigned managed identity; empty means the system-assigned one |

The identity needs *Storage Blob Data Reader* on the source and *Storage Blob Data Contributor*
on the target.

## Caller check

`POST /api/transfers` verifies an Entra access token when `AUTH_AUDIENCE` is set: signature
against the tenant's keys (`https://login.microsoftonline.com/<AUTH_TENANT_ID>/discovery/v2.0/keys`),
expiry (60 s of clock tolerance), issuer and audience, then the `roles` claim. Both token versions
are accepted:

| Token | Issuer | Audience |
|---|---|---|
| v1 (a managed identity asking for `resource=api://<appId>`) | `https://sts.windows.net/<tenant>/` | `api://<appId>` |
| v2 | `https://login.microsoftonline.com/<tenant>/v2.0` | `<appId>` |

| Situation | Answer |
|---|---|
| `AUTH_AUDIENCE` empty or unset | no check: anyone who reaches the Function can start a transfer (logged as not authenticated) |
| `AUTH_AUDIENCE` set, `AUTH_TENANT_ID` empty | `503 {"ok":false,"missing":["AUTH_TENANT_ID"]}`: a half-configured gate stays closed |
| no `Authorization: Bearer` header | `401 {"ok":false,"error":"missing_token"}` |
| not a JWT | `401 malformed_token` |
| signature not from the tenant's keys | `401 bad_signature` |
| another tenant's issuer | `401 wrong_issuer` |
| token for another audience | `401 wrong_audience` |
| expired | `401 token_expired` |
| valid token without `AUTH_REQUIRED_ROLE` in `roles` | `403 {"ok":false,"error":"missing_role"}` |
| Entra keys unreachable | `503 {"ok":false,"error":"keys_unavailable"}` |

Every `401` carries `WWW-Authenticate: Bearer error="invalid_token"`. Every refusal is logged as a
warning with its reason and the token's `oid` and `appid` (`azp` in v2) when it could be decoded;
the token itself is never logged.

## Tests

```sh
npm ci
npm test
```

The tests sign their own tokens with a throwaway key: nothing reaches Entra or Azure Storage.

## Package

Each release carries `heron-transfer.zip` (`host.json`, `package.json`, `package-lock.json`,
`src/` and the production `node_modules`, at the root of the archive), ready for a Flex
Consumption deployment:

```sh
npm run package   # writes dist/heron-transfer.zip
```

Release v1.3: `https://github.com/cc-titans/heron-transfer/releases/download/v1.3/heron-transfer.zip`

## `mvp/`

Heron's DEV MVP, since version 1.3 a container image for Azure Container Apps
(`ghcr.io/cc-titans/heron-mvp`), published from `mvp-v*` tags. Its probes (`/probe/prod`,
`/probe/dev`, `/probe/transfer`) tell what the DEV can still read and, when it cannot, whether the
refusal comes from the network (504) or from a permission (403). See [`mvp/README.md`](mvp/README.md).
