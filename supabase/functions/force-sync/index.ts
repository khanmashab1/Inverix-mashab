import { createClient } from "npm:@supabase/supabase-js@2";
import {
  formatRawAlertCodeLine,
  getInverterAlertInfo,
  getInverterCodeMeaning,
  getInverterRecommendation,
  getStoredFaultValue,
  getStoredWarningValues,
  parseIgnoredWarningCodes,
} from "../_shared/alertCodes.ts";

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "content-type, apikey, authorization, x-client-info, accept",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "Retry-After",
};

const TUMCAPP_BASE_URL = "https://www.tumcapp.com";
const LOGIN_PATH = "/app/api/mobile/user/login";
const DEVICE_LIST_PATH = "/app/api/mobile/deviceUser/getMyDevice";
const PARAM_SET_PATH = "/app/api/mobile/paramSet/setParam";
const GET_PARAM_PATH = "/app/api/mobile/paramSet/getParam";
const GROUP_SYNC_PATH = "/app/api/mobile/groupUser/synchronization";
const TELEMETRY_PATH = "/app/api/mobile/realData/getRealByDeviceSn";
const TUMCAPP_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 17; Pixel 7) " +
  "AppleWebKit/537.36 uni-app Html5Plus/1.0";
const FORCE_TRAN_COMMANDS = '{"FORCE_TRAN":"0"}';
const DEFAULT_GROUP_ID = "15997";
const COOLDOWN_SECONDS = 30;
const WINDOW_LIMIT = 350;
const HANDSHAKE_SETTLE_MS = 2500;
const FRESH_RETRY_DELAY_MS = 3500;
const CLOUD_TIMEOUT_MS = 20000;
const CHARGER_PRIORITY_REFRESH_MS = 60 * 60 * 1000;

type JsonRecord = Record<string, unknown>;
type FormEntries = Array<[string, string]>;

type TelemetryRow = {
  recorded_at: string;
  device_sn: string;
  source: string;
  pv_w: number;
  pv_v: number;
  pv_today_kwh: number | null;
  grid_w: number;
  grid_v: number;
  grid_hz: number;
  load_w: number;
  load_ratio_pct: number;
  battery_soc: number;
  battery_v: number;
  battery_a: number;
  charging_current: number;
  battery_charging_power: number;
  battery_temp: number | null;
  inverter_temp: number | null;
  work_mode: string | null;
  fault1: string;
  warning: string[];
};

type StoredSnapshot = {
  id: number;
  recorded_at: string;
  source: string;
  duplicate: boolean;
};

