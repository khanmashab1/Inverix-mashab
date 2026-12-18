import { createClient } from "npm:@supabase/supabase-js@2";

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-api-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type NumericField =
  | "pv_w"
  | "pv_v"
  | "pv_today_kwh"
  | "grid_w"
  | "grid_v"
  | "grid_hz"
  | "load_w"
  | "load_ratio_pct"
  | "battery_soc"
  | "battery_v"
  | "battery_a"
  | "battery_temp"
  | "inverter_temp";

type NumericRule = {
  min: number;
  max: number;
  integer?: boolean;
  nullable?: boolean;
  fallback: number | null;
};

const FIELD_ALIASES: Record<NumericField, string[]> = {
  pv_w: ["pv_w", "pv_power_w"],
  pv_v: ["pv_v", "pv_voltage_v"],
  pv_today_kwh: ["pv_today_kwh"],
  grid_w: ["grid_w", "grid_power_w"],
  grid_v: ["grid_v", "grid_voltage_v"],
  grid_hz: ["grid_hz", "grid_frequency_hz"],
  load_w: ["load_w", "load_power_w"],
  load_ratio_pct: ["load_ratio_pct", "load_percent"],
  battery_soc: ["battery_soc", "battery_soc_pct"],
  battery_v: ["battery_v", "battery_voltage_v"],
  battery_a: ["battery_a", "battery_current_a"],
  battery_temp: ["battery_temp"],
  inverter_temp: ["inverter_temp", "inverter_temp_c"],
};

const NUMERIC_RULES: Record<NumericField, NumericRule> = {
  pv_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  pv_v: { min: 0, max: 500, fallback: 0 },
  pv_today_kwh: { min: 0, max: 1000, nullable: true, fallback: null },
  grid_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  grid_v: { min: 0, max: 300, fallback: 0 },
  grid_hz: { min: 0, max: 65, fallback: 0 },
  load_w: { min: 0, max: 20000, integer: true, fallback: 0 },
  load_ratio_pct: { min: 0, max: 150, fallback: 0 },
  battery_soc: { min: 0, max: 100, fallback: 0 },
  battery_v: { min: 0, max: 40, fallback: 0 },
  battery_a: { min: -200, max: 200, fallback: 0 },
  battery_temp: { min: -40, max: 150, nullable: true, fallback: null },
  inverter_temp: { min: -40, max: 150, nullable: true, fallback: null },
};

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
  battery_temp: number | null;
  inverter_temp: number | null;
  work_mode: string | null;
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
  const pickInput = (names: string[]): unknown => {
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(input, name) && input[name] !== undefined) {
        return input[name];
      }
    }
    return undefined;
  };

  const recordedAt = parseRecordedAt(input.recorded_at, errors);
  const metrics = {} as Record<NumericField, number | null>;
  for (const field of Object.keys(NUMERIC_RULES) as NumericField[]) {
    metrics[field] = parseNumeric(
      pickInput(FIELD_ALIASES[field]),
      field,
      errors,
    );
  }

  const deviceSn =
    parseOptionalText(pickInput(["device_sn"]), "device_sn", 64, errors) ??
    "96322406103660";
  const source = parseOptionalText(input.source, "source", 64, errors) ?? "tumcapp_cloud";
  const workMode = parseOptionalText(
    pickInput(["work_mode", "inverter_mode"]),
    "work_mode",
    32,
    errors,
  );

  if (errors.length > 0) {
    return respond(
      { ok: false, error: "validation_error", details: errors },
      400,
    );
  }

  const row: TelemetryRow = {
    recorded_at: recordedAt,
    device_sn: deviceSn,
    source,
    pv_w: metrics.pv_w ?? 0,
    pv_v: metrics.pv_v ?? 0,
    pv_today_kwh: metrics.pv_today_kwh,
    grid_w: metrics.grid_w ?? 0,
    grid_v: metrics.grid_v ?? 0,
    grid_hz: metrics.grid_hz ?? 0,
    load_w: metrics.load_w ?? 0,
    load_ratio_pct: metrics.load_ratio_pct ?? 0,
    battery_soc: metrics.battery_soc ?? 0,
    battery_v: metrics.battery_v ?? 0,
    battery_a: metrics.battery_a ?? 0,
    battery_temp: metrics.battery_temp,
    inverter_temp: metrics.inverter_temp,
    work_mode: workMode,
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
