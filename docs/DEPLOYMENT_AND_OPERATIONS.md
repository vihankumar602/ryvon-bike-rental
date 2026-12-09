# RYVON — Deployment, Local Startup & Operations Guide

## 1. Canonical Project Root & Folder Map

Open and run commands from the canonical root:
```
D:\COLLEGE\ALL PROJECTS\RYVON\Ryvon Bike NEWWW
```
- **Frontend (React 18 + Vite 5)**: `src/`, `public/`, `index.html`, `vite.config.js`, root `package.json`
- **Backend (Express + Prisma 6 + PostgreSQL)**: `server/src/`, `server/prisma/`, `server/package.json`
- **Vercel Serverless Entry**: `api/index.js` + `vercel.json`
- **Legacy & Backup Archives**: Pre-React static folders (`assets/`, `pages/`), historical prototype (`VELORA BIKE RENTAL/`), and prior nested copy (`Ryvon Bike Rental neww/`) were backed up to `..\Ryvon-Bike-NEWWW-Backup-2026-12-09` and archived to `..\Ryvon-Legacy-Archives-2026-12-09`.

---

## 2. Required Prerequisites (Windows & Production)

- **Node.js** >= 20.10 LTS (tested on Node `v24.13.0` / `npm 11.6.2`)
- **PostgreSQL 15+** (either local PostgreSQL installation OR **Docker Desktop** running PostgreSQL + `btree_gist` extension)
  - Docker one-liner for a clean local PostgreSQL database:
    ```powershell
    docker run --name ryvon-pg -e POSTGRES_USER=ryvon -e POSTGRES_PASSWORD=ryvonpass -e POSTGRES_DB=ryvon -p 5432:5432 -d postgres:16
    ```

---

## 3. Environment Variables (`server/.env` & Vercel Project Settings)

Copy `server/.env.example` to `server/.env` and configure values manually. **Never commit `.env` or secrets to GitHub.**

