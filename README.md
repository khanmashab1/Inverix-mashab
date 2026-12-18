# Veyron Solar Monitor

End-to-end cloud monitoring for an **Inverex Veyron 4kW (24V)** solar inverter. A Python collector signs in to the Tumcapp / i.Solar cloud API, triggers a fresh inverter upload, fetches the latest snapshot, and posts it to a Supabase Edge Function. Supabase stores the telemetry, enforces read-only public access, and streams new rows to a static Realtime dashboard.

## Architecture

```text
GitHub Actions (every 5 min) or local collector
        |
        v
Tumcapp / i.Solar cloud API
  POST /app/api/mobile/user/login
  POST /app/api/mobile/deviceUser/getMyDevice   (optional discovery)
  POST /app/api/mobile/paramSet/setParam        (FORCE_TRAN fresh upload)
  POST /app/api/mobile/workInfo/getOneHourList
        |
        v
POST {SUPABASE_URL}/functions/v1/ingest-telemetry
  header: x-api-key = INGEST_API_KEY
        |
        v
Supabase Postgres
  public.inverter_telemetry (upsert, unique on recorded_at)
  public.latest_inverter_status (latest row + age in minutes)
  supabase_realtime publication
        |
        v
dashboard/ (static HTML/CSS/JS)
  Supabase Realtime INSERT events + 45 s polling fallback
```

## Project layout

```text
inverter/
├─ .github/workflows/poll-inverter.yml   Scheduled collector
├─ collector/
│  ├─ collect.py                         Tumcapp client, VRT signing, mapping, ingest
│  └─ requirements.txt
├─ dashboard/
│  ├─ index.html
│  ├─ styles.css
│  ├─ config.js                          Supabase URL, publishable key, UI thresholds
│  └─ app.js                             Queries, Realtime, charts, rendering
├─ supabase/
│  ├─ migrations/
│  │  └─ 20261217164445_create_inverter_telemetry_monitoring.sql
│  └─ functions/
│     ├─ .env                            Local-only INGEST_API_KEY for CLI deployment
│     ├─ .env.example
│     └─ ingest-telemetry/index.ts
├─ .env                                  Local collector secrets (untracked)
├─ .env.example
├─ .gitignore
└─ README.md
```

## Current project

- Supabase project: `hassam-pos`
- Project ref: `xrohmfycclswuuqcmeoz`
- Base URL: `https://xrohmfycclswuuqcmeoz.supabase.co`
- Edge Function: `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry`
- Dashboard config: `dashboard/config.js` (uses a publishable key, safe for browser use with RLS)
- Database migration and Edge Function v2 have already been applied/deployed on this project.
- The Edge Function secret `INGEST_API_KEY` is configured in Supabase and matches the local `.env`; live ingest, duplicate handling, and unauthorized-key rejection were verified end to end.
- Remaining deployment step: configure GitHub Actions repository secrets and dispatch the workflow (see **GitHub Actions**).

## Data mapping

| Database column | Tumcapp field | Notes |
| --- | --- | --- |
| `recorded_at` | `currentTime` | Timestamps without an offset are treated as PKT (`+05:00`) |
| `pv_power_w` | `pvInputPower1` | W |
| `pv_voltage_v` | `pvInputVoltage1` | V |
| `grid_power_w` | `gridPowerInputActiveTotal` | W |
| `grid_voltage_v` | `gridVoltageR` | V |
| `grid_frequency_hz` | `gridFrequency` | Hz |
| `load_power_w` | `acOutputActivePowerTotal` | W |
| `load_percent` | `acOutputLoadTotal` | % |
| `battery_voltage_v` | `batteryVoltage` | V |
| `battery_soc_pct` | `batteryCapacity` | % |
| `battery_current_a` | `chargingCurrent - dischargingCurrent` | Positive = charging |
| `inverter_temp_c` | `innerTemperature` | Nullable |
| `inverter_mode` | `workMode` | Stored as returned by the cloud |
| `fault_code` | `fault1` | Blank or `0` becomes `null` |
| `raw_payload` | Entire snapshot | JSON object used for debugging/reprocessing |

