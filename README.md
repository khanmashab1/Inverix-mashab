# Veyron Solar Monitor

End-to-end cloud monitoring for an **Inverex Veyron 4kW (24V)** solar inverter. An external scheduler calls the `force-sync` Supabase Edge Function every 5 minutes; scheduled calls read the latest cloud snapshot without waking the inverter, while manual **Sync Now** calls run the same wake handshake as the official i.Solar app. Supabase enforces read-only public access and streams new rows to an installable Realtime PWA dashboard. The Python collector remains as an optional manual backup.

## Architecture

```text
cron-job.org (every 5 min) -> POST /functions/v1/force-sync
  optional manual backup: collector/collect.py -> POST /functions/v1/ingest-telemetry
        |
        v
Tumcapp / i.Solar cloud API
  POST /app/api/mobile/user/login
  POST /app/api/mobile/deviceUser/getMyDevice         (optional discovery)
  POST /app/api/mobile/realData/getRealByDeviceSn     (latest snapshot)
  POST /app/api/mobile/paramSet/getParam              (charger priority PC, cached hourly)
  POST /app/api/mobile/paramSet/setParam              (Sync Now only: FORCE_TRAN "0")
  POST /app/api/mobile/groupUser/synchronization      (Sync Now only: group wake)
  POST /app/api/mobile/workInfo/getOneHourList        (manual backup collector)
        |
        v
Supabase Edge Functions
  force-sync: claim_force_sync RPC -> Tumcapp -> upsert + charger priority cache
  ingest-telemetry: x-api-key = INGEST_API_KEY (manual backup path)
        |
        v
Supabase Postgres
  public.inverter_telemetry (upsert, unique on recorded_at)
  public.charger_priority_state (singleton charger PC cache)
  public.latest_inverter_status (latest row + charging fields + priority + age/status)
  public.force_sync_state + claim_force_sync RPC (global 30 s / 350 per 24 h limit)
  supabase_realtime publication
        |
        v
dashboard/ (static PWA: HTML/CSS/JS + service worker)
  Supabase Realtime INSERT events + 45 s polling fallback
  Sync Now -> POST /functions/v1/force-sync
```

## Project layout

```text
inverter/
├─ .github/workflows/poll-inverter.yml   Manual backup collector workflow
├─ collector/
│  ├─ collect.py                         Tumcapp client, VRT signing, mapping, ingest
│  └─ requirements.txt
├─ dashboard/
│  ├─ index.html
│  ├─ styles.css
│  ├─ config.js                          Supabase URL, publishable key, UI defaults
│  ├─ app.js                             Queries, Realtime, charts, sync, PWA
│  ├─ manifest.webmanifest               Installable PWA metadata
│  ├─ sw.js                              App-shell service worker cache
│  └─ icons/                             Favicon and PWA icons
├─ supabase/
│  ├─ migrations/
│  │  ├─ 20261217164445_create_inverter_telemetry_monitoring.sql
│  │  ├─ 20261218040630_add_force_sync_rate_limit.sql
│  │  └─ 20261218061133_serverless_cron_telemetry_schema.sql
│  └─ functions/
│     ├─ .env                            Local-only Edge secrets for CLI deployment
│     ├─ .env.example
│     ├─ ingest-telemetry/index.ts
│     └─ force-sync/index.ts
├─ vercel.json                           Static build configuration for dashboard/
├─ .env                                  Local collector secrets (untracked)
├─ .env.example
├─ .gitignore
└─ README.md
```

## Current project

- Supabase project: `hassam-pos`
- Project ref: `xrohmfycclswuuqcmeoz`
- Base URL: `https://xrohmfycclswuuqcmeoz.supabase.co`
- Edge Functions:
  - `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry`
  - `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/force-sync`
- Dashboard config: `dashboard/config.js` (uses the publishable key, safe for browser use with RLS).
- The telemetry migrations (`20261217164445`, `20261218040630`, `20261218061133`) and both Edge Functions are applied/deployed on this project. The functions are deployed with JWT verification disabled because they perform their own request validation / rate limiting.
- The Edge Function secret `INGEST_API_KEY` is configured; live ingest, duplicate handling, and unauthorized-key rejection were verified end to end.
- `force-sync` is deployed with the global 30-second / 350-per-24-hour limiter and the Tumcapp secrets are configured. Live scheduled polling (`wait_for_fresh` false or omitted) and the manual Sync Now wake handshake (`wait_for_fresh: true`) were verified end to end.
- The dashboard is an installable PWA with dark, indigo, emerald, and light themes, a combined four-series chart, live KPI cards, alerts/settings dialogs, and a global sync cooldown.
- Vercel serves the static `dashboard/` output from `dist/`; no build step is required.
- The scheduled GitHub Actions trigger has been removed; polling is driven by an external 5-minute schedule (see **External scheduler (cron-job.org)**).

## Data mapping

| Database column | Tumcapp field / source | Notes |
| --- | --- | --- |
| `recorded_at` | `currentTime` | Timestamps without an offset are treated as PKT (`+05:00`) |
| `device_sn` | `deviceSn` or configured `DEVICE_SN` | Defaults to `96322406103660` when omitted |
| `pv_w` | `pvInputPower1` | W |
| `pv_v` | `pvInputVoltage1` | V |
| `pv_today_kwh` | Not in Tumcapp `getOneHourList` | Nullable; left `null` by `force-sync`, dashboard integrates PV power over the day when absent |
| `grid_w` | `gridPowerInputActiveTotal` | W |
| `grid_v` | `gridVoltageR` | V |
| `grid_hz` | `gridFrequency` | Hz |
| `load_w` | `acOutputActivePowerTotal` | W |
| `load_ratio_pct` | `acOutputLoadTotal` | % |
| `battery_soc` | `batteryCapacity` | % |
| `battery_v` | `batteryVoltage` | V |
| `battery_a` | `chargingCurrent - dischargingCurrent` | Positive = charging |
| `charging_current` | `chargingCurrent` | A, clamped to `>= 0`; nullable for rows written by the collector |
| `battery_charging_power` | `batteryChargingPower` | W, clamped to `>= 0`; nullable for rows written by the collector |
| `battery_temp` | Not in Tumcapp `getOneHourList` | Nullable; left `null` |
| `inverter_temp` | `innerTemperature` | Nullable |
| `work_mode` | `workMode` | Stored as returned by the cloud; `F` is fault mode |
| `source` | Fixed function value | `tumcapp_cloud` by default |
| `created_at` | Database default | `now()` |

