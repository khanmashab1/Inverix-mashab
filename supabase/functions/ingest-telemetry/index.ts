import { createClient } from "npm:@supabase/supabase-js@2";

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-api-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type NumericField =
  | "pv_power_w"
  | "pv_voltage_v"
  | "grid_power_w"
  | "grid_voltage_v"
  | "grid_frequency_hz"
  | "load_power_w"
  | "load_percent"
  | "battery_voltage_v"
  | "battery_soc_pct"
  | "battery_current_a"
  | "inverter_temp_c";

type NumericRule = {
  min: number;
  max: number;
  integer?: boolean;
  nullable?: boolean;
  fallback: number | null;
};

const NUMERIC_RULES: Record<NumericField, NumericRule> = {
  pv_power_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  pv_voltage_v: { min: 0, max: 500, fallback: 0 },
  grid_power_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  grid_voltage_v: { min: 0, max: 300, fallback: 0 },
  grid_frequency_hz: { min: 0, max: 65, fallback: 0 },
  load_power_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  load_percent: { min: 0, max: 150, fallback: 0 },
  battery_voltage_v: { min: 0, max: 40, fallback: 0 },
  battery_soc_pct: { min: 0, max: 100, fallback: 0 },
  battery_current_a: { min: -200, max: 200, fallback: 0 },
  inverter_temp_c: { min: -40, max: 150, nullable: true, fallback: null },
};

type TelemetryRow = {
  recorded_at: string;
  source: string;
  pv_power_w: number;
  pv_voltage_v: number;
  grid_power_w: number;
  grid_voltage_v: number;
  grid_frequency_hz: number;
  load_power_w: number;
  load_percent: number;
  battery_voltage_v: number;
  battery_soc_pct: number;
  battery_current_a: number;
  inverter_temp_c: number | null;
  inverter_mode: string | null;
  fault_code: string | null;
  raw_payload: Record<string, unknown> | null;
};