The collector selects the snapshot with the newest valid `currentTime` from `getOneHourList` (36 snapshots were returned in the live validation).

## Prerequisites

- Windows PowerShell (commands below), or adapt the shell commands on macOS/Linux.
- Python 3.12+ (tested with 3.13).
- Supabase CLI for deploying migrations, Edge Functions, and secrets. Docker is not required for hosted deployment.
- A GitHub repository for scheduled polling (optional for local-only use).
- Node.js only for optional syntax checks on dashboard JavaScript.

### Install Supabase CLI on Windows

```powershell
scoop bucket add supabase https://github.com/supabase/scoop-bucket.git
scoop install supabase
supabase --version
```

Official CLI guide: <https://supabase.com/docs/guides/local-development/cli/getting-started>

## One-time Supabase setup

The one-time Supabase setup is complete for this project (`hassam-pos`): the migration is applied, the function is deployed, and `INGEST_API_KEY` is set. Use the commands below for a fresh project or when rotating the key.

```powershell
supabase login
supabase link --project-ref xrohmfycclswuuqcmeoz

# Fresh environment only: apply the migration
supabase db push

# Push only INGEST_API_KEY to the Edge Function
supabase secrets set --env-file supabase/functions/.env --project-ref xrohmfycclswuuqcmeoz

# Fresh environment or after editing the function source
supabase functions deploy ingest-telemetry --no-verify-jwt --project-ref xrohmfycclswuuqcmeoz

supabase secrets list --project-ref xrohmfycclswuuqcmeoz
```

Notes:

- `supabase/functions/.env` is gitignored and contains only `INGEST_API_KEY`, so other collector secrets are not uploaded to the Edge Function.
- If `supabase link` or `db push` asks for a database password, get it from **Supabase Dashboard → Project Settings → Database**.
- Do not run `supabase db push` against `hassam-pos` unless the local migration history is in sync; the schema is already applied. For a fresh project, copy `.env.example` to `.env`, copy `supabase/functions/.env.example` to `supabase/functions/.env`, and replace all placeholders first.
- Setting or changing a function secret takes effect immediately; no redeploy is required.
- `--no-verify-jwt` is required because the collector authenticates with `x-api-key`, not a Supabase user JWT. The function performs its own constant-time key comparison.

### Dashboard-only secret setup (no CLI)

1. Open **Supabase Dashboard → project `hassam-pos` → Edge Functions → Secrets**:
   <https://supabase.com/dashboard/project/xrohmfycclswuuqcmeoz/functions/secrets>
2. Add `INGEST_API_KEY` with the exact 64-character value stored in the root `.env` file.
3. Save. No redeploy is needed.

The migration can also be applied by pasting `supabase/migrations/20261217164445_create_inverter_telemetry_monitoring.sql` into the Supabase SQL Editor on a fresh project.

### Generate a new ingest key (optional)

```powershell
python -c "import secrets; print(secrets.token_hex(32))"
```

Use the same value in:

- Root `.env`: `INGEST_API_KEY=...`
- Supabase Edge Function secret: `INGEST_API_KEY`
- `supabase/functions/.env`: `INGEST_API_KEY=...` (for CLI deployment)
- GitHub Actions secret: `INGEST_API_KEY`

If you rotate the key, update the Edge Function secret and the collector/GitHub secret together. An old key immediately returns HTTP 401.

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
| Force fresh upload | `POST /app/api/mobile/paramSet/setParam` | `deviceSn=<serial>`, `commands={"FORCE_TRAN": ""}` |
| Hourly telemetry | `POST /app/api/mobile/workInfo/getOneHourList` | `deviceSn=<serial>` |

All requests use `Content-Type: application/x-www-form-urlencoded` and the mobile user agent defined in `collector/collect.py`.

### Login VRT vs request VRT