The collector selects the snapshot with the newest valid `currentTime` from `getOneHourList` (36 snapshots were returned in the live validation). `ingest-telemetry` accepts both the new column names and the collector's legacy names (`pv_power_w`, `inverter_mode`, etc.), so the unchanged collector remains a working manual backup. Legacy `fault_code` and `raw_payload` inputs are ignored.

`public.charger_priority_state` is a single-row cache (`id = 1`) containing `charger_priority_code`, `fetched_at`, `last_attempt_at`, and `updated_at`. The active code is parsed from the first token of Tumcapp `getParam` `data.PC` (for example `"3 1,2,3"` stores `"3"`). `force-sync` refreshes the cache hourly, on manual `wait_for_fresh` calls, and when no cache row exists; a failed fetch updates only `last_attempt_at` and keeps the previous code. `latest_inverter_status` left-joins this singleton and exposes `charger_priority_code` and `charger_priority_fetched_at`.

## Prerequisites

- Windows PowerShell (commands below), or adapt the shell commands on macOS/Linux.
- Python 3.12+ (tested with 3.13).
- Supabase CLI for deploying migrations, Edge Functions, and secrets. Docker is not required for hosted deployment.
- A GitHub repository for the optional manual backup workflow.
- Supabase Edge Function secrets for `force-sync` and an external cron-job.org account (free tier) for the 5-minute schedule.
- Node.js only for optional syntax checks on dashboard JavaScript.

### Install Supabase CLI on Windows

```powershell
scoop bucket add supabase https://github.com/supabase/scoop-bucket.git
scoop install supabase
supabase --version
```

Official CLI guide: <https://supabase.com/docs/guides/local-development/cli/getting-started>

## One-time Supabase setup

The one-time Supabase setup is complete for this project (`hassam-pos`): all deployment migrations are applied, both functions are deployed, and `INGEST_API_KEY` is set. Use the commands below for a fresh project or when rotating keys or updating functions.

```powershell
supabase login
supabase link --project-ref xrohmfycclswuuqcmeoz

# Fresh environment only: apply the migration
supabase db push

# Push Edge Function secrets from the local env file
supabase secrets set --env-file supabase/functions/.env --project-ref xrohmfycclswuuqcmeoz

# Deploy / update both functions after editing source
supabase functions deploy ingest-telemetry --no-verify-jwt --project-ref xrohmfycclswuuqcmeoz
supabase functions deploy force-sync --no-verify-jwt --project-ref xrohmfycclswuuqcmeoz

supabase secrets list --project-ref xrohmfycclswuuqcmeoz
```

Notes:

- `supabase/functions/.env` is gitignored and contains the project-wide Edge secrets: `INGEST_API_KEY` plus the Tumcapp credentials used by `force-sync`.
- `force-sync` secrets: `TUMCAPP_USERNAME`, `TUMCAPP_PASSWORD_MD5` (32-character lowercase MD5 hex), `TUMCAPP_LOGIN_VRT`, and optionally `DEVICE_SN` and `TUMCAPP_GROUP_ID` (defaults to `15997`). If `DEVICE_SN` is blank, the function discovers the first device returned by `getMyDevice`. Both functions can read project-wide secrets, so keep the file private.
- If `supabase link` or `db push` asks for a database password, get it from **Supabase Dashboard → Project Settings → Database**.
- Do not run `supabase db push` unless the local migration history matches the remote project; the local deployment migrations (`20261217164445`, `20261218040630`, `20261218061133`, `20261219111847`) match their versions in the applied history on `hassam-pos`. For a fresh project, copy `.env.example` to `.env`, copy `supabase/functions/.env.example` to `supabase/functions/.env`, and replace all placeholders first.
- Setting or changing a function secret takes effect immediately; no redeploy is required.
- `--no-verify-jwt` is required for `ingest-telemetry` because the collector authenticates with `x-api-key`, not a Supabase user JWT. `force-sync` is called from the browser with the publishable `apikey` header and protects itself with the database rate limiter, not user auth.

### Dashboard-only secret setup (no CLI)

1. Open **Supabase Dashboard → project `hassam-pos` → Edge Functions → Secrets**:
   <https://supabase.com/dashboard/project/xrohmfycclswuuqcmeoz/functions/secrets>
2. Add `INGEST_API_KEY` with the exact 64-character value stored in the root `.env` file.
3. Add `TUMCAPP_USERNAME`, `TUMCAPP_PASSWORD_MD5`, `TUMCAPP_LOGIN_VRT`, and optionally `DEVICE_SN` and `TUMCAPP_GROUP_ID` (default `15997`) for `force-sync`.
4. Save. No redeploy is needed.

The migrations can also be pasted into the Supabase SQL Editor on a fresh project:
`supabase/migrations/20261217164445_create_inverter_telemetry_monitoring.sql`,
`supabase/migrations/20261218040630_add_force_sync_rate_limit.sql`, and
`supabase/migrations/20261218061133_serverless_cron_telemetry_schema.sql`.

### Generate a new ingest key (optional)

```powershell
python -c "import secrets; print(secrets.token_hex(32))"
```

Use the same value in:

- Root `.env`: `INGEST_API_KEY=...`
- Supabase Edge Function secret: `INGEST_API_KEY`
- `supabase/functions/.env`: `INGEST_API_KEY=...` (for CLI deployment)
- GitHub Actions secret: `INGEST_API_KEY` (only if using the manual backup workflow)

If you rotate the key, update the Edge Function secret and the collector/manual-workflow secret together. An old key immediately returns HTTP 401.