const ISO_WITH_TIMEZONE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function respond(
  body: Record<string, unknown>,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

async function secureCompare(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftDigest);
  const rightBytes = new Uint8Array(rightDigest);
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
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

function parseRecordedAt(value: unknown, errors: string[]): string {
  if (typeof value !== "string" || value.trim() === "") {
    errors.push("recorded_at is required and must be an ISO 8601 timestamp with timezone");
    return "";
  }
  const text = value.trim();
  if (!ISO_WITH_TIMEZONE.test(text)) {
    errors.push(
      "recorded_at must be ISO 8601 with an explicit timezone, for example 2026-12-17T21:27:51+05:00",
    );
    return "";
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    errors.push("recorded_at is not a valid date");
    return "";
  }
  return parsed.toISOString();
}

function parseNumeric(
  value: unknown,
  field: NumericField,
  errors: string[],
): number | null {
  const rule = NUMERIC_RULES[field];
  if (value === undefined) {
    return rule.nullable ? null : rule.fallback;
  }
  if (value === null) {
    if (rule.nullable) return null;
    errors.push(`${field} must be a finite number, received null`);
    return null;
  }
  if (
    typeof value === "boolean" ||
    (typeof value === "string" && value.trim() === "") ||
    (typeof value !== "number" && typeof value !== "string")
  ) {
    errors.push(`${field} must be a finite number`);
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    errors.push(`${field} must be a finite number`);
    return null;
  }
  if (parsed < rule.min || parsed > rule.max) {
    errors.push(
      `${field} must be between ${rule.min} and ${rule.max}, received ${parsed}`,
    );
    return null;
  }
  if (rule.integer) return Math.round(parsed);
  return Math.round(parsed * 100) / 100;
}

function parseOptionalText(
  value: unknown,
  field: string,
  maxLength: number,
  errors: string[],
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    errors.push(`${field} must be a string`);
    return null;
  }
  const trimmed = String(value).trim();
  if (trimmed === "") return null;
  if (trimmed.length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters`);
    return null;
  }
  return trimmed;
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

  const expectedApiKey = Deno.env.get("INGEST_API_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = resolveServiceRoleKey();

  if (!expectedApiKey) {
    return respond(
      {
        ok: false,
        error: "server_not_configured",
        message: "INGEST_API_KEY is not set for this function.",
      },
      500,
    );
  }
  if (!supabaseUrl || !serviceRoleKey) {
    return respond(
      {
        ok: false,
        error: "server_not_configured",
        message: "Supabase service credentials are unavailable.",
      },
      500,
    );
  }

  const providedApiKey = request.headers.get("x-api-key");
  if (!providedApiKey || !(await secureCompare(providedApiKey, expectedApiKey))) {
    return respond(
      {
        ok: false,
        error: "unauthorized",
        message: "Missing or invalid x-api-key header.",
      },
      401,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return respond(
      {
        ok: false,
        error: "invalid_json",
        message: "Request body must be valid JSON.",
      },
      400,
    );
  }

  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return respond(
      {
        ok: false,
        error: "invalid_body",
        message: "Request body must be a JSON object.",
      },
      400,
    );
  }

  const input = rawBody as Record<string, unknown>;
  const errors: string[] = [];

  const recordedAt = parseRecordedAt(input.recorded_at, errors);
  const metrics = {} as Record<NumericField, number | null>;
  for (const field of Object.keys(NUMERIC_RULES) as NumericField[]) {
    metrics[field] = parseNumeric(input[field], field, errors);
  }

  const source = parseOptionalText(input.source, "source", 64, errors) ?? "tumcapp_cloud";
  const inverterMode = parseOptionalText(input.inverter_mode, "inverter_mode", 32, errors);
  const faultCode = parseOptionalText(input.fault_code, "fault_code", 64, errors);

  let rawPayload: Record<string, unknown> | null = null;
  if (input.raw_payload !== undefined && input.raw_payload !== null) {
    if (typeof input.raw_payload !== "object" || Array.isArray(input.raw_payload)) {
      errors.push("raw_payload must be a JSON object or null");
    } else {
      rawPayload = input.raw_payload as Record<string, unknown>;
    }
  }

  if (errors.length > 0) {
    return respond(
      { ok: false, error: "validation_error", details: errors },
      400,
    );
  }

  const row: TelemetryRow = {
    recorded_at: recordedAt,
    source,
    pv_power_w: metrics.pv_power_w ?? 0,
    pv_voltage_v: metrics.pv_voltage_v ?? 0,
    grid_power_w: metrics.grid_power_w ?? 0,
    grid_voltage_v: metrics.grid_voltage_v ?? 0,
    grid_frequency_hz: metrics.grid_frequency_hz ?? 0,
    load_power_w: metrics.load_power_w ?? 0,
    load_percent: metrics.load_percent ?? 0,
    battery_voltage_v: metrics.battery_voltage_v ?? 0,
    battery_soc_pct: metrics.battery_soc_pct ?? 0,
    battery_current_a: metrics.battery_current_a ?? 0,
    inverter_temp_c: metrics.inverter_temp_c,
    inverter_mode: inverterMode,
    fault_code: faultCode,
    raw_payload: rawPayload,
  };

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: insertedRows, error: insertError } = await supabase
    .from("inverter_telemetry")
    .upsert(row, { onConflict: "recorded_at", ignoreDuplicates: true })
    .select("id, recorded_at, source");

  if (insertError) {
    const isConstraintError =
      insertError.code === "23514" ||
      insertError.code === "22P02" ||
      insertError.code === "22003";
    return respond(
      {
        ok: false,
        error: isConstraintError ? "validation_error" : "database_error",
        message: insertError.message,
      },
      isConstraintError ? 400 : 500,
    );
  }

  const inserted = insertedRows?.[0];
  if (inserted) {
    return respond(
      {
        ok: true,
        id: inserted.id,
        recorded_at: inserted.recorded_at,
        source: inserted.source,
      },
      201,
    );
  }

  const { data: existingRows, error: lookupError } = await supabase
    .from("inverter_telemetry")
    .select("id, recorded_at, source")
    .eq("recorded_at", row.recorded_at)
    .limit(1);

  if (lookupError) {
    return respond(
      {
        ok: false,
        error: "database_error",
        message: lookupError.message,
      },
      500,
    );
  }

  const existing = existingRows?.[0];
  if (!existing) {
    return respond(
      {
        ok: false,
        error: "database_error",
        message: "Telemetry row was neither inserted nor found after duplicate check.",
      },
      500,
    );
  }

  return respond(
    {
      ok: true,
      duplicate: true,
      id: existing.id,
      recorded_at: existing.recorded_at,
      source: existing.source,
    },
    200,
  );
});