- **Login** uses the static `TUMCAPP_LOGIN_VRT` value in the `vrt` header. A static value was observed working for login only.
- **Authenticated requests** (including `setParam` `FORCE_TRAN` and `getOneHourList`) do not use a static VRT. Each request needs a VRT computed from the exact form fields sent and the `vrtKey` returned by login. For `FORCE_TRAN`, sign the JSON string value of `commands` exactly as sent (including its space, e.g. `{"FORCE_TRAN": ""}` for the default `json.dumps` formatting).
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
- `getOneHourList` returning `data: []` means the cloud has no telemetry in the current window (often inverter/cloud offline); the collector fails the run and the next scheduled run retries.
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
  "source": "tumcapp_cloud",
  "pv_power_w": 0,
  "pv_voltage_v": 0,
  "grid_power_w": 0,
  "grid_voltage_v": 0,
  "grid_frequency_hz": 0,
  "load_power_w": 0,
  "load_percent": 0,
  "battery_voltage_v": 0,
  "battery_soc_pct": 0,
  "battery_current_a": 0,
  "inverter_temp_c": 25.0,
  "inverter_mode": "S",
  "fault_code": null,
  "raw_payload": {}
}
```

Validation and responses:

- `OPTIONS` → `204` with CORS headers (`Access-Control-Allow-Origin: *`, allowed headers `content-type, x-api-key`).
- Wrong method → `405 method_not_allowed`.
- Missing server secret or Supabase credentials → `500 server_not_configured`.
- Missing or incorrect `x-api-key` → `401 unauthorized`.
- Invalid JSON → `400 invalid_json`; non-object body → `400 invalid_body`.
- Missing `recorded_at` or a timestamp without timezone → `400 validation_error` with `details`.
- Numeric fields are range-checked and rounded; omitted regular numeric fields default to `0`; omitted `inverter_temp_c` defaults to `null`.
- New row → `201` with `ok: true` and row metadata.
- Existing `recorded_at` → `200` with `ok: true, duplicate: true` and the existing row metadata (idempotent upsert using `onConflict: "recorded_at", ignoreDuplicates: true`).
- `recorded_at` must be ISO 8601 with an explicit offset or `Z`; it is normalized to UTC by the function.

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

5. **Check the database and dashboard**

Run these in the Supabase SQL Editor:

```sql
select count(*) as rows,
       max(recorded_at) as latest_recorded_at,
       now() - max(recorded_at) as age
from public.inverter_telemetry;

select id, recorded_at, source, inverter_mode, fault_code,
       pv_power_w, grid_power_w, load_power_w,
       battery_voltage_v, battery_soc_pct, battery_current_a,
       minutes_since_last_update
from public.latest_inverter_status;
```

To verify RLS, the publishable key can read the table/view but cannot insert:

```powershell
$base = "https://xrohmfycclswuuqcmeoz.supabase.co"
$publishable = ((Get-Content dashboard\config.js | Where-Object { $_ -like "*supabaseKey:*" }) -split '"')[1]

curl.exe -s -w "`nHTTP %{http_code}`n" "$base/rest/v1/latest_inverter_status?select=id,recorded_at,minutes_since_last_update&limit=1" -H "apikey: $publishable"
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
| `liveMaxAgeMinutes` | `15` | Latest snapshot up to 15 minutes old is `LIVE`; snapshots timestamped more than 2 minutes in the future are shown as `OFFLINE` with a clock warning |
| `staleMaxAgeMinutes` | `60` | Latest snapshot ≤ 60 minutes old is `STALE`; older is `OFFLINE` |
| `historyHours` | `24` | Hours of history loaded into the charts and 24-hour summary |
| `recentRows` | `10` | Rows shown in the recent readings table |
| `refreshIntervalMs` | `45000` | Polling fallback interval; Realtime inserts are merged immediately |
| `maxHistoryRows` | `2000` | History query row cap |

Dashboard behavior:

- `LIVE` badge (green) when fresh data is available, `STALE` (amber) when the last snapshot is old, `OFFLINE` (red) when no usable snapshot exists.
- Active fault banner when `fault_code` is non-null; separate connection-error banner with retry when Supabase queries fail.
- Work-mode interpretation for `L` (Line), `B` (Battery), `S` (Standby), `F` (Fault), and `C` (Charge); unknown modes are shown as `Mode <value>` and in the table as their raw code.
- KPI cards: PV power and voltage, grid power/voltage/frequency, home load and load ratio, battery SOC/voltage/current (charging vs discharging label; low <20%, mid <50%), inverter temperature (Normal <55 °C, Warm ≥55 °C, Hot ≥70 °C).
- Two 24-hour charts: **Power flow** (PV, grid, load in W) and **Battery health** (SOC on the left axis, voltage on the right axis).
- Realtime subscription on `public.inverter_telemetry` `INSERT` events, plus a 45-second fallback refresh, refresh on tab focus/network reconnect, and a manual refresh button. The refresh button only re-queries rows already stored in Supabase; it does not fetch from Tumcapp. Without a running collector/cron, data ages from `LIVE` to `STALE` to `OFFLINE`.
- Mobile/tablet/desktop responsive layout; charts resize with their container.

The page has no build step. Deploy the `dashboard/` directory to any static host (GitHub Pages, Cloudflare Pages, Netlify, Vercel) and keep `dashboard/config.js` pointing at the Supabase project. The root `vercel.json` sets the Vercel Framework Preset to Other (`framework: null`), copies `dashboard/` into `dist/` during the build, and serves `dist/`, so Vercel does not try to build the Python collector (leave Vercel's Root Directory at the repository root). On Vercel, `dashboard/config.js` is delivered to every browser: it must contain only the publishable (anon) key, which RLS limits to SELECT on telemetry. Never place `INGEST_API_KEY`, Tumcapp credentials, or a service-role/secret key anywhere in `dashboard/`. Telemetry data is publicly readable by anyone who has the dashboard URL and publishable key. If readings must be private, add Supabase Auth and restrict the SELECT policy to authenticated users.

## GitHub Actions

Workflow: `.github/workflows/poll-inverter.yml`

- Runs on `cron: "*/5 * * * *"` (every 5 minutes; GitHub may delay scheduled runs during busy windows) and on manual `workflow_dispatch`.
- GitHub automatically disables scheduled workflows after 60 days without repository activity. Re-enable the workflow from the Actions tab and keep occasional commits/activity if relying on cron; run `workflow_dispatch` first to verify the setup.
- Uses concurrency group `poll-inverter` with `cancel-in-progress: false` so scheduled runs do not overlap.
- Python 3.12 runner, installs `collector/requirements.txt`, then runs `python collector/collect.py`.

Add these repository secrets in **GitHub → Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `COLLECTOR_MODE` | `live_tumcapp` |
| `SUPABASE_INGEST_URL` | `https://xrohmfycclswuuqcmeoz.supabase.co/functions/v1/ingest-telemetry` |
| `INGEST_API_KEY` | Same value as the Supabase function secret |
| `TUMCAPP_USERNAME` | Tumcapp username |
| `TUMCAPP_PASSWORD_MD5` | Lowercase MD5 password hash |
| `DEVICE_SN` | Inverter serial (optional; leave empty/omit to use discovery) |
| `TUMCAPP_LOGIN_VRT` | Static login VRT value |

Do not add `TUMCAPP_DEVICE_VRT` or `TUMCAPP_DATA_VRT`; delete them if they already exist. After pushing the repository, open **Actions → Poll inverter telemetry → Run workflow**, then confirm the run log ends with `Collector run completed successfully` and a row appears in the database/dashboard.

Every-5-minute polling is 288 runs/day. Public repositories use free standard GitHub-hosted runners; for private repositories check your included Actions minutes, or raise the cron interval.

## Development checks

Run these after modifying the collector or dashboard (the repository currently has no automated test suite):

```powershell
.\.venv\Scripts\Activate.ps1
python -m py_compile collector\collect.py
node --check dashboard\config.js
node --check dashboard\app.js
```

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| Edge returns `500 server_not_configured` mentioning `INGEST_API_KEY` | Set the `INGEST_API_KEY` secret on the Supabase project (CLI or Dashboard). No redeploy needed. |
| Edge returns `401 unauthorized` | Collector `.env`/GitHub secret `INGEST_API_KEY` does not match the Supabase Edge Function secret. Set both to the same value. |
| Collector reports `Telemetry ingest rejected with HTTP 401` | Same key mismatch as above. |
| Edge returns `400 validation_error` | Timestamp lacks timezone or a metric is out of range/non-numeric. Check `details` in the response. |
| `Tumcapp login failed (code=...)` | Check `TUMCAPP_USERNAME`, `TUMCAPP_PASSWORD_MD5` (must be lowercase MD5 hex, not plaintext), and `TUMCAPP_LOGIN_VRT`. |
| Tumcapp `getOneHourList error (code=45099)` / `非法请求` | Dynamic VRT mismatch. Ensure the exact form fields are signed in insertion order with the login `vrtKey`; do not substitute static VRT values. The collector already computes this per request. |
| Tumcapp `setParam FORCE_TRAN error (code=...)` | The force-sync command was rejected. Check the per-request VRT for the `deviceSn` + `commands` form fields and that the device is online. |
| `getOneHourList returned no telemetry snapshots` | Inverter/cloud has no data in the current window. Verify the inverter is online, retry later, or test with `COLLECTOR_MODE=demo`. |
| Collector logs `ReadTimeout` from Tumcapp | Transient cloud latency. Re-run the collector/workflow. |
| Dashboard shows configuration error | Check `supabaseUrl`, `supabaseKey`, and numeric settings in `dashboard/config.js`; serve the folder over HTTP so scripts load correctly. |
| Dashboard has no data but DB has rows | Confirm the selected Supabase project is `hassam-pos`, the publishable key matches it, and the viewer is online for CDN scripts and Realtime. |
| Realtime pill stays on polling | WebSocket may be blocked by the network; fallback polling still refreshes data every 45 seconds. |
| `supabase db push` fails because objects already exist | The migration is already applied to `hassam-pos`; do not re-run it there. Rebuild only on a fresh project. |

## Security notes

- Secrets live only in the root `.env` (gitignored), `supabase/functions/.env` (gitignored, contains only `INGEST_API_KEY`), Supabase Edge Function secrets, and GitHub Actions secrets.
- The collector never logs passwords, MD5 hashes, tokens, VRT values, or `INGEST_API_KEY`.
- The Edge Function compares `x-api-key` with SHA-256 digests in constant time and rejects missing/incorrect keys before reading the body.
- The Edge Function uses Supabase server credentials (`SUPABASE_SECRET_KEYS` default key, falling back to legacy `SUPABASE_SERVICE_ROLE_KEY`) and bypasses RLS only for writes; browser clients use the publishable key and can only SELECT.
- `public.latest_inverter_status` is defined with `security_invoker = true`, so it respects the caller's RLS and privileges.
- The ingest endpoint is public and protected only by the shared `x-api-key`. Use a long random key, rotate it if exposed, and monitor Edge Function logs for unexpected traffic.
- `raw_payload` contains the original cloud snapshot and is readable by anyone with the publishable key, like the rest of the telemetry.
- The dashboard footer does not display the inverter serial number, but the collector and workflow logs include `deviceSn` and mapped telemetry values. Use a private repository if that information should not be public.
- The collector validates TLS certificates through `requests` defaults; do not disable certificate verification when debugging.

## Cost notes

The stack is designed to run on free tiers: existing Supabase project (database, Edge Functions, Realtime, RLS), GitHub Actions scheduled polling for a public repository, a static dashboard host, and public JS/font CDNs. No paid APIs or hardware are used. Check current Supabase and GitHub free-tier quotas and your repository visibility before relying on the every-5-minute schedule long term.

## Useful SQL

```sql
-- Recent 24 hours, newest first
select recorded_at, source, inverter_mode, fault_code,
       pv_power_w, pv_voltage_v, grid_power_w, grid_voltage_v,
       grid_frequency_hz, load_power_w, load_percent,
       battery_voltage_v, battery_soc_pct, battery_current_a,
       inverter_temp_c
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