## Local collector setup

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r collector\requirements.txt
Copy-Item .env.example .env
notepad .env
```

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `COLLECTOR_MODE` | No | `live_tumcapp` (default) or `demo` |
| `SUPABASE_INGEST_URL` | Yes | Full Edge Function URL, for example `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry` |
| `INGEST_API_KEY` | Yes | Shared secret sent as `x-api-key`; must match the Supabase function secret |
| `TUMCAPP_USERNAME` | Live only | Tumcapp / i.Solar account username |
| `TUMCAPP_PASSWORD_MD5` | Live only | Lowercase MD5 hex of the Tumcapp password (preferred) |
| `TUMCAPP_PASSWORD` | Live only | Plain password fallback; collector hashes it with MD5. Do not use in GitHub Actions |
| `DEVICE_SN` | No | Inverter serial. If omitted or blank, the collector takes the first device from `getMyDevice` |
| `TUMCAPP_LOGIN_VRT` | Live only | Static `vrt` header used only for the login request |
| `LOG_LEVEL` | No | Python log level; default `INFO` |

Generate the password MD5 without writing the plaintext to a file:

```powershell
python -c "import hashlib, getpass; print(hashlib.md5(getpass.getpass().encode()).hexdigest())"
```

The collector loads `.env` from the repository root first, then `collector/.env`, without overriding variables already set in the process environment.

### Run a live collection

```powershell
.\.venv\Scripts\Activate.ps1
python collector\collect.py
```

Expected logs end with `Telemetry ingested: id=... recorded_at=... source=tumcapp_cloud duplicate=False` and `Collector run completed successfully`. Exit code is `0` on success and `1` on failure. Log timestamps are UTC.

### Run demo mode

```powershell
$env:COLLECTOR_MODE = "demo"
python collector\collect.py
Remove-Item Env:COLLECTOR_MODE
```

Demo mode generates synthetic telemetry with `source="demo"` and does not contact Tumcapp. It still posts to `SUPABASE_INGEST_URL`; use a test project if you do not want synthetic rows in production.

### Collector behavior

1. Logs in to Tumcapp and stores the session `token` plus the per-session `vrtKey` returned by login.
2. Absorbs refreshed `token` values from response headers on every request.
3. Uses `DEVICE_SN` if set; otherwise calls `getMyDevice` and selects the first device with a `deviceSn`.
4. Calls `setParam` with `commands={"FORCE_TRAN":""}` to trigger a fresh inverter upload through the FC41D dongle, then waits 5 seconds for Tumcapp to publish it.
5. Calls `getOneHourList` for that device and selects the snapshot with the latest valid `currentTime`.
6. Maps the snapshot to the database row and posts it to the Edge Function with `x-api-key`.
7. Retries ingest up to 2 times (3 attempts total) on network errors, timeouts, HTTP 408/425/429/5xx, or unexpected 2xx responses. HTTP 401/403 from ingest fails immediately to avoid masking a key mismatch.
8. If a Tumcapp request returns HTTP 401/403 or a non-zero error body (including code `45099`), the collector logs in again once and retries the request. A second failure ends the run with an error.

## Tumcapp protocol and VRT signing

This protocol was verified against the i.Solar Android app (`uni.UNI199C480`, version 2.50 / versionCode 250) and the live service.

### Endpoints

| Purpose | Method and path | Form fields |
| --- | --- | --- |
| Login | `POST /app/api/mobile/user/login` | `username`, `password` (MD5 hex) |
| Device discovery | `POST /app/api/mobile/deviceUser/getMyDevice` | `openPage=1`, `pageNum=1`, `pageSize=20`, `groupId=0` |
| Force fresh upload | `POST /app/api/mobile/paramSet/setParam` | `deviceSn=<serial>`, `commands={"FORCE_TRAN":"0"}` (Sync Now) or `{"FORCE_TRAN": ""}` (collector) |
| Charger priority | `POST /app/api/mobile/paramSet/getParam` | `deviceSn=<serial>`; reads `data.PC` (first token is the active source-priority code) |
| Group wake | `POST /app/api/mobile/groupUser/synchronization` | `id=<group id>` (default `15997`, Sync Now only) |
| Latest snapshot | `POST /app/api/mobile/realData/getRealByDeviceSn` | `deviceSn=<serial>` |
| Hourly telemetry | `POST /app/api/mobile/workInfo/getOneHourList` | `deviceSn=<serial>` (collector) |

All requests use `Content-Type: application/x-www-form-urlencoded` and the mobile user agent defined in `collector/collect.py`.

### Login VRT vs request VRT

- **Login** uses the static `TUMCAPP_LOGIN_VRT` value in the `vrt` header. A static value was observed working for login only.
- **Authenticated requests** (including `setParam` `FORCE_TRAN`, `getParam`, `groupUser/synchronization`, `getRealByDeviceSn`, and `getOneHourList`) do not use a static VRT. Each request needs a VRT computed from the exact form fields sent and the `vrtKey` returned by login. Sign the JSON string value of `commands` exactly as sent: `force-sync` manual wakes send `{"FORCE_TRAN":"0"}`, while the collector sends `{"FORCE_TRAN": ""}`.
- `TUMCAPP_DEVICE_VRT` and `TUMCAPP_DATA_VRT` are obsolete. Do not add them to `.env` or GitHub Actions.

Algorithm implemented by `compute_vrt(vrt_key, form)` in `collector/collect.py`:

```python
canonical = "&".join(
    f"{key}={normalize_vrt_form_value(value)}" for key, value in form.items()
)
checksum = sum(ord(char) for char in canonical)
digest = sha256_hex(str(checksum))
vrt = sha256_hex(f"{vrt_key}{digest[-8:]}{digest[:8]}")
```

- Preserve the form dictionary order shown above; the canonical string follows insertion order.
- Lists/tuples are joined with commas; booleans become lowercase `true`/`false`.
- `sha256_hex` returns lowercase hexadecimal.
- Send `token` in the `token` header and the computed value in the `vrt` header.

### Tumcapp error handling

- HTTP 401/403 or body code `45099` with message `非法请求` indicates a rejected VRT/token request. Check credentials, `TUMCAPP_LOGIN_VRT`, and form contents. The collector recomputes the VRT automatically after logging in again.
- `getOneHourList` returning `data: []` means the cloud has no telemetry in the current window (often inverter/cloud offline); the collector fails the run and the next run retries.
- Occasional cloud read timeouts are possible; the next run normally succeeds.

## Edge Function contract

Endpoint: `POST https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry`

Headers:

- `Content-Type: application/json`
- `x-api-key: <INGEST_API_KEY>`

Request body:

```json
{
  "recorded_at": "2026-12-17T22:17:52+05:00",
  "device_sn": "96322406103660",
  "source": "tumcapp_cloud",
  "pv_w": 0,
  "pv_v": 0,
  "pv_today_kwh": null,
  "grid_w": 0,
  "grid_v": 0,
  "grid_hz": 0,
  "load_w": 0,
  "load_ratio_pct": 0,
  "battery_soc": 0,
  "battery_v": 0,
  "battery_a": 0,
  "battery_temp": null,
  "inverter_temp": 25.0,
  "work_mode": "S"
}
```

Validation and responses:

- `OPTIONS` → `204` with CORS headers (`Access-Control-Allow-Origin: *`, allowed headers `content-type, x-api-key`).
- Wrong method → `405 method_not_allowed`.
- Missing server secret or Supabase credentials → `500 server_not_configured`.
- Missing or incorrect `x-api-key` → `401 unauthorized`.
- Invalid JSON → `400 invalid_json`; non-object body → `400 invalid_body`.
- Missing `recorded_at` or a timestamp without timezone → `400 validation_error` with `details`.
- New column names are preferred; legacy aliases (`pv_power_w`, `pv_voltage_v`, `grid_power_w`, `grid_voltage_v`, `grid_frequency_hz`, `load_power_w`, `load_percent`, `battery_voltage_v`, `battery_soc_pct`, `battery_current_a`, `inverter_temp_c`, `inverter_mode`) are accepted for collector compatibility.
- Numeric fields are range-checked and rounded; omitted regular numeric fields default to `0`; omitted `pv_today_kwh`, `battery_temp`, and `inverter_temp` default to `null`. Omitted `device_sn` defaults to `96322406103660`; omitted `source` defaults to `tumcapp_cloud`.
- New row → `201` with `ok: true` and row metadata.
- Existing `recorded_at` → `200` with `ok: true, duplicate: true` and the existing row metadata (idempotent upsert using `onConflict: "recorded_at", ignoreDuplicates: true`).
- `recorded_at` must be ISO 8601 with an explicit offset or `Z`; it is normalized to UTC by the function.

## Force-sync Edge Function contract

Endpoint: `POST https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/force-sync`

Request:

- Headers: `Content-Type: application/json`, `apikey: <publishable key>` (the dashboard sends this from `config.js`; no user JWT is required because JWT verification is disabled).
- Body for scheduled read-only calls: `{}` (or no body). Body for manual **Sync Now**: `{"wait_for_fresh": true}`.
- `OPTIONS` returns `204` with CORS headers; other methods return `405 method_not_allowed`.

Behavior:

1. Claims a global slot through the `claim_force_sync(p_cooldown_seconds := 30, p_window_limit := 350)` RPC. The slot is consumed before contacting Tumcapp.
2. Signs in to Tumcapp and resolves the device serial from `DEVICE_SN` or `getMyDevice`.
3. If and only if `wait_for_fresh === true`, runs the manual wake handshake best-effort:
   - `POST /app/api/mobile/paramSet/setParam` with `deviceSn=<serial>` and `commands={"FORCE_TRAN":"0"}`.
   - `POST /app/api/mobile/groupUser/synchronization` with `id=<TUMCAPP_GROUP_ID or 15997>`.
   - Each wake call reuses the session token, mobile `User-Agent`, and per-request VRT signing. HTTP status and `code` / `message` are logged for both accepted and rejected responses. A failed, timed-out, or non-zero-code wake call logs a warning and never aborts the sync.
   - Waits 2.5 seconds before reading telemetry.
4. Fetches `getRealByDeviceSn`, selects the newest valid `createTime` (PKT when no offset is present), maps the snapshot to the telemetry columns (`pv_today_kwh` and `battery_temp` stay `null`, while `charging_current` and `battery_charging_power` come from `chargingCurrent` and `batteryChargingPower`), and upserts it into `inverter_telemetry`. For manual `wait_for_fresh` calls, if `createTime` is not newer than the previous `recorded_at` in the database, it retries `getRealByDeviceSn` up to 2 more times, 3.5 seconds apart.
5. Best-effort refresh of the `charger_priority_state` cache after the telemetry write: calls `getParam` with `deviceSn=<serial>` when `wait_for_fresh === true`, no cache row exists, or the last attempt is at least 60 minutes old. A successful read parses the first token of `data.PC` and upserts the row; a failed read records `last_attempt_at` without clearing the cached code or failing the sync. Duplicate telemetry writes still refresh the cache.
6. Scheduled calls (`wait_for_fresh` false or omitted) never send `FORCE_TRAN` or `synchronization`; the 5-minute cron-job.org poll stays read-only apart from the hourly charger-priority read.
7. Non-duplicate rows run Resend alert evaluation. A non-zero `fault1` sends a red critical fault email (`CRITICAL: Inverex Veyron Fault F<code>`) on the 45-minute cooldown; a non-empty `warning` array with `fault1=0` sends an amber warning email (`WARNING: Inverex Veyron Warning <code>`) on a per-code cooldown configured by `ALERT_COOLDOWN_WARN_HOURS` (default 4 hours) and is never labeled as an active fault. Optional `IGNORE_WARNING_CODES` suppresses listed warning codes (for example `5` or `5,7`). Per-alert cooldown state is stored in `public.alert_state`; other alerts retain the 45-minute cooldown. Fault/warning notices, threshold alerts, test alerts, and the 9:00 PM PKT daily summary share one dark-slate card layout (2-column metrics, raw code tag where applicable, recommended check, and Open Dashboard button), with the code lookup and severity rules defined in `supabase/functions/_shared/alertCodes.ts` for Edge Functions and mirrored in `dashboard/app.js`.
   - Alert code meanings: `01` fan locked / fan fault; `02` over-temperature or NTC sensor issue; `03` battery voltage too high; `04` battery voltage too low; `05` output short-circuit / internal converter over-temp warning (with `Load = 0 W` and `Temp < 60 °C`, likely a transient/cloud flag — verify LCD / i.Solar Log); `06` output voltage too high; `07` overload time out. Unknown codes are described as `Unknown code <code> — check i.Solar Log / LCD.`
8. Returns:

```json
{
  "ok": true,
  "snapshot": {
    "id": 123,
    "recorded_at": "2026-12-18T05:42:50.000Z",
    "source": "tumcapp_cloud",
    "duplicate": false
  },
  "retry_after_seconds": 30
}
```

Responses and errors:

- Missing secrets or Supabase server credentials → `503 server_not_configured`, logged server-side without exposing secret names to the browser.
- Cooldown active (30 seconds between allowed requests) → `429 rate_limited` with `Retry-After` and `retry_after_seconds`.
- More than 350 allowed requests in a rolling 24-hour window → `429 daily_limit` with `Retry-After`; the window is global to the project and stored in `public.force_sync_state`. The 5-minute cron job uses 288 calls/day, leaving room for about 62 manual **Sync Now** requests before the limit.
- Tumcapp login/auth/device/telemetry/signing failures, timeouts, non-JSON responses, or telemetry constraint failures → `502`/`504` with an error code such as `tumcapp_login_failed`, `tumcapp_request_failed`, `tumcapp_unreachable`, or `tumcapp_no_telemetry`; database failures → `500 database_error`. Manual wake-call failures are logged as warnings and do not fail the request; `getRealByDeviceSn` errors still do. Charger-priority fetch/parse (`tumcapp_bad_param_response`) and cache-write failures are warning-only and never fail the sync.
- The endpoint is intentionally public and unauthenticated at the user level, like the dashboard. Its protections are the secrets requirement, the global rate limiter, CORS headers, and the publishable key configuration; do not remove the rate-limit RPC call. `public.force_sync_state` and `public.claim_force_sync` are revoked from `anon` and `authenticated`.

Required Supabase secrets (project-wide, shared with all functions):

| Secret | Required | Description |
| --- | --- | --- |
| `TUMCAPP_USERNAME` | Yes | Tumcapp / i.Solar account username |
| `TUMCAPP_PASSWORD_MD5` | Yes | Lowercase 32-character MD5 hex of the Tumcapp password |
| `TUMCAPP_LOGIN_VRT` | Yes | Static `vrt` header used for login |
| `DEVICE_SN` | No | Inverter serial; when omitted the first device from `getMyDevice` is used |
| `TUMCAPP_GROUP_ID` | No | Group id for the manual `groupUser/synchronization` wake call; defaults to `15997` |
| `IGNORE_WARNING_CODES` | No | Comma-separated inverter warning codes (for example `5` or `5,7`) suppressed from warning emails; critical faults are still sent |
| `ALERT_COOLDOWN_WARN_HOURS` | No | Per-code warning email cooldown in hours; defaults to `4` when omitted or invalid |

The function uses `SUPABASE_SECRET_KEYS` (default key) or falls back to `SUPABASE_SERVICE_ROLE_KEY` for the server-side upsert and RPC call. Never expose either key in `dashboard/`.

## Verify end to end

After `INGEST_API_KEY` is set in Supabase, load it into the shell from `.env`:

```powershell
$fn = "https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry"
$key = ((Get-Content .env | Where-Object { $_ -like "INGEST_API_KEY=*" }) -split "=", 2)[1].Trim()
```

`curl.exe` ships with Windows 10/11 and is used below to avoid PowerShell JSON quoting issues.

1. **Missing key → 401**

```powershell
curl.exe -s -w "`nHTTP %{http_code}`n" -X POST $fn -H "Content-Type: application/json" -d "{}"
```

2. **Wrong key → 401**

```powershell
curl.exe -s -w "`nHTTP %{http_code}`n" -X POST $fn -H "Content-Type: application/json" -H "x-api-key: wrong-key" -d "{}"
```

3. **Valid key, invalid payload → 400**

```powershell
curl.exe -s -w "`nHTTP %{http_code}`n" -X POST $fn -H "Content-Type: application/json" -H "x-api-key: $key" -d "{}"
```

4. **Valid live snapshot → 201 or 200 duplicate**

```powershell
.\.venv\Scripts\Activate.ps1
python collector\collect.py
```

Run it again immediately; if the cloud returns the same `currentTime`, the function responds with `duplicate: true` and HTTP 200.

5. **Force sync endpoint**

```powershell
$force = "https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/force-sync"
$publishable = ((Get-Content dashboard\config.js | Where-Object { $_ -like "*supabaseKey:*" }) -split '"')[1]
# With no Tumcapp secrets configured, expect HTTP 503 server_not_configured (or 429 if another call just consumed the slot)
curl.exe -s -w "`nHTTP %{http_code}`n" -X POST $force -H "Content-Type: application/json" -H "apikey: $publishable" -d "{}"
```

After setting the secrets, the same request should return `200` with `ok: true` (or `429 rate_limited` if called again within 30 seconds). Successful calls refresh `recorded_at` in `inverter_telemetry`; the browser's **Sync Now** button performs the same request, shows a result toast, and refreshes the dashboard.

6. **Check the database and dashboard**

Run these in the Supabase SQL Editor:

```sql
select count(*) as rows,
       max(recorded_at) as latest_recorded_at,
       now() - max(recorded_at) as age