class SyncError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: string;
  readonly retryAfterSeconds?: number;

  constructor(
    code: string,
    message: string,
    status = 502,
    detail = "",
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "SyncError";
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function respond(
  body: JsonRecord,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

function resolveServiceRoleKey(): string | undefined {
  const rawSecretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (rawSecretKeys) {
    try {
      const secretKeys = JSON.parse(rawSecretKeys) as Record<string, unknown>;
      const preferred = secretKeys.default ?? Object.values(secretKeys)[0];
      if (typeof preferred === "string" && preferred) return preferred;
    } catch {
      return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function isSuccessCode(code: unknown): boolean {
  return typeof code !== "boolean" && String(code) === "0";
}

function payloadMessage(payload: JsonRecord): string {
  return typeof payload.message === "string" ? payload.message.trim() : "";
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function encodeForm(form: FormEntries): string {
  return form
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
    )
    .join("&");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function computeVrt(
  vrtKey: string,
  form: FormEntries,
): Promise<string> {
  const canonical = form.map(([key, value]) => `${key}=${value}`).join("&");
  let checksum = 0;
  for (const character of canonical) {
    checksum += character.codePointAt(0) ?? 0;
  }
  const digest = await sha256Hex(String(checksum));
  return sha256Hex(`${vrtKey}${digest.slice(-8)}${digest.slice(0, 8)}`);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readJsonObject(
  response: Response,
  label: string,
): Promise<JsonRecord> {
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    throw new SyncError(
      "tumcapp_bad_response",
      `Tumcapp ${label} response could not be read.`,
      502,
      `label=${label} error=${describeError(error)}`,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new SyncError(
      "tumcapp_bad_response",
      `Tumcapp ${label} returned non-JSON content.`,
      502,
      `label=${label} status=${response.status}`,
    );
  }
  if (!isRecord(payload)) {
    throw new SyncError(
      "tumcapp_bad_response",
      `Tumcapp ${label} returned an unexpected JSON structure.`,
      502,
      `label=${label} status=${response.status}`,
    );
  }
  return payload;
}

const CLOUD_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

function parseCloudTimestamp(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const match = CLOUD_TIMESTAMP_RE.exec(text);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }

  let zone = match[8] ?? "+05:00";
  if (zone === "Z") {
    zone = "+00:00";
  } else if (/^[+-]\d{4}$/.test(zone)) {
    zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  } else if (/^[+-]\d{2}$/.test(zone)) {
    zone = `${zone}:00`;
  }
  const fraction = match[7]
    ? `.${match[7].slice(0, 3).padEnd(3, "0")}`
    : "";
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? "00"}${fraction}${zone}`;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function pickLatestReading(
  data: unknown,
): { raw: JsonRecord; recordedAt: Date } | null {
  if (isRecord(data)) {
    const recordedAt = parseCloudTimestamp(data.createTime);
    return recordedAt ? { raw: data, recordedAt } : null;
  }
  if (!Array.isArray(data)) return null;
  let best: { raw: JsonRecord; recordedAt: Date } | null = null;
  for (const item of data) {
    if (!isRecord(item)) continue;
    const recordedAt = parseCloudTimestamp(item.createTime);
    if (!recordedAt) continue;
    if (!best || recordedAt.getTime() >= best.recordedAt.getTime()) {
      best = { raw: item, recordedAt };
    }
  }
  return best;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || typeof value === "boolean") {
    return fallback;
  }
  if (typeof value === "string" && value.trim() === "") return fallback;
  const parsed =
    typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed =
    typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function optionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

function parseChargerPriorityValue(value: unknown): string {
  const text =
    typeof value === "string"
      ? value.trim()
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : "";
  const active = text.split(/\s+/)[0] ?? "";
  if (!/^[0-9]{1,4}$/.test(active)) {
    throw new SyncError(
      "tumcapp_bad_param_response",
      "Tumcapp getParam returned an invalid charger priority.",
      502,
      `field=PC length=${text.length}`,
    );
  }
  return active;
}

function mapSnapshot(
  raw: JsonRecord,
  recordedAt: Date,
  deviceSn: string,
): TelemetryRow {
  const charging = toFiniteNumber(raw.chargingCurrent);
  const discharging = toFiniteNumber(raw.dischargingCurrent);
  const batteryCurrent = charging - discharging;
  const chargingPower = toFiniteNumber(raw.batteryChargingPower);
  const temperature = toOptionalNumber(raw.innerTemperature);
  const rawDeviceSn = optionalText(raw.deviceSn);

  return {
    recorded_at: recordedAt.toISOString(),
    device_sn: rawDeviceSn || deviceSn,
    source: "tumcapp_cloud",
    pv_w: Math.round(toFiniteNumber(raw.pvInputPower1)),
    pv_v: round(toFiniteNumber(raw.pvInputVoltage1), 2),
    pv_today_kwh: null,
    grid_w: Math.round(toFiniteNumber(raw.gridPowerInputActiveTotal)),
    grid_v: round(toFiniteNumber(raw.gridVoltageR), 2),
    grid_hz: round(toFiniteNumber(raw.gridFrequency), 2),
    load_w: Math.round(toFiniteNumber(raw.acOutputActivePowerTotal)),
    load_ratio_pct: round(toFiniteNumber(raw.acOutputLoadTotal), 2),
    battery_soc: round(toFiniteNumber(raw.batteryCapacity), 2),
    battery_v: round(toFiniteNumber(raw.batteryVoltage), 2),
    battery_a: round(batteryCurrent, 2),
    charging_current: round(Math.max(0, charging), 2),
    battery_charging_power: round(Math.max(0, chargingPower), 2),
    battery_temp: null,
    inverter_temp: temperature === null ? null : round(temperature, 2),
    work_mode: optionalText(raw.workMode),
    fault1: getStoredFaultValue(raw),
    warning: getStoredWarningValues(raw),
  };
}

class TumcappClient {
  private token = "";
  private vrtKey = "";
  private readonly username: string;
  private readonly passwordMd5: string;
  private readonly loginVrt: string;

  constructor(username: string, passwordMd5: string, loginVrt: string) {
    this.username = username;
    this.passwordMd5 = passwordMd5;
    this.loginVrt = loginVrt;
  }

  private absorbToken(response: Response): void {
    const headerToken = (response.headers.get("token") ?? "").trim();
    if (headerToken && headerToken !== this.token) {
      this.token = headerToken;
    }
  }

  async login(): Promise<void> {
    const form: FormEntries = [
      ["username", this.username],
      ["password", this.passwordMd5],
    ];
    let response: Response;
    try {
      response = await fetchWithTimeout(`${TUMCAPP_BASE_URL}${LOGIN_PATH}`, {
        method: "POST",
        headers: {
          "User-Agent": TUMCAPP_USER_AGENT,
          "Content-Type": "application/x-www-form-urlencoded",
          vrt: this.loginVrt,
          token: "",
        },
        body: encodeForm(form),
      });
    } catch (error) {
      throw new SyncError(
        "tumcapp_unreachable",
        "Tumcapp login request failed.",
        504,
        `error=${describeError(error)}`,
      );
    }
    this.absorbToken(response);

    if (response.status === 401 || response.status === 403) {
      throw new SyncError(
        "tumcapp_login_failed",
        "Tumcapp login was rejected. Check the force-sync secrets.",
        502,
        `status=${response.status}`,
      );
    }
    if (!response.ok) {
      throw new SyncError(
        "tumcapp_login_failed",
        `Tumcapp login returned HTTP ${response.status}.`,
        502,
        `status=${response.status}`,
      );
    }

    const payload = await readJsonObject(response, "login");
    if (!isSuccessCode(payload.code)) {
      throw new SyncError(
        "tumcapp_login_failed",
        `Tumcapp login failed (code=${String(payload.code ?? "unknown")}).`,
        502,
        `code=${String(payload.code)} message=${payloadMessage(payload)}`,
      );
    }

    const data = payload.data;
    if (isRecord(data)) {
      if (typeof data.token === "string" && data.token.trim()) {
        this.token = data.token.trim();
      }
      if (typeof data.vrtKey === "string" && data.vrtKey.trim()) {
        this.vrtKey = data.vrtKey.trim();
      }
    }
    if (!this.token) {
      throw new SyncError(
        "tumcapp_login_failed",
        "Tumcapp login succeeded without a session token.",
        502,
      );
    }
    if (!this.vrtKey) {
      throw new SyncError(
        "tumcapp_login_failed",
        "Tumcapp login succeeded without a VRT signing key.",
        502,
      );
    }
  }

  private async authHeaders(form: FormEntries): Promise<Record<string, string>> {
    return {
      "User-Agent": TUMCAPP_USER_AGENT,
      "Content-Type": "application/x-www-form-urlencoded",
      token: this.token,
      vrt: await computeVrt(this.vrtKey, form),
    };
  }

  private async authedPost(
    path: string,
    form: FormEntries,
    label: string,
  ): Promise<JsonRecord> {
    const body = encodeForm(form);
    let reauthenticated = false;

    while (true) {
      let response: Response;
      try {
        response = await fetchWithTimeout(`${TUMCAPP_BASE_URL}${path}`, {
          method: "POST",
          headers: await this.authHeaders(form),
          body,
        });
      } catch (error) {
        throw new SyncError(
          "tumcapp_unreachable",
          `Tumcapp ${label} request failed.`,
          504,
          `label=${label} error=${describeError(error)}`,
        );
      }
      this.absorbToken(response);

      if (response.status === 401 || response.status === 403) {
        if (reauthenticated) {
          throw new SyncError(
            "tumcapp_auth_failed",
            `Tumcapp ${label} was rejected after re-login.`,
            502,
            `label=${label} status=${response.status}`,
          );
        }
        await this.login();
        reauthenticated = true;
        continue;
      }
      if (!response.ok) {
        throw new SyncError(
          "tumcapp_request_failed",
          `Tumcapp ${label} returned HTTP ${response.status}.`,
          502,
          `label=${label} status=${response.status}`,
        );
      }

      const payload = await readJsonObject(response, label);
      if (isSuccessCode(payload.code)) return payload;

      if (!reauthenticated) {
        await this.login();
        reauthenticated = true;
        continue;
      }
      throw new SyncError(
        "tumcapp_request_failed",
        `Tumcapp ${label} failed (code=${String(payload.code ?? "unknown")}).`,
        502,
        `label=${label} code=${String(payload.code)} message=${payloadMessage(payload)}`,
      );
    }
  }

  async discoverDeviceSn(): Promise<string> {
    const payload = await this.authedPost(
      DEVICE_LIST_PATH,
      [
        ["openPage", "1"],
        ["pageNum", "1"],
        ["pageSize", "20"],
        ["groupId", "0"],
      ],
      "device discovery",
    );
    const data = payload.data;
    const items = isRecord(data) && Array.isArray(data.list) ? data.list : null;
    if (!items || items.length === 0) {
      throw new SyncError(
        "tumcapp_device_missing",
        "Tumcapp returned no devices for this account.",
        502,
      );
    }
    for (const item of items) {
      if (!isRecord(item)) continue;
      const serial =
        typeof item.deviceSn === "string" ? item.deviceSn.trim() : "";
      if (serial) return serial;
    }
    throw new SyncError(
      "tumcapp_device_missing",
      "Tumcapp returned devices without a deviceSn.",
      502,
    );
  }

  private async bestEffortWakePost(
    path: string,
    form: FormEntries,
    label: string,
  ): Promise<void> {
    const body = encodeForm(form);
    try {
      const response = await fetchWithTimeout(`${TUMCAPP_BASE_URL}${path}`, {
        method: "POST",
        headers: await this.authHeaders(form),
        body,
      });
      this.absorbToken(response);

      let text = "";
      try {
        text = await response.text();
      } catch {
        // Response details are best-effort; the warning below still fires.
      }
      let payload: JsonRecord | null = null;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (isRecord(parsed)) payload = parsed;
      } catch {
        // Non-JSON wake responses are logged below.
      }

      const code = payload ? String(payload.code ?? "unknown") : "unknown";
      const message = payload
        ? payloadMessage(payload)
        : text.trim().slice(0, 200);
      const accepted =
        response.ok && payload !== null && isSuccessCode(payload.code);
      if (accepted) {
        console.log(
          `force-sync wake ${label} accepted: status=${response.status} code=${code} message="${message}"`,
        );
      } else {
        console.warn(
          `force-sync wake ${label} rejected: status=${response.status} code=${code} message="${message}"`,
        );
      }
    } catch (error) {
      console.warn(
        `force-sync wake ${label} failed: ${describeError(error)}`,
      );
    }
  }

  async runLiveSyncHandshake(
    deviceSn: string,
    groupId: string,
  ): Promise<void> {
    await this.bestEffortWakePost(
      PARAM_SET_PATH,
      [
        ["deviceSn", deviceSn],
        ["commands", FORCE_TRAN_COMMANDS],
      ],
      "setParam FORCE_TRAN",
    );
    await this.bestEffortWakePost(
      GROUP_SYNC_PATH,
      [["id", groupId]],
      "groupUser synchronization",
    );
  }

  async fetchLatestSnapshot(
    deviceSn: string,
  ): Promise<{ raw: JsonRecord; recordedAt: Date }> {
    const payload = await this.authedPost(
      TELEMETRY_PATH,
      [["deviceSn", deviceSn]],
      "getRealByDeviceSn",
    );
    const data = payload.data;
    if (!data || (Array.isArray(data) && data.length === 0)) {
      throw new SyncError(
        "tumcapp_no_telemetry",
        "Tumcapp returned no telemetry snapshots for this inverter.",
        502,
      );
    }
    const best = pickLatestReading(data);
    if (!best) {
      throw new SyncError(
        "tumcapp_no_valid_snapshot",
        "Tumcapp response contained no snapshots with a valid createTime.",
        502,
      );
    }
    return best;
  }

  async fetchChargerPriority(deviceSn: string): Promise<string> {
    const payload = await this.authedPost(
      GET_PARAM_PATH,
      [["deviceSn", deviceSn]],
      "getParam",
    );
    const data = payload.data;
    if (!isRecord(data)) {
      throw new SyncError(
        "tumcapp_bad_param_response",
        "Tumcapp getParam returned no settings.",
        502,
        "field=data",
      );
    }
    return parseChargerPriorityValue(data.PC);
  }
}

async function claimForceSync(
  supabase: ReturnType<typeof createClient>,
): Promise<JsonRecord> {
  const { data, error } = await supabase.rpc("claim_force_sync", {
    p_cooldown_seconds: COOLDOWN_SECONDS,
    p_window_limit: WINDOW_LIMIT,
  });
  if (error) {
    throw new SyncError(
      "database_error",
      "Force-sync rate limiter is unavailable.",
      500,
      `rpc code=${error.code ?? "unknown"} message=${error.message}`,
    );
  }
  let claim: unknown = data;
  if (typeof claim === "string") {
    try {
      claim = JSON.parse(claim);
    } catch {
      claim = null;
    }
  }
  if (!isRecord(claim) || typeof claim.allowed !== "boolean") {
    throw new SyncError(
      "database_error",
      "Force-sync rate limiter returned an unexpected response.",
      500,
    );
  }
  return claim;
}

async function getLatestRecordedAtMs(
  supabase: ReturnType<typeof createClient>,
): Promise<number | null> {
  const { data, error } = await supabase
    .from("inverter_telemetry")
    .select("recorded_at")
    .order("recorded_at", { ascending: false })
    .limit(1);
  if (error || !Array.isArray(data) || !data[0]?.recorded_at) {
    return null;
  }
  const time = new Date(String(data[0].recorded_at)).getTime();
  return Number.isFinite(time) ? time : null;
}

type ChargerPriorityState = {
  charger_priority_code: string | null;
  fetched_at: string | null;
  last_attempt_at: string | null;
};

function stateTimestampMs(value: string | null): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

async function getChargerPriorityState(
  supabase: ReturnType<typeof createClient>,
): Promise<ChargerPriorityState | null> {
  const { data, error } = await supabase
    .from("charger_priority_state")
    .select("charger_priority_code, fetched_at, last_attempt_at")
    .eq("id", 1)
    .limit(1);
  if (error) {
    console.warn(
      `force-sync charger priority state lookup failed: db code=${error.code ?? "unknown"} message=${error.message}`,
    );
    return null;
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    charger_priority_code:
      typeof row.charger_priority_code === "string"
        ? row.charger_priority_code
        : null,
    fetched_at: typeof row.fetched_at === "string" ? row.fetched_at : null,
    last_attempt_at:
      typeof row.last_attempt_at === "string" ? row.last_attempt_at : null,
  };
}

function shouldRefreshChargerPriority(
  state: ChargerPriorityState | null,
  waitForFresh: boolean,
): boolean {
  if (waitForFresh || !state) return true;
  const lastAttemptMs =
    stateTimestampMs(state.last_attempt_at) ??
    stateTimestampMs(state.fetched_at);
  if (lastAttemptMs === null) return true;
  return Date.now() - lastAttemptMs >= CHARGER_PRIORITY_REFRESH_MS;
}

async function refreshChargerPriority(
  client: TumcappClient,
  supabase: ReturnType<typeof createClient>,
  deviceSn: string,
  waitForFresh: boolean,
): Promise<void> {
  const state = await getChargerPriorityState(supabase);
  if (!shouldRefreshChargerPriority(state, waitForFresh)) return;

  const attemptedAt = new Date().toISOString();
  try {
    const code = await client.fetchChargerPriority(deviceSn);
    const fetchedAt = new Date().toISOString();
    const { error } = await supabase.from("charger_priority_state").upsert(
      {
        id: 1,
        charger_priority_code: code,
        fetched_at: fetchedAt,
        last_attempt_at: attemptedAt,
        updated_at: fetchedAt,
      },
      { onConflict: "id" },
    );
    if (error) {
      console.warn(
        `force-sync charger priority cache write failed: db code=${error.code ?? "unknown"} message=${error.message}`,
      );
      return;
    }
    console.log(
      `force-sync charger priority updated: code=${code} manual=${waitForFresh}`,
    );
  } catch (error) {
    const code = error instanceof SyncError ? error.code : "charger_priority_failed";
    const message = error instanceof Error ? error.message : "unknown error";
    console.warn(
      `force-sync charger priority refresh failed: code=${code} manual=${waitForFresh} message=${message}`,
    );
    try {
      const { error: attemptError } = await supabase
        .from("charger_priority_state")
        .upsert(
          {
            id: 1,
            last_attempt_at: attemptedAt,
            updated_at: attemptedAt,
          },
          { onConflict: "id" },
        );
      if (attemptError) {
        console.warn(
          `force-sync charger priority attempt state update failed: db code=${attemptError.code ?? "unknown"} message=${attemptError.message}`,
        );
      }
    } catch (stateError) {
      console.warn(
        `force-sync charger priority attempt state update failed: ${describeError(stateError)}`,
      );
    }
  }
}

type RequestFlags = {
  waitForFresh: boolean;
  dailySummary: boolean;
  testAlert: boolean;
};

async function parseRequestFlags(request: Request): Promise<RequestFlags> {
  try {
    const text = await request.text();
    if (!text.trim()) {
      return { waitForFresh: false, dailySummary: false, testAlert: false };
    }
    const body = JSON.parse(text) as unknown;
    if (!isRecord(body)) {
      return { waitForFresh: false, dailySummary: false, testAlert: false };
    }
    return {
      waitForFresh: body.wait_for_fresh === true,
      dailySummary: body.daily_summary === true,
      testAlert: body.test_alert === true,
    };
  } catch {
    return { waitForFresh: false, dailySummary: false, testAlert: false };
  }
}

const ALERT_COOLDOWN_MS = 45 * 60 * 1000;
const CRITICAL_FAULT_COOLDOWN_MS = ALERT_COOLDOWN_MS;
const DEFAULT_WARNING_ALERT_COOLDOWN_HOURS = 4;
const INVERTER_ALERT_URL = "https://mashab-inverix.vercel.app";
const DEFAULT_ALERT_TO = "khanmashab1@gmail.com,mfarooq.jadoon@gmail.com";
const DEFAULT_ALERT_FROM = "Solar Alerts <onboarding@resend.dev>";
const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function getAlertRecipients(): string[] {
  const raw = (Deno.env.get("ALERT_EMAIL_TO") ?? DEFAULT_ALERT_TO).trim();
  const list = raw
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
  return list.length > 0 ? list : DEFAULT_ALERT_TO.split(",");
}

async function sendResendEmail(subject: string, html: string): Promise<boolean> {
  const apiKey = (Deno.env.get("RESEND_API_KEY") ?? "").trim();
  if (!apiKey) {
    console.warn("RESEND_API_KEY is not set; skipping email alert.");
    return false;
  }
  const from = (Deno.env.get("ALERT_EMAIL_FROM") ?? DEFAULT_ALERT_FROM).trim();
  const to = getAlertRecipients();
  try {
    const response = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to, subject, html }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      console.error(`Resend API error (${response.status}): ${body}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error("Resend request failed:", describeError(error));
    return false;
  }
}

async function canSendAlert(
  supabase: ReturnType<typeof createClient>,
  alertKey: string,
  cooldownMs: number,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("alert_state")
    .select("last_sent_at")
    .eq("alert_key", alertKey)
    .limit(1);
  if (error) {
    console.error(`alert_state lookup failed (${alertKey}): ${error.message}`);
    return false;
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row?.last_sent_at) return true;
  const lastMs = new Date(String(row.last_sent_at)).getTime();
  return !Number.isFinite(lastMs) || Date.now() - lastMs >= cooldownMs;
}

async function markAlertSent(
  supabase: ReturnType<typeof createClient>,
  alertKey: string,
  lastValue: string,
): Promise<void> {
  const { error } = await supabase.from("alert_state").upsert(
    {
      alert_key: alertKey,
      last_sent_at: new Date().toISOString(),
      last_value: lastValue,
    },
    { onConflict: "alert_key" },
  );
  if (error) {
    console.error(`alert_state upsert failed (${alertKey}): ${error.message}`);
  }
}

function escapeHtml(value: unknown): string {
  return String(value).replace(
    /[&<>"']/g,
    (character) => HTML_ENTITIES[character] ?? character,
  );
}

function getIgnoredWarningCodes(): Set<string> {
  return parseIgnoredWarningCodes(Deno.env.get("IGNORE_WARNING_CODES"));
}

function getWarningAlertCooldownMs(): number {
  const raw = (Deno.env.get("ALERT_COOLDOWN_WARN_HOURS") ?? "").trim();
  const hours = Number(raw);
  if (raw && Number.isFinite(hours) && hours > 0) {
    return hours * 60 * 60 * 1000;
  }
  return DEFAULT_WARNING_ALERT_COOLDOWN_HOURS * 60 * 60 * 1000;
}

function formatAlertTime(recordedAt: string): string {
  const parsed = new Date(recordedAt);
  const date = Number.isFinite(parsed.getTime()) ? parsed : new Date();
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(date);
  return `${formatted} PKT`;
}

type EmailMetric = {
  label: string;
  value: string;
  color: string;
  fontSize?: string;
};

type AlertEmailShellOptions = {
  badge: string;
  accent: string;
  accentRgb: string;
  title: string;
  bodyHtml: string;
  ctaLabel?: string;
  footer?: string;
};

function buildMetricCell(metric: EmailMetric): string {
  const fontSize = metric.fontSize ?? "15px";
  return `<td width="50%" style="width:50%;vertical-align:top;background:#0f2035;border:1px solid #1e3a5f;border-radius:10px;padding:10px 12px;">
    <div style="font-size:10px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#8da4c0;">${escapeHtml(metric.label)}</div>
    <div style="margin-top:3px;font-size:${fontSize};font-weight:700;color:${metric.color};">${escapeHtml(metric.value)}</div>
  </td>`;
}

function buildMetricGrid(metrics: EmailMetric[]): string {
  const rows: string[] = [];
  for (let index = 0; index < metrics.length; index += 2) {
    const left = buildMetricCell(metrics[index]);
    const right = metrics[index + 1]
      ? buildMetricCell(metrics[index + 1])
      : '<td width="50%" style="width:50%;"></td>';
    rows.push(`<tr>${left}${right}</tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;margin-top:8px;border-collapse:separate;border-spacing:6px;">
    ${rows.join("")}
  </table>`;
}

function buildSnapshotMetrics(row: TelemetryRow): EmailMetric[] {
  return [
    { label: "PV", value: `${row.pv_w} W`, color: "#fbbf24" },
    { label: "Grid", value: `${row.grid_w} W`, color: "#60a5fa" },
    { label: "Load", value: `${row.load_w} W`, color: "#c084fc" },
    {
      label: "Battery V/%",
      value: `${row.battery_v} V / ${row.battery_soc}%`,
      color: "#2dd4bf",
    },
    {
      label: "Temp",
      value:
        row.inverter_temp === null ? "\u2014" : `${row.inverter_temp} \u00b0C`,
      color: "#fb7185",
    },
    {
      label: "Time (PKT)",
      value: formatAlertTime(row.recorded_at),
      color: "#e2e8f0",
      fontSize: "12px",
    },
  ];
}

function emailSectionLabel(label: string): string {
  return `<div style="font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#8da4c0;">${escapeHtml(label)}</div>`;
}

function buildAlertEmailShell(options: AlertEmailShellOptions): string {
  const footer =
    options.footer ??
    "Automated alert from Veyron Solar Monitor. Alerts are rate-limited; open the dashboard for live status.";
  const ctaLabel = options.ctaLabel ?? "Open Dashboard";
  return `<div style="margin:0;padding:24px 12px;background:#050b15;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e5edf8;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;margin:0 auto;border-collapse:collapse;">
    <tr>
      <td style="background:#0a1424;border:1px solid #1e3a5f;border-radius:16px;padding:24px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#8da4c0;">Veyron Solar Monitor</div>
        <div style="margin-top:12px;line-height:1.6;">
          <span style="display:inline-block;padding:5px 10px;border-radius:999px;background:rgba(${options.accentRgb},0.14);border:1px solid rgba(${options.accentRgb},0.55);color:${options.accent};font-size:11px;font-weight:700;letter-spacing:0.08em;">${escapeHtml(options.badge)}</span>
          <span style="display:inline-block;margin-left:6px;font-size:16px;font-weight:700;color:#f2f7ff;">${escapeHtml(options.title)}</span>
        </div>
        ${options.bodyHtml}
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:20px;border-collapse:collapse;">
          <tr>
            <td style="border-radius:8px;background:${options.accent};">
              <a href="${INVERTER_ALERT_URL}" style="display:inline-block;padding:11px 18px;border-radius:8px;color:#07101f;font-size:13px;font-weight:700;text-decoration:none;">${escapeHtml(ctaLabel)} &rarr;</a>
            </td>
          </tr>
        </table>
        <div style="margin-top:20px;padding-top:14px;border-top:1px solid #1e3a5f;font-size:11px;line-height:1.55;color:#64748b;">${escapeHtml(footer)}</div>
      </td>
    </tr>
  </table>
</div>`;
}

function buildInverterIssueEmail(
  kind: "fault" | "warning",
  code: string,
  raw: JsonRecord,
  row: TelemetryRow,
): string {
  const isFault = kind === "fault";
  const accent = isFault ? "#f87171" : "#fbbf24";
  const accentRgb = isFault ? "248, 113, 113" : "251, 191, 36";
  const meaning = getInverterCodeMeaning(code);
  const recommendation = getInverterRecommendation(code, {
    loadW: row.load_w,
    tempC: row.inverter_temp,
  });
  const rawLine = formatRawAlertCodeLine(raw);
  const bodyHtml = `
    <div style="margin-top:20px;">${emailSectionLabel("Meaning")}</div>
    <div style="margin-top:5px;font-size:16px;font-weight:700;line-height:1.45;color:#f2f7ff;">${escapeHtml(meaning)}</div>
    <div style="margin-top:8px;font-size:12px;line-height:1.5;color:#8da4c0;">Raw code: <code style="font-family:Consolas,Monaco,monospace;color:#cbd5e1;">${escapeHtml(rawLine)}</code></div>
    <div style="margin-top:18px;">${emailSectionLabel("Current Snapshot")}</div>
    ${buildMetricGrid(buildSnapshotMetrics(row))}
    <div style="margin-top:18px;padding:12px 14px;background:#0f2035;border-left:3px solid ${accent};border-radius:8px;">
      <div style="font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:${accent};">Recommended Check</div>
      <div style="margin-top:5px;font-size:13px;line-height:1.55;color:#cbd5e1;">${escapeHtml(recommendation)}</div>
    </div>`;

  return buildAlertEmailShell({
    badge: isFault ? "CRITICAL FAULT" : "WARNING",
    accent,
    accentRgb,
    title: "Inverex Veyron 4kW",
    bodyHtml,
  });
}

async function sendInverterIssueAlerts(
  supabase: ReturnType<typeof createClient>,
  raw: JsonRecord,
  row: TelemetryRow,
): Promise<void> {
  const alertInfo = getInverterAlertInfo(raw, getIgnoredWarningCodes());
  if (alertInfo.severity === "critical" && alertInfo.faultCode) {
    const faultCode = alertInfo.faultCode;
    const alertKey = `inverter_fault_${faultCode}`;
    if (!(await canSendAlert(supabase, alertKey, CRITICAL_FAULT_COOLDOWN_MS))) {
      return;
    }
    const sent = await sendResendEmail(
      `CRITICAL: Inverex Veyron Fault F${faultCode}`,
      buildInverterIssueEmail("fault", faultCode, raw, row),
    );
    if (sent) {
      await markAlertSent(supabase, alertKey, faultCode);
    }
    return;
  }

  if (alertInfo.severity !== "warning") return;
  const warningCooldownMs = getWarningAlertCooldownMs();
  for (const code of alertInfo.warningCodes) {
    const alertKey = `inverter_warning_${code}`;
    if (!(await canSendAlert(supabase, alertKey, warningCooldownMs))) {
      continue;
    }
    const sent = await sendResendEmail(
      code === "05"
        ? "INFO: Line Fail / Grid Outage (Warning 05)"
        : `WARNING: Inverex Veyron Warning ${code}`,
      buildInverterIssueEmail("warning", code, raw, row),
    );
    if (sent) {
      await markAlertSent(supabase, alertKey, code);
    }
  }
}

function buildTriggeredAlertEmail(
  severity: "critical" | "warning",
  detailHtml: string,
  row: TelemetryRow,
): string {
  const isCritical = severity === "critical";
  const accent = isCritical ? "#f87171" : "#fbbf24";
  const accentRgb = isCritical ? "248, 113, 113" : "251, 191, 36";
  const bodyHtml = `
    <div style="margin-top:20px;">${emailSectionLabel("Alert Details")}</div>
    <div style="margin-top:5px;font-size:15px;font-weight:700;line-height:1.55;color:#f2f7ff;">${detailHtml}</div>
    <div style="margin-top:18px;">${emailSectionLabel("Current Snapshot")}</div>
    ${buildMetricGrid(buildSnapshotMetrics(row))}`;

  return buildAlertEmailShell({
    badge: isCritical ? "CRITICAL" : "WARNING",
    accent,
    accentRgb,
    title: "Inverex Veyron 4kW",
    bodyHtml,
  });
}

async function evaluateAndSendAlerts(
  supabase: ReturnType<typeof createClient>,
  raw: JsonRecord,
  row: TelemetryRow,
): Promise<void> {
  const batteryV = toOptionalNumber(raw.batteryVoltage) ?? row.battery_v;
  const tempC = toOptionalNumber(raw.innerTemperature) ?? row.inverter_temp;
  const loadW = toOptionalNumber(raw.acOutputActivePowerTotal) ?? row.load_w;

  const triggered: Array<{
    key: string;
    subject: string;
    value: string;
    detail: string;
    severity: "critical" | "warning";
  }> = [];

  if (batteryV > 0 && batteryV < 21.8) {
    triggered.push({
      key: "low_battery_critical",
      subject: `CRITICAL: Low Battery Voltage (${batteryV.toFixed(1)} V)`,
      value: `${batteryV.toFixed(1)}V`,
      detail: `Battery voltage dropped to <b>${batteryV.toFixed(1)} V</b> (critical threshold &lt; 21.8 V).`,
      severity: "critical",
    });
  } else if (batteryV > 0 && batteryV < 23.0) {
    triggered.push({
      key: "low_battery_warning",
      subject: `WARNING: Low Battery Voltage (${batteryV.toFixed(1)} V)`,
      value: `${batteryV.toFixed(1)}V`,
      detail: `Battery voltage is <b>${batteryV.toFixed(1)} V</b> (warning threshold &lt; 23.0 V).`,
      severity: "warning",
    });
  }

  if (tempC !== null && tempC >= 55) {
    triggered.push({
      key: "high_inverter_temp",
      subject: `WARNING: High Inverter Temp (${tempC.toFixed(1)} °C)`,
      value: `${tempC.toFixed(1)}C`,
      detail: `Inverter inner temperature reached <b>${tempC.toFixed(1)} &deg;C</b> (&ge; 55 &deg;C).`,
      severity: "warning",
    });
  }

  if (loadW >= 3200) {
    triggered.push({
      key: "high_home_load",
      subject: `WARNING: High Home Load (${Math.round(loadW)} W)`,
      value: `${Math.round(loadW)}W`,
      detail: `Home load is <b>${Math.round(loadW)} W</b> (&ge; 3200 W).`,
      severity: "warning",
    });
  }

  await sendInverterIssueAlerts(supabase, raw, row);

  for (const alert of triggered) {
    if (!(await canSendAlert(supabase, alert.key, ALERT_COOLDOWN_MS))) continue;
    const html = buildTriggeredAlertEmail(alert.severity, alert.detail, row);
    const sent = await sendResendEmail(alert.subject, html);
    if (sent) {
      await markAlertSent(supabase, alert.key, alert.value);
    }
  }
}

function getPktDateInfo(now = new Date()): { dateStr: string; hour: number; dayStartIso: string } {
  const pktMs = now.getTime() + 5 * 3600 * 1000;
  const pkt = new Date(pktMs);
  const year = pkt.getUTCFullYear();
  const month = String(pkt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(pkt.getUTCDate()).padStart(2, "0");
  const dayStartUtcMs = Date.UTC(year, pkt.getUTCMonth(), pkt.getUTCDate()) - 5 * 3600 * 1000;
  return {
    dateStr: `${year}-${month}-${day}`,
    hour: pkt.getUTCHours(),
    dayStartIso: new Date(dayStartUtcMs).toISOString(),
  };
}

function buildDailySummaryEmail(
  dateStr: string,
  snapshotCount: number,
  pvKwh: string,
  loadKwh: string,
  peakLoadW: number,
  minBatteryV: number | null,
  maxTempC: number | null,
): string {
  const metrics: EmailMetric[] = [
    { label: "PV Yield", value: `${pvKwh} kWh`, color: "#fbbf24" },
    { label: "Load Used", value: `${loadKwh} kWh`, color: "#c084fc" },
    { label: "Peak Load", value: `${Math.round(peakLoadW)} W`, color: "#60a5fa" },
    {
      label: "Lowest Battery Voltage",
      value: minBatteryV !== null ? `${minBatteryV.toFixed(1)} V` : "\u2014",
      color: "#2dd4bf",
    },
    {
      label: "Max Inverter Temp",
      value: maxTempC !== null ? `${maxTempC.toFixed(1)} \u00b0C` : "\u2014",
      color: "#fb7185",
    },
    { label: "Snapshot Count", value: `${snapshotCount}`, color: "#e2e8f0" },
  ];
  const bodyHtml = `
    <div style="margin-top:20px;font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#8da4c0;">Daily Summary</div>
    <div style="margin-top:5px;font-size:18px;font-weight:700;line-height:1.4;color:#f2f7ff;">${escapeHtml(dateStr)} &middot; 9:00 PM PKT</div>
    <div style="margin-top:18px;font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#8da4c0;">Energy &amp; Environment</div>
    ${buildMetricGrid(metrics)}
    <div style="margin-top:14px;font-size:12px;line-height:1.55;color:#8da4c0;">Based on ${snapshotCount} snapshots today across Asia/Karachi (PKT).</div>`;

  return buildAlertEmailShell({
    badge: "DAILY SUMMARY",
    accent: "#60a5fa",
    accentRgb: "96, 165, 250",
    title: "Inverex Veyron 4kW",
    bodyHtml,
    footer:
      "Automated daily summary from Veyron Solar Monitor \u00b7 9:00 PM PKT.",
  });
}

function buildTestAlertEmail(): string {
  const bodyHtml = `
    <div style="margin-top:20px;font-size:18px;font-weight:700;line-height:1.4;color:#f2f7ff;">Test Alert Successful</div>
    <div style="margin-top:10px;font-size:13px;line-height:1.6;color:#cbd5e1;">Resend email alerting is configured and working for your Inverex Veyron 4kW dashboard.</div>`;

  return buildAlertEmailShell({
    badge: "TEST ALERT",
    accent: "#34d399",
    accentRgb: "52, 211, 153",
    title: "Inverex Veyron 4kW",
    bodyHtml,
    footer: "Automated test alert from Veyron Solar Monitor.",
  });
}

async function sendDailySummaryIfDue(
  supabase: ReturnType<typeof createClient>,
  force: boolean,
): Promise<boolean> {
  const pkt = getPktDateInfo();
  if (!force && pkt.hour < 21) return false;

  const summaryKey = `daily_summary_${pkt.dateStr}`;
  if (!force) {
    const { data: existing } = await supabase
      .from("alert_state")
      .select("alert_key")
      .eq("alert_key", summaryKey)
      .limit(1);
    if (Array.isArray(existing) && existing.length > 0) return false;
  }

  const { data: rows, error } = await supabase
    .from("inverter_telemetry")
    .select("recorded_at, pv_w, load_w, battery_v, inverter_temp")
    .gte("recorded_at", pkt.dayStartIso)
    .order("recorded_at", { ascending: true });

  if (error || !Array.isArray(rows) || rows.length === 0) {
    if (error) console.error("Daily summary query failed:", error.message);
    return false;
  }

  let pvWh = 0;
  let loadWh = 0;
  let peakLoadW = 0;
  let minBatteryV: number | null = null;
  let maxTempC: number | null = null;

  for (let i = 0; i < rows.length; i += 1) {
    const curr = rows[i];
    const l = toFiniteNumber(curr.load_w);
    if (l > peakLoadW) peakLoadW = l;
    const bv = toOptionalNumber(curr.battery_v);
    if (bv !== null && bv > 0 && (minBatteryV === null || bv < minBatteryV)) {
      minBatteryV = bv;
    }
    const tc = toOptionalNumber(curr.inverter_temp);
    if (tc !== null && (maxTempC === null || tc > maxTempC)) {
      maxTempC = tc;
    }
    if (i > 0) {
      const prev = rows[i - 1];
      const dtHours =
        (new Date(String(curr.recorded_at)).getTime() -
          new Date(String(prev.recorded_at)).getTime()) /
        3600000;
      if (dtHours > 0 && dtHours <= 0.75) {
        pvWh += ((toFiniteNumber(prev.pv_w) + toFiniteNumber(curr.pv_w)) / 2) * dtHours;
        loadWh += ((toFiniteNumber(prev.load_w) + l) / 2) * dtHours;
      }
    }
  }

  const pvKwh = (pvWh / 1000).toFixed(2);
  const loadKwh = (loadWh / 1000).toFixed(2);
  const html = buildDailySummaryEmail(
    pkt.dateStr,
    rows.length,
    pvKwh,
    loadKwh,
    peakLoadW,
    minBatteryV,
    maxTempC,
  );

  const sent = await sendResendEmail(`Daily Solar Summary (${pkt.dateStr})`, html);
  if (sent) {
    await markAlertSent(supabase, summaryKey, `${pvKwh}kWh/${loadKwh}kWh`);
  }
  return sent;
}

async function storeTelemetry(
  supabase: ReturnType<typeof createClient>,
  row: TelemetryRow,
): Promise<StoredSnapshot> {
  const { data: insertedRows, error: insertError } = await supabase
    .from("inverter_telemetry")
    .upsert(row, { onConflict: "recorded_at", ignoreDuplicates: true })
    .select("id, recorded_at, source");
  if (insertError) {
    const isConstraintError = ["23514", "22P02", "22003"].includes(
      insertError.code ?? "",
    );
    if (isConstraintError) {
      throw new SyncError(
        "invalid_telemetry",
        "Cloud snapshot failed telemetry validation.",
        502,
        `db code=${insertError.code ?? "unknown"}`,
      );
    }
    throw new SyncError(
      "database_error",
      "Telemetry could not be stored.",
      500,
      `db code=${insertError.code ?? "unknown"} message=${insertError.message}`,
    );
  }

  const inserted = Array.isArray(insertedRows) ? insertedRows[0] : null;
  if (inserted) {
    return {
      id: Number(inserted.id),
      recorded_at: String(inserted.recorded_at),
      source: String(inserted.source),
      duplicate: false,
    };
  }

  const { data: existingRows, error: lookupError } = await supabase
    .from("inverter_telemetry")
    .select("id, recorded_at, source")
    .eq("recorded_at", row.recorded_at)
    .limit(1);
  if (lookupError) {
    throw new SyncError(
      "database_error",
      "Telemetry duplicate check failed.",
      500,
      `db code=${lookupError.code ?? "unknown"} message=${lookupError.message}`,
    );
  }
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;
  if (!existing) {
    throw new SyncError(
      "database_error",
      "Telemetry row was neither inserted nor found after duplicate check.",
      500,
    );
  }
  return {
    id: Number(existing.id),
    recorded_at: String(existing.recorded_at),
    source: String(existing.source),
    duplicate: true,
  };
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: BASE_HEADERS });
  }
  if (request.method !== "POST") {
    return respond(
      { ok: false, error: "method_not_allowed", message: "Use POST." },
      405,
      { Allow: "POST, OPTIONS" },
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = resolveServiceRoleKey();
  const username = (Deno.env.get("TUMCAPP_USERNAME") ?? "").trim();
  const passwordMd5 = (Deno.env.get("TUMCAPP_PASSWORD_MD5") ?? "")
    .trim()
    .toLowerCase();
  const loginVrt = (Deno.env.get("TUMCAPP_LOGIN_VRT") ?? "").trim();
  const configuredDeviceSn = (Deno.env.get("DEVICE_SN") ?? "").trim();
  const configuredGroupId = (Deno.env.get("TUMCAPP_GROUP_ID") ?? "").trim();
  const groupId = configuredGroupId || DEFAULT_GROUP_ID;

  const missing: string[] = [];
  if (!supabaseUrl) missing.push("SUPABASE_URL");
  if (!serviceRoleKey) missing.push("service role key");
  if (!username) missing.push("TUMCAPP_USERNAME");
  if (!/^[0-9a-f]{32}$/.test(passwordMd5)) missing.push("TUMCAPP_PASSWORD_MD5");
  if (!loginVrt) missing.push("TUMCAPP_LOGIN_VRT");
  if (missing.length > 0) {
    console.error(`force-sync configuration incomplete: ${missing.join(", ")}`);
    return respond(
      {
        ok: false,
        error: "server_not_configured",
        message: "Force sync is not configured on the server yet.",
      },
      503,
    );
  }

  const flags = await parseRequestFlags(request);
  const waitForFresh = flags.waitForFresh;
  const supabase = createClient(supabaseUrl as string, serviceRoleKey as string, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (flags.testAlert) {
    const sent = await sendResendEmail(
      "Test Alert — Inverex Veyron 4kW Solar Monitor",
      buildTestAlertEmail(),
    );
    return respond({ ok: true, test_alert_sent: sent });
  }

  if (flags.dailySummary) {
    const sent = await sendDailySummaryIfDue(supabase, true);
    return respond({ ok: true, daily_summary_sent: sent });
  }

  try {
    const claim = await claimForceSync(supabase);
    if (claim.allowed !== true) {
      const reason = claim.reason === "daily_limit" ? "daily_limit" : "cooldown";
      const fallbackRetry = reason === "daily_limit" ? 3600 : COOLDOWN_SECONDS;
      const retryAfter = clampInteger(
        claim.retry_after_seconds,
        fallbackRetry,
        1,
        reason === "daily_limit" ? 86400 : 300,
      );
      const minutes = Math.max(1, Math.ceil(retryAfter / 60));
      return respond(
        {
          ok: false,
          error: reason === "daily_limit" ? "daily_limit" : "rate_limited",
          reason,
          message:
            reason === "daily_limit"
              ? `Sync limit reached for this 24-hour window. Try again in about ${minutes} min.`
              : `A sync was requested recently. Try again in ${retryAfter}s.`,
          retry_after_seconds: retryAfter,
        },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }

    const previousRecordedAtMs = waitForFresh
      ? await getLatestRecordedAtMs(supabase)
      : null;

    const client = new TumcappClient(username, passwordMd5, loginVrt);
    await client.login();
    const deviceSn = configuredDeviceSn || (await client.discoverDeviceSn());

    if (waitForFresh) {
      await client.runLiveSyncHandshake(deviceSn, groupId);
      await sleep(HANDSHAKE_SETTLE_MS);
    }

    let snapshot = await client.fetchLatestSnapshot(deviceSn);
    if (waitForFresh && previousRecordedAtMs !== null) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (snapshot.recordedAt.getTime() > previousRecordedAtMs) {
          break;
        }
        await sleep(FRESH_RETRY_DELAY_MS);
        snapshot = await client.fetchLatestSnapshot(deviceSn);
      }
    }

    const row = mapSnapshot(snapshot.raw, snapshot.recordedAt, deviceSn);
    const stored = await storeTelemetry(supabase, row);

    await refreshChargerPriority(
      client,
      supabase,
      deviceSn,
      waitForFresh,
    ).catch((err) =>
      console.warn(
        "force-sync charger priority refresh unexpected failure:",
        describeError(err),
      ),
    );

    if (!stored.duplicate) {
      await evaluateAndSendAlerts(supabase, snapshot.raw, row).catch((err) =>
        console.error("Alert evaluation failed:", describeError(err)),
      );
    }
    await sendDailySummaryIfDue(supabase, false).catch((err) =>
      console.error("Daily summary check failed:", describeError(err)),
    );

    console.log(
      `force-sync completed: id=${stored.id} recorded_at=${stored.recorded_at} duplicate=${stored.duplicate} wait_for_fresh=${waitForFresh}`,
    );
    return respond({
      ok: true,
      snapshot: {
        id: stored.id,
        recorded_at: stored.recorded_at,
        source: stored.source,
        duplicate: stored.duplicate,
      },
      retry_after_seconds: COOLDOWN_SECONDS,
    });
  } catch (error) {
    if (error instanceof SyncError) {
      console.error(
        `force-sync failed: code=${error.code} status=${error.status} detail=${error.detail}`,
      );
      const headers: Record<string, string> = {};
      if (error.retryAfterSeconds) {
        headers["Retry-After"] = String(error.retryAfterSeconds);
      }
      return respond(
        {
          ok: false,
          error: error.code,
          message: error.message,
          ...(error.retryAfterSeconds
            ? { retry_after_seconds: error.retryAfterSeconds }
            : {}),
        },
        error.status,
        headers,
      );
    }
    console.error("force-sync unexpected failure:", describeError(error));
    return respond(
      {
        ok: false,
        error: "internal_error",
        message: "Force sync failed unexpectedly. Try again later.",
      },
      500,
    );
  }
});