| Variable | Required? | Purpose / Allowed Values |
|---|---|---|
| `DATABASE_URL` | **Yes** | PostgreSQL connection string (`postgresql://USER:PASS@HOST:5432/DB?sslmode=require`) |
| `JWT_SECRET` | **Yes** | Random secret >= 32 characters (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`) |
| `MFA_ENCRYPTION_KEY` | **Recommended** | Separate 32+ char key for encrypting TOTP MFA secrets at rest |
| `NODE_ENV` | **Yes** | `development` / `test` / `production` |
| `SANDBOX_MODE` | Dev/Test only | `true` or `false`. **Startup refuses to boot if `true` when `NODE_ENV=production`.** |
| `KYC_PROVIDER` | Optional | `unconfigured` (default, fails closed), `sandbox` (dev/test only), `karza`, `signzy`, `digilocker` |
| `KYC_PROVIDER_API_KEY`, `KYC_PROVIDER_BASE_URL` | If live KYC | External DL verification provider API key & endpoint |
| `AADHAAR_OVSE_ENABLED` | Keep `false` | Set `true` ONLY after legal review + UIDAI OVSE certificates |
| `PAYMENT_PROVIDER` | Optional | `unconfigured` (default, fails closed), `sandbox` (dev/test only), `razorpay`, `stripe` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | If Razorpay | Razorpay server keys & webhook HMAC secret |
| `EMAIL_PROVIDER`, `EMAIL_FROM`, `RESEND_API_KEY` | Optional | `unconfigured`, `sandbox` (dev/test only), `resend` |
| `SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID` | Optional | `unconfigured`, `sandbox` (dev/test only), `msg91`, `twilio` |
| `STORAGE_PROVIDER` | Optional | `unconfigured`, `local_private` (dev only), `s3` |
| `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_ENDPOINT` | If `s3` | Private S3 / Cloudflare R2 credentials (never store docs in `public/`) |
| `CORS_ORIGINS` | Production | Comma-separated allowed frontend origins |
| `STAFF_MFA_REQUIRED` | Recommended | `true` (default) enforces TOTP MFA on all `/api/ops`, `/api/assets`, KYC queue, and refund routes |
| `HOLD_TTL_MINUTES` | Optional | Default `30` minutes before unpaid/unverified booking holds auto-expire |
| `DOCUMENT_RETENTION_DAYS` | Optional | Default `90` days retention for private verification uploads |
| `APP_PUBLIC_URL` | Production | Canonical site URL (e.g. `https://ryvon-bike-rental.vercel.app`) |
| `VITE_API_BASE_URL` | Frontend only (if split origin) | Default `/api` when deployed together on Vercel |

> **Never expose server secrets** (`DATABASE_URL`, `JWT_SECRET`, `RAZORPAY_KEY_SECRET`, `MFA_ENCRYPTION_KEY`, `STORAGE_SECRET_ACCESS_KEY`) in any `VITE_*` frontend variable.

---

## 4. Database Setup, Migration & Seeding Commands (Windows PowerShell)

From `D:\COLLEGE\ALL PROJECTS\RYVON\Ryvon Bike NEWWW`:

```powershell
# 1. Install root frontend & backend dependencies strictly from lockfiles
npm ci
npm --prefix server ci

# 2. Generate Prisma Client
npm --prefix server run prisma:generate

# 3. Apply SQL schema migrations (includes btree_gist & bookings_asset_no_overlap exclusion constraint)
npm --prefix server run migrate:deploy

# 4. Seed fleet models, physical bike assets (2 per model), rental extras, and Agreement terms v2026.1
npm --prefix server run seed
```

### Creating Your First Staff / Admin Account
All registrations default to `RIDER`. To promote an authorized operator:
1. Register the user normally via `/register`.
2. In SQL (`psql` or Prisma Studio), promote role:
   ```sql
   UPDATE users SET role = 'ADMIN' WHERE email = 'ops-admin@yourdomain.com';
   ```
3. Have that operator sign in, open `/profile` -> **Settings**, generate a TOTP MFA secret, verify a 6-digit authenticator code, and then access `/ops`.

---

## 5. Local Development & Testing Commands

```powershell
# Start both backend (:3000) and Vite frontend (:5173) together on Windows
npm run dev

# Or run separately in two terminals:
npm --prefix server run dev
npm run dev:vite

# Run backend unit, security & workflow tests (without PostgreSQL)
npm --prefix server test

# Run full PostgreSQL integration tests (requires dedicated disposable TEST_DATABASE_URL)
$env:TEST_DATABASE_URL = "postgresql://ryvon:ryvonpass@localhost:5432/ryvon_test"
npm --prefix server run migrate:deploy
npm --prefix server run seed
npm --prefix server test

# Run frontend production build & UI structural check
npm run build
node src/utils/__tests__/fleetVerification.test.js
```

---

## 6. Production Deployment (Vercel + Managed PostgreSQL)

1. Provision a managed PostgreSQL database (`Neon`, `Supabase`, `RDS`, etc.) with `btree_gist` enabled.
2. Run `migrate:deploy` and `seed` against the production database once.
3. Configure all required production environment variables in Vercel (`NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`, `APP_PUBLIC_URL`, `STORAGE_PROVIDER=s3` + bucket keys, plus any configured `RAZORPAY_*`, `RESEND_*`, `KYC_*` credentials). Ensure `SANDBOX_MODE` is unset or `false`.
4. Build & deploy (`vite build` outputs `dist/`, `vercel.json` routes `/api/(.*)` to `api/index.js` and SPA paths to `/index.html`).
5. Verify live health & readiness endpoints:
   - `GET /api/health` -> `{ data: { status: "ok", database: "up" } }`
   - `GET /api/ready` -> Inspect capability flags (`payments`, `kycDl`, `email`, `sms`, `storage`, `oauthConfigured: false`).

---

## 7. Operational Backups & Monitoring Notes

- Schedule daily automated `pg_dump` backups or managed provider point-in-time recovery (PITR) on PostgreSQL.
- Back up private S3 KYC objects using bucket versioning + KMS encryption with a lifecycle expiry rule aligned to `DOCUMENT_RETENTION_DAYS`.
- Monitor structured JSON logs emitted by `server/src/utils/logger.js` (`X-Request-Id` header on every `/api/*` response; tokens, passwords, and Aadhaar fields are automatically redacted).

---

## 8. Troubleshooting (Windows Local Development)

1. **`"Route not found"` on `/profile`, Documents, or Account Settings (`localhost:5173` / `5174`)**:
   - Verify no older RYVON copy (`RYVON PROJECT/Ryvon Bike Rental neww`) is bound to port `3000` while you visit this repository's Vite server on `5174`.
   - Start both servers together from this canonical folder via `npm run dev` (`scripts/dev.cjs` automatically finds a free API port if `3000` is occupied and configures Vite's `VITE_PROXY_TARGET` to match), and verify `GET http://localhost:<vite-port>/api/ready` returns `200` with `capabilities`.
2. **`DATABASE_URL` or `Environment variable not found`**:
   - Ensure `server/.env` exists (copied from `server/.env.example`) and `ryvon-local-postgres` / PostgreSQL is running with `btree_gist` enabled.

---

## 9. Backend API Route Inventory (`/api/*`)

| Domain | Method & Path | Auth / Guard | Purpose |
|---|---|---|---|
| **Health** | `GET /api/health` | Public | Liveness & PostgreSQL ping |
| | `GET /api/ready` | Public | Readiness + configured capability flags |
| **Auth & Sessions** | `POST /api/auth/register` | Public + RateLimit | Create `RIDER` user, hash password, start session cookies |
| | `POST /api/auth/login` | Public + RateLimit | Verify password (+ MFA challenge if enabled), set HttpOnly cookies |
| | `POST /api/auth/login/mfa` | Public + RateLimit | Verify 6-digit TOTP against signed challenge token |
| | `GET /api/auth/me` | `requireAuth` | Return current authenticated user + CSRF secret |
| | `POST /api/auth/logout` | `requireAuth` + `requireCsrf` | Revoke current `UserSession` and clear cookies |
| | `POST /api/auth/logout-all` | `requireAuth` + `requireCsrf` | Increment `tokenVersion`, revoke all sessions |
| | `GET /api/auth/sessions` | `requireAuth` | List active non-revoked sessions |
| | `DELETE /api/auth/sessions/:id` | `requireAuth` + `requireCsrf` | Revoke a specific session belonging to caller |
| | `POST /api/auth/verify-email/request` | `requireAuth` + `requireCsrf` | Send email verify token (`503` if email provider unconfigured) |
| | `POST /api/auth/verify-email/confirm` | Public + RateLimit | Consume single-use token and mark `emailVerified` |
| | `POST /api/auth/verify-phone/request` | `requireAuth` + `requireCsrf` | Send phone OTP (`503` if SMS provider unconfigured) |
| | `POST /api/auth/verify-phone/confirm` | `requireAuth` + `requireCsrf` | Verify OTP (max 5 attempts) and mark `phoneVerified` |
| | `POST /api/auth/forgot-password` | Public + RateLimit | Send single-use reset token (`503` if email unconfigured) |
| | `POST /api/auth/reset-password` | Public + RateLimit | Consume reset token, update password, revoke all sessions |
| | `POST /api/auth/change-password` | `requireAuth` + `requireCsrf` | Verify current password, update hash, revoke other sessions |
| | `POST /api/auth/mfa/setup` | `requireAuth` + `requireCsrf` | Generate AES-256-GCM encrypted TOTP secret |
| | `POST /api/auth/mfa/verify` | `requireAuth` + `requireCsrf` | Verify TOTP code and enable MFA |
| | `POST /api/auth/mfa/disable` | `requireAuth` + `requireCsrf` | Disable MFA (blocked for `STAFF`/`ADMIN` when `STAFF_MFA_REQUIRED=true`) |
| | `GET /api/auth/oauth/status` | Public | Explicit disabled OAuth notice |
| | `GET /api/auth/capabilities` | Public | Email/SMS/recovery/OAuth/MFA capability flags |
| **Users / Profile** | `PATCH /api/users/me` | `requireAuth` + `requireCsrf` | Persist whitelisted profile, emergency contact, avatar, and email/SMS notification preferences |
| **Verification & KYC** | `GET /api/verification/me` | `requireAuth` | List caller's verification records, documents & capabilities |
| | `POST /api/verification/submit` | `requireAuth` + `requireCsrf` | Submit DL/Identity/Foreign rules check with explicit consent |
| | `POST /api/verification/documents` | `requireAuth` + `requireCsrf` | Magic-byte check, strip EXIF, store in private vault |
| | `POST /api/verification/documents/:id/access` | `requireAuth` + `requireCsrf` | Audited download/presigned access (owner or `STAFF`/`ADMIN`) |
| | `DELETE /api/verification/documents/:id` | `requireAuth` + `requireCsrf` | Delete stored document and record deletion timestamp/audit |
| | `GET /api/verification/admin/queue` | `requireRole('STAFF','ADMIN')` | List pending/manual-review rider verifications |
| | `PATCH /api/verification/admin/:id/decision` | `requireRole('STAFF','ADMIN')` + `requireCsrf` | Record auditable approval/rejection/resubmission decision |
| **Fleet & Assets** | `GET /api/bikes`, `GET /api/bikes/:id`, `GET /api/bikes/:id/availability` | Public | Catalog models & asset-aware date availability |
| | `GET /api/extras` | Public | Active rental extras |
| | `GET /api/assets` | Public | Physical fleet summary (excludes private VIN/notes) |
| | `POST /api/assets`, `PATCH /api/assets/:id`, `POST /api/assets/:id/maintenance`, `PATCH /api/assets/maintenance/:recordId/clear` | `requireRole('STAFF','ADMIN')` + `requireCsrf` | Manage physical units & rental-blocking maintenance logs |
| **Bookings & Ops** | `GET /api/bookings/terms/current`, `POST /api/bookings/quote` | Public | Active agreement terms & server-computed price preview |
| | `POST /api/bookings`, `GET /api/bookings`, `GET /api/bookings/:id`, `PATCH /api/bookings/:id/cancel` | `requireAuth` (+ `requireCsrf` on write) | Hold physical unit, accept agreement, view/cancel own bookings |
| | `GET /api/ops/bookings`, `POST /api/ops/bookings/:id/action`, `POST /api/ops/bookings/:id/checklists`, `GET /api/ops/audit-logs` | `requireRole('STAFF','ADMIN')` (+ `requireCsrf` on write) | Approve/reject bookings (requires verified DL), handover/return checklists, audit logs |
| **Payments & Support** | `GET /api/payments/config`, `POST /api/payments/orders`, `POST /api/payments/verify` | Public config; Auth+CSRF orders/verify | Payment capability, idempotent order creation, HMAC signature verification |
| | `POST /api/payments/webhook/:provider`, `POST /api/payments/refunds` | Webhook HMAC / `STAFF`/`ADMIN` | Idempotent webhook ingestion & staff-initiated refunds |
| | `POST /api/support/tickets`, `GET /api/support/tickets`, `POST /api/support/tickets/:id/messages`, `PATCH /api/support/tickets/:id/assign` | Guest/Auth create; Auth read/reply; Staff assign | Real database-backed support ticketing & staff inbox |