from public.inverter_telemetry;

select id, recorded_at, device_sn, source, work_mode,
       pv_w, pv_v, pv_today_kwh, grid_w, grid_v, grid_hz,
       load_w, load_ratio_pct, battery_soc, battery_v, battery_a,
       charging_current, battery_charging_power,
       charger_priority_code, charger_priority_fetched_at,
       battery_temp, inverter_temp, created_at,
       age_minutes, connection_status, is_active
from public.latest_inverter_status;
```

The view computes `connection_status` from the snapshot age at query time: `active` at `<= 12` minutes, `stale` at `> 12` and `<= 30` minutes, and `offline` at `> 30` minutes; `is_active` is `age_minutes <= 12`.

To verify RLS, the publishable key can read the table/view but cannot insert:

```powershell
$base = "https://xrohmfycclswuuqcmeoz.supabase.co"
$publishable = ((Get-Content dashboard\config.js | Where-Object { $_ -like "*supabaseKey:*" }) -split '"')[1]

curl.exe -s -w "`nHTTP %{http_code}`n" "$base/rest/v1/latest_inverter_status?select=id,recorded_at,age_minutes,connection_status,is_active&limit=1" -H "apikey: $publishable"
```

An anonymous `POST` to `/rest/v1/inverter_telemetry` with the publishable key is expected to fail with HTTP 401 and code `42501` (`permission denied`), because only `service_role` has INSERT/UPDATE/DELETE privileges.

## Dashboard

`dashboard/` is a self-contained static site. It loads Supabase JS and Chart.js from public CDNs, reads `window.INVERTER_DASHBOARD_CONFIG` from `dashboard/config.js`, and performs all queries in the browser using the publishable key.

Serve it locally:

```powershell
python -m http.server 8080 --directory dashboard
```

Then open <http://localhost:8080>. A local HTTP server is recommended instead of opening `index.html` directly through `file://`.

Configuration in `dashboard/config.js`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `liveMaxAgeMinutes` | `12` | Latest snapshot up to 12 minutes old is `LIVE · Active` (emerald, pulsing); future-dated snapshots beyond 2 minutes trigger a clock warning |
| `staleMaxAgeMinutes` | `30` | Latest snapshot more than 12 and up to 30 minutes old is `DELAYED · Xm ago` (amber); older is `OFFLINE · Xm ago` (red) |
| `recentRows` | `10` | Rows shown in the recent readings table |
| `maxHistoryRows` | `6000` | Cap on rows loaded for the 24-hour/7-day/30-day history and summary |
| `refreshIntervalMs` | `45000` | Polling fallback interval; Realtime inserts are merged immediately |
| `syncCooldownSeconds` | `30` | Client-side cooldown for **Sync Now** (the server also enforces a global 30-second / 350-per-24-hour limit) |
| `batteryCapacityAh` | `100` | Used to estimate remaining battery runtime at the configured 24 V nominal bank |
| `timeZone` | `Asia/Karachi` | Display timezone for snapshot labels and chart axes (PKT) |
| `defaultTimeframe` | `24h` | Initial chart timeframe: `live`, `24h`, `7d`, or `30d` |
| `syncUrl` | (derived) | Optional override for the `force-sync` URL; by default `${supabaseUrl}/functions/v1/force-sync` |

Dashboard behavior:

- Header badge queries `latest_inverter_status` on load and recalculates the age and status every 15 seconds without fetching new rows: `LIVE · Active` (emerald pulsing, `<= 12m`), `DELAYED · Xm ago` (amber, `> 12m` and `<= 30m`), or `OFFLINE · Xm ago` (red, `> 30m`). Its tooltip shows the exact snapshot timestamp in `Asia/Karachi` with seconds and `PKT`.
- Header pills also show the Supabase Realtime status, snapshot age (`Sync: … ago`), and a human-readable work mode such as `Work Mode: Grid Mode (Line)`.
- Active fault banner when `work_mode` is `F`, plus a connection-error banner with retry when Supabase queries fail; also an alerts popover, theme picker, and settings dialog (theme, battery capacity, notification preference, reduced motion, sync endpoint/status, reset preferences).
- Work-mode interpretation for `L` (Grid Mode, Line), `B` (Battery Mode, Supplying Load), `S` (Standby Mode), `F` (Fault Mode), and `C` (Charge Mode, Charging Battery); unknown modes are displayed as raw values with a fallback label.
- A glowing circular energy-flow diagram links PV, grid, battery (with SOC ring), inverter, and home load; active flows display animated particles while idle flows are dimmed. Each node is keyboard-focusable and jumps to its KPI card.
- Five KPI cards: PV Solar (power, yield, array voltage, sparkline), Battery (SOC ring, voltage/current, charging state, estimated remaining, and a charging-source badge while charging), Home Load (power, ratio, today's energy, peak, mini-bars), Grid Input (power, supply voltage, frequency, PV share, sparkline), and Inverter (temperature, efficiency, fan, thermal state). Units adapt in the UI.
- The battery charging-source badge shows only while charging (`batteryChargingPower > 0` or `chargingCurrent > 0`; falls back to `battery_a > 0.05` for rows with null raw fields). It reads `Source: Solar Only` when the active `charger_priority_code` is `3` (Only Solar) or when `pv_w > 0` and `grid_w <= load_w + 50`; otherwise `Source: Grid Only` when `pv_w <= 10` and `grid_w > 0`; otherwise `Source: Solar + Grid`. The tooltip includes the cached charger-priority code when available.
- One combined **Power Flow & Battery Trends** chart with PV, Load, Grid (W, left axis), and Battery SOC (%, right axis) datasets, gradient fills, smooth lines, and responsive tick density. Timeframe buttons `Live`, `24h`, `7d`, and `30d` update the heading, range, points, and table window timezone-aware.
- Realtime subscription on `public.inverter_telemetry` `INSERT` events, plus the 45-second polling fallback, refresh on tab focus/network reconnect, and Realtime/polling status handling. Without a running `force-sync` schedule or manual collection, data ages from `LIVE · Active` to `DELAYED` to `OFFLINE`.
- **Sync Now** calls `force-sync` with `{"wait_for_fresh": true}`: while in flight it shows `Syncing…`, then shows a result toast (`new snapshot`, `duplicate`, cooldown, missing secrets, or network error) and refreshes live data. The server claims a slot, runs the best-effort `FORCE_TRAN` + group synchronization wake handshake, waits 2.5 seconds, and retries `getRealByDeviceSn` when no newer snapshot arrived; scheduled 5-minute calls stay read-only.
- **Telemetry History** paginates 20 rows at a time, resets to page 1 on every filter change or **View All History**, clamps out-of-range pages and falls back to page 1 on PostgREST `416`/`PGRST103`, and updates Previous/Next states. **Export CSV** fetches all matching rows for the active filters in 1,000-row batches (not just the visible page), escapes CSV fields, and names the file with the active range and PKT date (for example `inverex-telemetry-24h-2026-12-18.csv`).
- Mobile/tablet/desktop responsive layout with a dedicated compact mobile flow diagram (`<= 1024px`), stacked KPI cards, scrollable readings table, and accessible labels/roles. Theme preference is stored in `localStorage["inverter.theme"]`.

### PWA and offline behavior

- `dashboard/manifest.webmanifest` defines the installable app (standalone display, `Veyron Solar Monitor`, icons in `dashboard/icons/`); `index.html` links it and sets the theme color.
- `dashboard/sw.js` registers on load and uses a network-first strategy for same-origin GET requests, caching the app shell in `veyron-monitor-v9`. Navigations fall back to the cached `index.html` when offline, and older caches are deleted on activation.
- The service worker caches the shell only, not Supabase data; live readings, Realtime, and **Sync Now** still require network connectivity. Increment `CACHE_NAME` when shipping shell changes so installed clients refresh.
- Service workers require HTTPS (or localhost for testing). Relative `./` URLs keep the PWA working under a subpath; after deployment, hard-reload or clear site data if an older worker remains active.

The page has no build step. Deploy the `dashboard/` directory to any static host (GitHub Pages, Cloudflare Pages, Netlify, Vercel) and keep `dashboard/config.js` pointing at the Supabase project. The root `vercel.json` sets `framework: null`, copies `dashboard/` into `dist/` during the build (`mkdir -p dist && cp -r dashboard/. dist/`), and serves `dist/`, so Vercel does not try to build the Python collector (leave Vercel's Root Directory at the repository root). On Vercel, `dashboard/config.js` is delivered to every browser: it must contain only the publishable key, which RLS limits to SELECT on telemetry. Never place `INGEST_API_KEY`, Tumcapp credentials, or a service-role/secret key anywhere in `dashboard/`. Telemetry data is publicly readable by anyone with the dashboard URL and publishable key. If readings must be private, add Supabase Auth and restrict the SELECT policy to authenticated users. The `force-sync` endpoint is also publicly callable but requires server-side secrets and is protected by the global rate limiter.

## External scheduler (cron-job.org)

Create a free job at <https://cron-job.org>:

1. URL: `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/force-sync`
2. Schedule: every 5 minutes (`*/5 * * * *`).
3. Request method: `POST`.
4. Headers: `Content-Type: application/json` and `apikey: <publishable key from dashboard/config.js>`.
5. Request body: `{}` (read-only; no wake calls are sent). Manual **Sync Now** requests from the dashboard send `{"wait_for_fresh": true}` instead.
6. Save the job and run **Test run**. Before the Tumcapp secrets are configured, `503 server_not_configured` is expected; after they are set, expect `200` with `ok: true` or `duplicate: true`, or `429 rate_limited` when called within 30 seconds of another call.

The 5-minute schedule consumes 288 of the 350 allowed `force-sync` requests per 24-hour window, leaving about 62 manual **Sync Now** calls. The scheduler's requests and the dashboard share the same global limiter.

## Manual backup collector workflow

Workflow: `.github/workflows/poll-inverter.yml`

- The scheduled `cron` trigger has been removed. The workflow now runs only on manual `workflow_dispatch`, preserving `collector/collect.py` as an on-demand backup.
- Uses concurrency group `poll-inverter` with `cancel-in-progress: false` so manual runs do not overlap.
- Python 3.12 runner, installs `collector/requirements.txt`, then runs `python collector/collect.py` against `ingest-telemetry`.

If using the manual backup workflow, configure these repository secrets in **GitHub → Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `COLLECTOR_MODE` | `live_tumcapp` |
| `SUPABASE_INGEST_URL` | `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry` |
| `INGEST_API_KEY` | Same value as the Supabase function secret |
| `TUMCAPP_USERNAME` | Tumcapp username |
| `TUMCAPP_PASSWORD_MD5` | Lowercase MD5 password hash |
| `DEVICE_SN` | Inverter serial (optional; leave empty/omit to use discovery) |
| `TUMCAPP_LOGIN_VRT` | Static login VRT value |

Do not add `TUMCAPP_DEVICE_VRT` or `TUMCAPP_DATA_VRT`; delete them if they already exist. After pushing the repository, open **Actions → Poll inverter telemetry → Run workflow**, then confirm the run log ends with `Collector run completed successfully` and a row appears in the database/dashboard. The collector's legacy column names are still accepted by `ingest-telemetry`.

## Development checks

Run these after modifying the collector or dashboard (the repository currently has no automated test suite):

```powershell
.\.venv\Scripts\Activate.ps1
python -m py_compile collector\collect.py
node --check dashboard\config.js
node --check dashboard\app.js
node --check dashboard\sw.js
Get-Content dashboard\manifest.webmanifest -Raw | ConvertFrom-Json | Out-Null
```

Also run a quick manual check at desktop (~1440px), tablet (~768px), and mobile (~390px) widths: confirm no horizontal overflow, the flow switches to the mobile SVG at `<= 1024px`, KPI values update from live data, both theme palettes render, all timeframe buttons update the combined chart, **Sync Now** shows the configured-secret error or a sync result, and the service worker cache name was incremented if shell files changed.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| Edge returns `500 server_not_configured` mentioning `INGEST_API_KEY` | Set the `INGEST_API_KEY` secret on the Supabase project (CLI or Dashboard). No redeploy needed. |
| Edge returns `401 unauthorized` | Collector `.env`/GitHub secret `INGEST_API_KEY` does not match the Supabase Edge Function secret. Set both to the same value. |
| Collector reports `Telemetry ingest rejected with HTTP 401` | Same key mismatch as above. |
| Edge returns `400 validation_error` | Timestamp lacks timezone or a metric is out of range/non-numeric. Check `details` in the response. |
| `Tumcapp login failed (code=...)` | Check `TUMCAPP_USERNAME`, `TUMCAPP_PASSWORD_MD5` (must be lowercase MD5 hex, not plaintext), and `TUMCAPP_LOGIN_VRT`. |
| Tumcapp `getOneHourList error (code=45099)` / `非法请求` | Dynamic VRT mismatch. Ensure the exact form fields are signed in insertion order with the login `vrtKey`; do not substitute static VRT values. The collector already computes this per request. |
| Tumcapp `setParam FORCE_TRAN error (code=...)` or `force-sync wake setParam FORCE_TRAN rejected` | The manual wake command was rejected. Check the per-request VRT for the `deviceSn` + `commands` form fields (`{"FORCE_TRAN":"0"}` for `force-sync`) and that the device is online. A rejected wake call is logged and the sync still fetches `getRealByDeviceSn`. |
| `force-sync wake groupUser synchronization rejected` / failed | The manual group wake call was rejected. Check `TUMCAPP_GROUP_ID` (default `15997`) and the VRT for `id=<group id>`. The sync continues to fetch the latest snapshot. |
| `getOneHourList returned no telemetry snapshots` | Inverter/cloud has no data in the current window. Verify the inverter is online, retry later, or test with `COLLECTOR_MODE=demo`. |
| Collector logs `ReadTimeout` from Tumcapp | Transient cloud latency. Re-run the collector/workflow. |
| Dashboard shows configuration error | Check `supabaseUrl`, `supabaseKey`, and numeric settings in `dashboard/config.js`; serve the folder over HTTP so scripts load correctly. |
| Dashboard has no data but DB has rows | Confirm the selected Supabase project is `hassam-pos`, the publishable key matches it, and the viewer is online for CDN scripts and Realtime. |
| Realtime pill stays on polling | WebSocket may be blocked by the network; fallback polling still refreshes data every 45 seconds. |
| **Sync Now** shows `Force sync is not configured on the server yet.` / HTTP `503` | Set `TUMCAPP_USERNAME`, `TUMCAPP_PASSWORD_MD5` (32-char lowercase MD5 hex), and `TUMCAPP_LOGIN_VRT` as Supabase secrets (optionally `DEVICE_SN` and `TUMCAPP_GROUP_ID`); no redeploy is needed. |
| **Sync Now** shows `A sync was requested recently. Try again in …s.` / HTTP `429 rate_limited` | The global 30-second server cooldown is active. Wait for the button countdown or `Retry-After`; repeated clicks from any browser share the same cooldown. |
| **Sync Now** shows `Sync limit reached for this 24-hour window.` / HTTP `429 daily_limit` | The global limit of 350 allowed force-sync requests per rolling 24 hours was reached. Wait for `Retry-After` or check the external scheduler for duplicate/overlapping jobs. |
| **Sync Now** shows `Tumcapp login was rejected` or `tumcapp_login_failed` | Check the Supabase `TUMCAPP_*` secrets; `TUMCAPP_PASSWORD_MD5` must be the 32-character lowercase MD5 hash, not plaintext. |
| PWA still shows an older layout after deployment | Hard-reload / clear site data or wait for the new worker to activate; increment `CACHE_NAME` in `dashboard/sw.js` whenever shell assets change. |
| `permission denied for table force_sync_state` / RPC denied | Only the service role may call `claim_force_sync`; the force-sync function must use its server credentials. Do not grant this to `anon` or `authenticated`. |
| `supabase db push` fails because objects already exist | The migrations are already applied to `hassam-pos`; do not re-run them there. Rebuild only on a fresh project. |

## Security notes

- Secrets live only in the root `.env` (gitignored), `supabase/functions/.env` (gitignored, project-wide Edge secrets for ingest and force-sync), Supabase Edge Function secrets, and GitHub Actions secrets.
- Never commit `.env` files or paste their values into the dashboard, README, issues, or chat. `dashboard/config.js` contains only the publishable key, which is intentionally public.
- This repository was previously public with a commit that exposed credentials. Keep the repository private, rotate every possibly exposed value (Tumcapp password/account, `TUMCAPP_LOGIN_VRT`, `INGEST_API_KEY`, and any Supabase secret keys), and scrub Git history with `git filter-repo` or BFG before making it public again. Rotating the credentials is mandatory even after making the repository private.
- The collector never logs passwords, MD5 hashes, tokens, VRT values, or `INGEST_API_KEY`.
- The ingest function compares `x-api-key` with SHA-256 digests in constant time and rejects missing/incorrect keys before reading the body.
- Both functions use Supabase server credentials (`SUPABASE_SECRET_KEYS` default key, falling back to legacy `SUPABASE_SERVICE_ROLE_KEY`) and bypass RLS only for writes/rate-limit RPCs; browser clients use the publishable key and can only SELECT.
- `public.latest_inverter_status` is defined with `security_invoker = true`, so it respects the caller's RLS and privileges.
- `public.force_sync_state` and `public.claim_force_sync` have RLS/privileges restricted to `service_role`; the RPC is `security definer` with an empty search path and clamps its inputs.
- The ingest endpoint is public and protected only by the shared `x-api-key`. Use a long random key, rotate it if exposed, and monitor Edge Function logs for unexpected traffic.
- The force-sync endpoint is also public (it must be callable from the static dashboard and external scheduler without user accounts). Its protections are the server secrets requirement, the global 30-second / 350-per-24-hour rate limiter, and CORS headers. Do not remove the `claim_force_sync` call or grant its table/RPC to browser roles. For a private deployment, put the endpoint behind authenticated access or disable the button and scheduler.
- The telemetry table exposes `device_sn` and all readings to anyone with the publishable key; the dashboard footer does not display the serial, but the collector, force-sync, and manual-workflow logs may include `deviceSn` and mapped telemetry values. Use a private repository if that information should not be public.
- The collector and force-sync function validate TLS certificates through their runtime defaults; do not disable certificate verification when debugging.

## Cost notes

The stack is designed to run on free tiers: existing Supabase project (database, Edge Functions, Realtime, RLS), a cron-job.org 5-minute schedule, a static dashboard host, and public JS/font CDNs. No paid APIs or hardware are used. `force-sync` is capped at one allowed request per 30 seconds and 350 allowed requests per rolling 24 hours globally; the 5-minute schedule consumes 288, leaving about 62 manual Sync Now requests. Check current Supabase and cron-job.org free-tier quotas before relying on these limits long term.

## Useful SQL

```sql
-- Recent 24 hours, newest first
select recorded_at, device_sn, source, work_mode,
       pv_w, pv_v, pv_today_kwh, grid_w, grid_v, grid_hz,
       load_w, load_ratio_pct, battery_soc, battery_v, battery_a,
       battery_temp, inverter_temp
from public.inverter_telemetry
where recorded_at >= now() - interval '24 hours'
order by recorded_at desc
limit 100;

-- Clean up synthetic demo rows
delete from public.inverter_telemetry
where source = 'demo';
```

Only `service_role` (Dashboard SQL Editor or Edge Function) can delete rows; anonymous clients cannot.

## References

- Supabase CLI installation: <https://supabase.com/docs/guides/local-development/cli/getting-started>
- Edge Function environment variables: <https://supabase.com/docs/guides/functions/secrets>
- Supabase project dashboard: <https://supabase.com/dashboard/project/xrohmfycclswuuqcmeoz>
- Edge Function secrets page: <https://supabase.com/dashboard/project/xrohmfycclswuuqcmeoz/functions/secrets>
