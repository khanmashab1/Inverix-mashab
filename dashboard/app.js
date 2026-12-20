(() => {
  "use strict";

  const config = Object.assign(
    {
      supabaseUrl: "",
      supabaseKey: "",
      syncUrl: "",
      liveMaxAgeMinutes: 12,
      staleMaxAgeMinutes: 30,
      recentRows: 10,
      refreshIntervalMs: 45000,
      maxHistoryRows: 6000,
      syncCooldownSeconds: 30,
      batteryCapacityAh: 100,
      timeZone: "Asia/Karachi",
      defaultTimeframe: "24h",
    },
    window.INVERTER_DASHBOARD_CONFIG || {},
  );

  const TELEMETRY_COLUMNS = [
    "id",
    "recorded_at",
    "device_sn",
    "pv_w",
    "pv_v",
    "pv_today_kwh",
    "grid_w",
    "grid_v",
    "grid_hz",
    "load_w",
    "load_ratio_pct",
    "battery_soc",
    "battery_v",
    "battery_a",
    "charging_current",
    "battery_charging_power",
    "battery_temp",
    "inverter_temp",
    "work_mode",
    "fault1",
    "warning",
    "source",
    "created_at",
  ].join(",");
  const LATEST_COLUMNS = `${TELEMETRY_COLUMNS},charger_priority_code,charger_priority_fetched_at,age_minutes,connection_status,is_active`;

  const TIMEFRAMES = {
    live: {
      label: "Live",
      title: "Last 60 minutes",
      chartLabel: "Last 60 Minutes",
      windowMs: 3600000,
      subtitle: "Rolling 60-minute window",
    },
    "24h": {
      label: "24h",
      title: "Rolling 24-hour window",
      chartLabel: "Last 24 Hours",
      windowMs: 24 * 3600000,
      subtitle: "Rolling 24-hour window",
    },
    "7d": {
      label: "7d",
      title: "Rolling 7-day window",
      chartLabel: "Last 7 Days",
      windowMs: 7 * 24 * 3600000,
      subtitle: "Rolling 7-day window",
    },
    "30d": {
      label: "30d",
      title: "Rolling 30-day window",
      chartLabel: "Last 30 Days",
      windowMs: 30 * 24 * 3600000,
      subtitle: "Rolling 30-day window",
    },
  };

  const MODE_INFO = {
    L: { name: "Grid Mode", description: "Line" },
    B: { name: "Battery Mode", description: "Supplying Load" },
    S: { name: "Standby Mode", description: "Standby" },
    F: { name: "Fault Mode", description: "Check Inverter" },
    C: { name: "Charge Mode", description: "Charging Battery" },
  };

  const SOURCE_LABELS = {
    tumcapp_cloud: "Tumcapp cloud",
    demo: "Demo generator",
  };

  const INVERTER_CODE_MEANINGS = {
    "01": "Fan locked / fan fault",
    "02": "Over-temperature or NTC sensor issue",
    "03": "Battery voltage too high",
    "04": "Battery voltage too low",
    "05": "Output short-circuit / internal converter over-temp fault",
    "06": "Output voltage too high",
    "07": "Overload time out",
  };

  const INVERTER_CODE_CHECKS = {
    "01": "Inspect the cooling fan and airflow; service the fan if it is locked.",
    "02": "Check ventilation and the NTC sensor; let the inverter cool before restarting.",
    "03": "Stop charging and confirm battery voltage and charge settings.",
    "04": "Reduce load and recharge the battery; check battery and BMS settings.",
    "05": "Verify the inverter LCD and i.Solar Log before restarting.",
    "06": "Disconnect sensitive loads and have the output stage inspected.",
    "07": "Reduce load, let the inverter cool, and investigate recurring overloads.",
  };

  const INVERTER_WARNING_MEANINGS = {
    "05": "Utility grid voltage dropped or disconnected. The inverter switched to battery/solar backup normally.",
  };

  const INVERTER_WARNING_CHECKS = {
    "05": "No inverter fault. Confirm grid supply status if power is out longer than usual.",
  };

  const HISTORY_ALERT_FILTER_LABELS = {
    all: "",
    warnings: "Warnings & Faults",
    critical: "Critical Only",
  };

  const REALTIME_VIEW = {
    connected: {
      pill: "Realtime: Connected",
      title: "Supabase Realtime is connected",
    },
    connecting: {
      pill: "Realtime: Connecting",
      title: "Connecting to Supabase Realtime",
    },
    reconnecting: {
      pill: "Realtime: Reconnecting",
      title: "Realtime is reconnecting while polling continues",
    },
    disconnected: {
      pill: "Realtime: Disconnected",
      title: "Realtime is disconnected; polling fallback stays active",
    },
  };

  const THEME_META = {
    dark: { name: "Dark Telemetry", themeColor: "#060e1b" },
    indigo: { name: "Slate Indigo", themeColor: "#080b1e" },
    emerald: { name: "Emerald Grid", themeColor: "#04110d" },
    light: { name: "Light Daylight", themeColor: "#e9f0f8" },
    "isometric-house": { name: "Isometric House", themeColor: "#07101f" },
    "blueprint-scada": { name: "Blueprint SCADA", themeColor: "#091526" },
    "minimal-glass": { name: "Minimal Glass", themeColor: "#0f172a" },
  };

  const DEFAULT_SETTINGS = {
    batteryCapacityAh: Math.max(10, Number(config.batteryCapacityAh) || 100),
    notificationsEnabled: false,
    reduceMotion: false,
  };

  const STORAGE_THEME = "inverter.theme";
  const STORAGE_SETTINGS = "inverter.settings";

  const HTML_ESCAPES = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };

  const TZ = config.timeZone || "Asia/Karachi";

  function makeDateTimeFormat(options, locale = "en-US") {
    try {
      return new Intl.DateTimeFormat(locale, { timeZone: TZ, ...options });
    } catch (_) {
      return new Intl.DateTimeFormat(locale, options);
    }
  }

  const snapshotTimeFormatter = makeDateTimeFormat({
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const badgeTimeFormatter = makeDateTimeFormat({
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const pktTimeOnlyFormatter = makeDateTimeFormat({
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const fullTimeFormatter = makeDateTimeFormat({
    dateStyle: "full",
    timeStyle: "long",
  });
  const tooltipTimeFormatter = makeDateTimeFormat({
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const axisTimeFormatter = makeDateTimeFormat({
    hour: "2-digit",
    minute: "2-digit",
  });
  const axisDateFormatter = makeDateTimeFormat({
    month: "short",
    day: "numeric",
  });
  const tableTimeFormatter = makeDateTimeFormat({
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const tableDateFormatter = makeDateTimeFormat({
    month: "short",
    day: "numeric",
  });
  const weekdayFormatter = makeDateTimeFormat({ weekday: "short" });
  const numberFormatters = new Map();

  function makeStore() {
    return { rows: [], ids: new Set(), times: new Set() };
  }

  const state = {
    supabase: null,
    channel: null,
    chart: null,
    chartsAvailable: false,
    latest: null,
    latestAge: null,
    timeframe: TIMEFRAMES[config.defaultTimeframe] ? config.defaultTimeframe : "24h",
    history: makeStore(),
    recent: makeStore(),
    realtimeStatus: "connecting",
    refreshInFlight: false,
    refreshQueued: false,
    manualQueued: false,
    historyRequestId: 0,
    highlightId: null,
    highlightTimer: null,
    syncInFlight: false,
    syncCooldownUntil: 0,
    syncTimer: null,
    theme: "dark",
    settings: { ...DEFAULT_SETTINGS },
    alerts: [],
    lastNotifiedSignature: "",
    view: "dashboard",
    historyPage: 1,
    historyPageSize: 20,
    historyTotal: 0,
    historyRows: [],
    historyAlertFilter: "all",
    todayAlertCount: 0,
    todayAlertCountRequestId: 0,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  const els = {
    statusBadge: byId("status-badge"),
    statusLabel: byId("status-label"),
    realtimePill: byId("realtime-pill"),
    realtimeText: byId("realtime-text"),
    agePill: byId("age-pill"),
    ageText: byId("age-text"),
    modePill: byId("mode-pill"),
    modeCode: byId("mode-code"),
    modeName: byId("mode-name"),
    syncButton: byId("sync-button"),
    syncLabel: byId("sync-label"),
    timeframeControl: byId("timeframe-control"),
    themeButton: byId("theme-button"),
    notificationsButton: byId("notifications-button"),
    notificationCount: byId("notification-count"),
    settingsButton: byId("settings-button"),
    faultBanner: byId("fault-banner"),
    faultTitle: byId("fault-title"),
    faultDetail: byId("fault-detail"),
    faultCodes: byId("fault-codes"),
    errorBanner: byId("error-banner"),
    errorMessage: byId("error-message"),
    errorRetry: byId("error-retry"),
    flowSource: byId("flow-source"),
    flowUpdated: byId("flow-updated"),
    historyChart: byId("history-chart"),
    historyEmpty: byId("history-empty"),
    historyWindow: byId("history-window"),
    historySubtitle: byId("history-subtitle"),
    historyRange: byId("history-range"),
    historyPoints: byId("history-points"),
    tableCount: byId("table-count"),
    historyWarningShortcut: byId("history-warning-shortcut"),
    historyWarningCount: byId("history-warning-count"),
    readingsBody: byId("readings-body"),
    footerUpdated: byId("footer-updated"),
    themePopover: byId("theme-popover"),
    themeOptions: byId("theme-options"),
    notificationsPopover: byId("notifications-popover"),
    notificationsList: byId("notifications-list"),
    notificationsEmpty: byId("notifications-empty"),
    notificationsClose: byId("notifications-close"),
    settingsDialog: byId("settings-dialog"),
    settingsForm: byId("settings-form"),
    settingsTheme: byId("settings-theme"),
    settingsBatteryCapacity: byId("settings-battery-capacity"),
    settingsNotifications: byId("settings-notifications"),
    settingsReduceMotion: byId("settings-reduce-motion"),
    settingsSyncUrl: byId("settings-sync-url"),
    settingsClose: byId("settings-close"),
    settingsCancel: byId("settings-cancel"),
    settingsReset: byId("settings-reset"),
    toastRegion: byId("toast-region"),
  };

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
  }

  function setText(element, text) {
    if (element && element.textContent !== text) element.textContent = text;
  }

  function toNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function formatNumber(value, digits = 0) {
    const parsed = toNumber(value);
    if (parsed === null) return "\u2014";
    if (!numberFormatters.has(digits)) {
      numberFormatters.set(
        digits,
        new Intl.NumberFormat("en-US", {
          minimumFractionDigits: digits,
          maximumFractionDigits: digits,
        }),
      );
    }
    return numberFormatters.get(digits).format(parsed);
  }

  function formatWithUnit(value, digits, unit) {
    const parsed = toNumber(value);
    return parsed === null ? "\u2014" : `${formatNumber(parsed, digits)} ${unit}`;
  }

  function formatPercent(value, digits = 1) {
    const parsed = toNumber(value);
    return parsed === null ? "\u2014" : `${formatNumber(parsed, digits)}%`;
  }

  function formatKwh(value) {
    const parsed = toNumber(value);
    return parsed === null ? "\u2014" : `${formatNumber(parsed, 2)} kWh`;
  }

  function cssVar(name, fallback = "") {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name);
    return value ? value.trim() : fallback;
  }

  function hexToRgba(value, alpha) {
    const text = String(value || "").trim();
    const match = /^#([0-9a-f]{6})$/i.exec(text);
    if (!match) return `rgba(100, 116, 139, ${alpha})`;
    const hex = match[1];
    const red = parseInt(hex.slice(0, 2), 16);
    const green = parseInt(hex.slice(2, 4), 16);
    const blue = parseInt(hex.slice(4, 6), 16);
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
  }

  function chartAreaFill(context) {
    const chart = context.chart;
    const { ctx, chartArea } = chart;
    if (!chartArea) return "transparent";
    const base = context.dataset.borderColor || "#3b82f6";
    const gradient = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
    gradient.addColorStop(0, hexToRgba(base, 0.26));
    gradient.addColorStop(0.48, hexToRgba(base, 0.09));
    gradient.addColorStop(1, hexToRgba(base, 0));
    return gradient;
  }

  function normalizeReading(row) {
    if (!row || typeof row !== "object") return null;
    const time = new Date(row.recorded_at).getTime();
    if (!Number.isFinite(time)) return null;
    return { ...row, _time: time };
  }

  function readingId(reading) {
    return reading && reading.id !== null && reading.id !== undefined
      ? String(reading.id)
      : null;
  }

  function rebuildStore(store) {
    store.ids = new Set();
    store.times = new Set();
    for (const reading of store.rows) {
      const id = readingId(reading);
      if (id !== null) store.ids.add(id);
      store.times.add(reading._time);
    }
  }

  function pruneStore(store, cutoffMs, maxRows) {
    let next = store.rows.filter((reading) => reading._time >= cutoffMs);
    const limit = Math.max(1, Number(maxRows) || 6000);
    if (next.length > limit) next = next.slice(-limit);
    if (next.length !== store.rows.length) {
      store.rows = next;
      rebuildStore(store);
    }
  }

  function addToStore(store, incoming, cutoffMs, maxRows) {
    const reading = normalizeReading(incoming);
    if (!reading) return null;
    if (reading._time < cutoffMs) return null;
    const id = readingId(reading);
    if (id !== null && store.ids.has(id)) return null;
    if (store.times.has(reading._time)) return null;
    if (id !== null) store.ids.add(id);
    store.times.add(reading._time);
    store.rows.push(reading);
    store.rows.sort(
      (left, right) =>
        left._time - right._time || Number(left.id || 0) - Number(right.id || 0),
    );
    pruneStore(store, cutoffMs, maxRows);
    return reading;
  }

  function replaceStore(store, rows, cutoffMs, maxRows) {
    const prepared = [];
    const ids = new Set();
    const times = new Set();
    for (const raw of rows || []) {
      const reading = normalizeReading(raw);
      if (!reading) continue;
      if (reading._time < cutoffMs) continue;
      const id = readingId(reading);
      if (id !== null && ids.has(id)) continue;
      if (times.has(reading._time)) continue;
      if (id !== null) ids.add(id);
      times.add(reading._time);
      prepared.push(reading);
    }
    prepared.sort(
      (left, right) =>
        left._time - right._time || Number(left.id || 0) - Number(right.id || 0),
    );
    const limit = Math.max(1, Number(maxRows) || 6000);
    store.rows = prepared.length > limit ? prepared.slice(-limit) : prepared;
    rebuildStore(store);
  }

  function computeAgeMinutes() {
    if (!state.latest) return null;
    if (state.latestAge && Number.isFinite(state.latestAge.baseMinutes)) {
      const elapsed = Math.max(0, Date.now() - state.latestAge.at) / 60000;
      return state.latestAge.baseMinutes + elapsed;
    }
    return (Date.now() - state.latest._time) / 60000;
  }

  function formatBadgeAge(ageMinutes) {
    if (ageMinutes < 1) return "0m ago";
    return `${Math.floor(ageMinutes)}m ago`;
  }

  function getStatus() {
    if (!state.latest) {
      return {
        key: "offline",
        connectionStatus: "offline",
        label: "OFFLINE",
        ageMinutes: null,
      };
    }
    const ageMinutes = computeAgeMinutes();
    if (ageMinutes < -2) {
      return {
        key: "offline",
        connectionStatus: "offline",
        label: "OFFLINE \u00b7 clock skew",
        ageMinutes,
        future: true,
      };
    }
    if (ageMinutes <= Number(config.liveMaxAgeMinutes)) {
      return {
        key: "live",
        connectionStatus: "active",
        label: "LIVE \u00b7 Active",
        ageMinutes,
      };
    }
    if (ageMinutes <= Number(config.staleMaxAgeMinutes)) {
      return {
        key: "stale",
        connectionStatus: "stale",
        label: `DELAYED \u00b7 ${formatBadgeAge(ageMinutes)}`,
        ageMinutes,
      };
    }
    return {
      key: "offline",
      connectionStatus: "offline",
      label: `OFFLINE \u00b7 ${formatBadgeAge(ageMinutes)}`,
      ageMinutes,
    };
  }

  function formatRelativeAge(ageMinutes) {
    if (ageMinutes === null) return "Waiting for first poll";
    if (ageMinutes < -2) {
      return `In ${Math.ceil(Math.abs(ageMinutes))} min`;
    }
    if (ageMinutes < 1) return "Updated just now";
    if (ageMinutes < 60) return `Updated ${Math.floor(ageMinutes)} min ago`;
    const hours = Math.floor(ageMinutes / 60);
    if (hours < 24) {
      const minutes = Math.floor(ageMinutes % 60);
      return minutes > 0
        ? `Updated ${hours}h ${minutes}m ago`
        : `Updated ${hours}h ago`;
    }
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return remainingHours > 0
      ? `Updated ${days}d ${remainingHours}h ago`
      : `Updated ${days}d ago`;
  }

  function formatExactAgeSeconds(ageMinutes) {
    if (ageMinutes === null) return "waiting";
    if (ageMinutes < -2) {
      return `in ${Math.ceil(Math.abs(ageMinutes))}m`;
    }
    const totalSeconds = Math.max(0, Math.floor(ageMinutes * 60));
    if (totalSeconds < 60) return `${totalSeconds}s ago`;
    const totalMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s ago`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 24) return `${hours}h ${minutes}m ago`;
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return remainingHours > 0 ? `${days}d ${remainingHours}h ago` : `${days}d ago`;
  }

  function formatSyncAge(ageMinutes, date) {
    if (ageMinutes === null || !date || !Number.isFinite(date.getTime())) {
      return "Sync: Waiting for data";
    }
    return `Sync: ${pktTimeOnlyFormatter.format(date)} PKT (${formatExactAgeSeconds(ageMinutes)})`;
  }

  function describeBatteryCurrent(value) {
    const current = toNumber(value);
    if (current === null) {
      return { label: "Current", text: "\u2014", className: "is-idle", flow: "idle" };
    }
    if (current > 0.05) {
      return {
        label: "Charging",
        text: `+${formatNumber(current, 1)} A`,
        className: "is-charging",
        flow: "charging",
      };
    }
    if (current < -0.05) {
      return {
        label: "Discharging",
        text: `-${formatNumber(Math.abs(current), 1)} A`,
        className: "is-discharging",
        flow: "discharging",
      };
    }
    return { label: "Idle", text: "0.0 A", className: "is-idle", flow: "idle" };
  }

  const CHARGER_PRIORITY_LABELS = {
    "0": "Utility First",
    "1": "Solar First",
    "2": "Solar + Utility",
    "3": "Only Solar",
  };

  function activeChargerPriorityCode(latest) {
    const raw = latest?.charger_priority_code;
    if (raw === null || raw === undefined) return "";
    return String(raw).trim().split(/\s+/)[0].toUpperCase();
  }

  function isBatteryCharging(latest) {
    if (!latest) return false;
    const chargingPower = toNumber(latest.battery_charging_power);
    const chargingCurrent = toNumber(latest.charging_current);
    if (chargingPower !== null && chargingCurrent !== null) {
      return chargingPower > 0 || chargingCurrent > 0;
    }
    const netCurrent = toNumber(latest.battery_a);
    return netCurrent !== null && netCurrent > 0.05;
  }

  function describeChargingSource(latest) {
    if (!isBatteryCharging(latest)) return null;
    const pv = toNumber(latest.pv_w) ?? 0;
    const grid = toNumber(latest.grid_w) ?? 0;
    const load = toNumber(latest.load_w) ?? 0;
    const priorityCode = activeChargerPriorityCode(latest);
    const priorityRaw =
      latest.charger_priority_code === null || latest.charger_priority_code === undefined
        ? ""
        : String(latest.charger_priority_code).trim();
    const onlySolarPriority =
      priorityCode === "3" || /only\s*solar|solar\s*only/i.test(priorityRaw);
    const key =
      onlySolarPriority || (pv > 0 && grid <= load + 50)
        ? "solar"
        : pv <= 10 && grid > 0
          ? "grid"
          : "hybrid";
    const labels = {
      solar: "Solar Only",
      grid: "Grid Only",
      hybrid: "Solar + Grid",
    };
    const priorityLabel = onlySolarPriority
      ? "Only Solar"
      : CHARGER_PRIORITY_LABELS[priorityCode] || "";
    const prioritySummary = priorityLabel
      ? `Charger priority: ${priorityLabel}${priorityCode ? ` (PC ${priorityCode})` : ""}.`
      : "Charger priority unavailable; derived from live PV, grid, and load.";
    return {
      key,
      text: `Source: ${labels[key]}`,
      title: `Battery charging source from live telemetry. ${prioritySummary}`,
    };
  }

  function describeTemperature(value) {
    const temperature = toNumber(value);
    if (temperature === null) {
      return { label: "No sensor", className: "" };
    }
    if (temperature >= 70) return { label: "Hot", className: "is-danger" };
    if (temperature >= 55) return { label: "Warm", className: "is-warn" };
    return { label: "Normal", className: "is-good" };
  }

  function pktDayStartMs(nowMs = Date.now()) {
    const shifted = new Date(nowMs + 5 * 3600000);
    return (
      Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) -
      5 * 3600000
    );
  }

  function formatDurationHours(hours) {
    if (!Number.isFinite(hours) || hours <= 0) return "\u2014";
    if (hours > 99) return "&gt; 99h";
    const totalMinutes = Math.round(hours * 60);
    const wholeHours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${wholeHours}h ${minutes}m` : `${wholeHours}h`;
  }

  function integrateEnergyKwh(rows, field, startMs, endMs) {
    let totalWh = 0;
    let intervals = 0;
    for (let index = 1; index < rows.length; index += 1) {
      const previous = rows[index - 1];
      const current = rows[index];
      if (current._time <= startMs || previous._time >= endMs) continue;
      const intervalStart = Math.max(previous._time, startMs);
      const intervalEnd = Math.min(current._time, endMs);
      if (intervalEnd <= intervalStart) continue;
      const gapMinutes = (intervalEnd - intervalStart) / 60000;
      if (gapMinutes > 45) continue;
      const left = toNumber(previous[field]) ?? 0;
      const right = toNumber(current[field]) ?? 0;
      const averageWatts = (left + right) / 2;
      totalWh += averageWatts * (gapMinutes / 60);
      intervals += 1;
    }
    return intervals > 0 ? totalWh / 1000 : null;
  }

  function resolvePvTodayKwh(latest, rows, now = Date.now()) {
    const reported = latest ? toNumber(latest.pv_today_kwh) : null;
    if (reported !== null) return reported;
    return rows.length
      ? integrateEnergyKwh(rows, "pv_w", pktDayStartMs(now), now)
      : null;
  }

  function isFaultMode(latest) {
    if (!latest || latest.work_mode === null || latest.work_mode === undefined) {
      return false;
    }
    return String(latest.work_mode).trim().toUpperCase() === "F";
  }

  function estimateRemainingTime(latest) {
    if (!latest) return "\u2014";
    const current = toNumber(latest.battery_a);
    const soc = toNumber(latest.battery_soc);
    const voltage = toNumber(latest.battery_v) || 24;
    const capacityAh = Math.max(
      10,
      Number(state.settings.batteryCapacityAh) || DEFAULT_SETTINGS.batteryCapacityAh,
    );
    if (current !== null && current > 0.1) return "Charging";
    if (soc !== null && soc >= 99.5 && (current === null || Math.abs(current) < 0.1)) {
      return "Full";
    }
    let dischargeWatts = 0;
    if (current !== null && current < -0.1) {
      dischargeWatts = Math.abs(current) * voltage;
    } else {
      const pv = toNumber(latest.pv_w) ?? 0;
      const grid = toNumber(latest.grid_w) ?? 0;
      const load = toNumber(latest.load_w) ?? 0;
      dischargeWatts = Math.max(0, load - pv - grid);
    }
    if (dischargeWatts <= 1 || soc === null) return "\u2014";
    const usableWh = capacityAh * 24 * (soc / 100);
    const hours = usableWh / dischargeWatts;
    const text = formatDurationHours(hours);
    return text === "\u2014" ? text : text.replace("&gt;", ">");
  }

  function estimateEfficiency(latest) {
    if (!latest) return "\u2014";
    const pv = toNumber(latest.pv_w) ?? 0;
    const grid = toNumber(latest.grid_w) ?? 0;
    const load = toNumber(latest.load_w) ?? 0;
    const current = toNumber(latest.battery_a);
    const voltage = toNumber(latest.battery_v) || 24;
    const batteryDischarge =
      current !== null && current < 0 ? Math.abs(current) * voltage : 0;
    const supply = pv + grid + batteryDischarge;
    if (supply <= 1) return "\u2014";
    const efficiency = Math.max(0, Math.min(100, (load / supply) * 100));
    return `${formatNumber(efficiency, 0)}%`;
  }

  function renderHeaderStatus() {
    const status = getStatus();
    const latestDate = state.latest ? new Date(state.latest.recorded_at) : null;
    const exactTimestamp =
      latestDate && Number.isFinite(latestDate.getTime())
        ? `${badgeTimeFormatter.format(latestDate)} PKT`
        : "";

    els.statusBadge.className = `status-badge status-${status.key}`;
    els.statusBadge.dataset.connectionStatus = status.connectionStatus;
    setText(els.statusLabel, status.label);
    els.statusBadge.title = exactTimestamp
      ? status.future
        ? `Latest snapshot is timestamped in the future: ${exactTimestamp}. Check the device or dashboard clock.`
        : `Latest snapshot: ${exactTimestamp}`
      : "No snapshot received yet";
    els.statusBadge.setAttribute(
      "aria-label",
      `Telemetry status: ${status.label}${
        exactTimestamp ? `, latest snapshot ${exactTimestamp}` : ""
      }`,
    );

    if (state.latest) {
      const date = latestDate;
      setText(els.ageText, formatSyncAge(status.ageMinutes, date));
      els.agePill.title = `Latest cloud snapshot: ${exactTimestamp}`;
      const rawSource = state.latest.source ? String(state.latest.source) : "";
      setText(
        els.flowSource,
        SOURCE_LABELS[rawSource] || rawSource || "Cloud telemetry",
      );
      els.flowSource.title = rawSource;
      setText(els.flowUpdated, `Updated ${formatExactAgeSeconds(status.ageMinutes)}`);
      setText(
        els.footerUpdated,
        `Last snapshot: ${badgeTimeFormatter.format(date)} PKT`,
      );
    } else {
      setText(els.ageText, "Sync: Waiting for data");
      els.agePill.title = "No snapshot received yet";
      setText(els.flowSource, "Cloud telemetry");
      setText(els.flowUpdated, "No snapshot yet");
      setText(els.footerUpdated, "Waiting for telemetry");
    }

    const rawMode =
      state.latest &&
      state.latest.work_mode !== null &&
      state.latest.work_mode !== undefined
        ? String(state.latest.work_mode).trim().toUpperCase()
        : "";
    const info =
      MODE_INFO[rawMode] ||
      (rawMode
        ? { name: `Mode ${rawMode}`, description: "Reported by the inverter" }
        : { name: "No telemetry", description: "Waiting for telemetry" });
    setText(els.modeCode, rawMode ? rawMode.slice(0, 2) : "\u2014");
    els.modeCode.dataset.mode = rawMode;
    setText(
      els.modeName,
      state.latest ? `${info.name} (${info.description})` : "No telemetry",
    );
    els.modePill.title = state.latest
      ? `Work Mode: ${info.name} (${info.description})`
      : info.description;
  }

  function renderFlow(latest) {
    const pvPower = toNumber(latest?.pv_w) ?? 0;
    const gridPower = toNumber(latest?.grid_w) ?? 0;
    const loadPower = toNumber(latest?.load_w) ?? 0;
    const batteryCurrent = toNumber(latest?.battery_a);
    const batteryVoltage = toNumber(latest?.battery_v);
    const batterySoc = toNumber(latest?.battery_soc);
    const batteryCurrentInfo = describeBatteryCurrent(batteryCurrent);
    const loadPercent = toNumber(latest?.load_ratio_pct);
    const temperature = toNumber(latest?.inverter_temp);
    const tempInfo = describeTemperature(temperature);
    const rows = state.recent.rows;
    const pvToday = resolvePvTodayKwh(latest, rows);
    const peakLoad = rows.length
      ? Math.max(...rows.map((row) => toNumber(row.load_w) ?? 0))
      : null;
    const gridState =
      gridPower > 5 || (toNumber(latest?.grid_v) ?? 0) > 180
        ? "Active"
        : "Standby";
    const fanState =
      temperature === null
        ? "\u2014"
        : temperature >= 45 || loadPower >= 2000
          ? "Active"
          : "Idle";

    const batteryWatts =
      latest && batteryVoltage !== null && batteryCurrent !== null
        ? Math.round(Math.abs(batteryVoltage * batteryCurrent))
        : null;
    const batteryWattsText =
      batteryWatts === null
        ? "\u2014"
        : batteryCurrentInfo.flow === "charging"
          ? `+${formatNumber(batteryWatts, 0)} W`
          : batteryCurrentInfo.flow === "discharging"
            ? `-${formatNumber(batteryWatts, 0)} W`
            : "0 W";
    const flowBatteryLabel =
      batteryWatts === null
        ? "0 W"
        : batteryCurrentInfo.flow === "charging"
          ? `\u2193 ${formatNumber(batteryWatts, 0)} W`
          : batteryCurrentInfo.flow === "discharging"
            ? `\u2191 ${formatNumber(batteryWatts, 0)} W`
            : "0 W";

    const bindings = {
      pvPower: pvPower > 0 || latest ? formatNumber(pvPower, 0) : "\u2014",
      pvVoltage: latest ? formatNumber(latest.pv_v, 1) : "\u2014",
      pvToday: pvToday === null ? "\u2014" : formatNumber(pvToday, 2),
      gridPower: latest ? formatNumber(gridPower, 0) : "\u2014",
      gridVoltage: latest ? formatNumber(latest.grid_v, 1) : "\u2014",
      gridFrequency: latest ? formatNumber(latest.grid_hz, 1) : "\u2014",
      gridState,
      batterySoc: latest ? formatNumber(batterySoc, 1) : "\u2014",
      batteryVoltage: latest ? formatNumber(batteryVoltage, 1) : "\u2014",
      batteryCurrent: batteryCurrentInfo.text,
      batteryWatts: batteryWattsText,
      batteryFlow: batteryCurrentInfo.flow === "charging"
        ? "Charging"
        : batteryCurrentInfo.flow === "discharging"
          ? "Discharging"
          : "Idle",
      batteryRemaining: estimateRemainingTime(latest),
      loadPower: latest ? formatNumber(loadPower, 0) : "\u2014",
      loadPercent: formatPercent(loadPercent, 1),
      loadPeak: peakLoad === null ? "\u2014" : `${formatNumber(peakLoad / 1000, 2)} kW`,
      inverterTemp: latest ? formatNumber(temperature, 1) : "\u2014",
      inverterThermal: tempInfo.label,
      inverterEfficiency: estimateEfficiency(latest),
      fanState,
      flowPvLabel: `${latest ? formatNumber(pvPower, 0) : "\u2014"} W \u2192`,
      flowGridLabel: `${latest ? formatNumber(gridPower, 0) : "\u2014"} W \u2192`,
      flowBatteryLabel,
      flowLoadLabel: `\u2192 ${latest ? formatNumber(loadPower, 0) : "\u2014"} W`,
    };

    document.querySelectorAll("[data-bind]").forEach((node) => {
      const key = node.getAttribute("data-bind");
      if (key in bindings) setText(node, bindings[key]);
    });

    const activeFlows = {
      pv: latest && pvPower > 5,
      grid: latest && gridPower > 5,
      load: latest && loadPower > 5,
      "battery-charge": latest && batteryCurrent !== null && batteryCurrent > 0.05,
      "battery-discharge": latest && batteryCurrent !== null && batteryCurrent < -0.05,
    };
    document.querySelectorAll("[data-flow]").forEach((path) => {
      const key = path.getAttribute("data-flow");
      path.classList.toggle("is-active", Boolean(activeFlows[key]));
    });

    const lineActive = {
      pv: Boolean(activeFlows.pv),
      grid: Boolean(activeFlows.grid),
      load: Boolean(activeFlows.load),
      battery: Boolean(activeFlows["battery-charge"] || activeFlows["battery-discharge"]),
    };
    document.querySelectorAll("[data-line]").forEach((line) => {
      const key = line.getAttribute("data-line");
      const active = Boolean(lineActive[key]);
      line.classList.toggle("is-active", active);
      line.classList.toggle("is-idle", !active);
      if (key === "battery") {
        const prefix = line.closest(".flow-svg-mobile")
          ? "m-"
          : line.closest(".flow-svg-isometric")
            ? "iso-"
            : line.closest(".flow-svg-scada")
              ? "scada-"
              : "";
        if (activeFlows["battery-charge"]) {
          line.setAttribute("marker-end", `url(#${prefix}arrow-battery)`);
          line.removeAttribute("marker-start");
        } else if (activeFlows["battery-discharge"]) {
          line.setAttribute("marker-start", `url(#${prefix}arrow-battery-rev)`);
          line.removeAttribute("marker-end");
        } else {
          line.removeAttribute("marker-end");
          line.removeAttribute("marker-start");
        }
      }
    });
    document.querySelectorAll("[data-pill]").forEach((pill) => {
      const key = pill.getAttribute("data-pill");
      const active = Boolean(lineActive[key]);
      pill.classList.toggle("is-active", active);
      pill.classList.toggle("is-idle", !active);
    });

    const socClamped =
      batterySoc === null ? 0 : Math.max(0, Math.min(100, batterySoc));
    document.querySelectorAll("[data-battery-ring]").forEach((ring) => {
      ring.style.strokeDashoffset = String(100 - socClamped);
      ring.style.opacity = batterySoc === null ? "0.2" : "1";
      ring.classList.toggle("is-low", batterySoc !== null && batterySoc < 20);
    });

    const activeNodes = {
      "kpi-pv": Boolean(latest && pvPower > 5),
      "kpi-grid": Boolean(latest && gridPower > 5),
      "kpi-battery": Boolean(
        latest &&
          (batteryCurrentInfo.flow !== "idle" || (batterySoc !== null && batterySoc > 0)),
      ),
      "kpi-inverter": Boolean(latest),
      "kpi-load": Boolean(latest && loadPower > 5),
    };
    document.querySelectorAll(".flow-node").forEach((node) => {
      const active = Boolean(activeNodes[node.getAttribute("data-node-target")]);
      node.classList.toggle("is-active", active);
      node.classList.toggle("is-idle", !active);
    });
  }

  function renderSparkline(elementId, values) {
    const element = byId(elementId);
    if (!element) return;
    const line = element.querySelector("polyline");
    if (!line) return;
    const numbers = values
      .map((value) => toNumber(value))
      .filter((value) => value !== null);
    if (numbers.length < 2) {
      line.setAttribute("points", "");
      return;
    }
    const min = Math.min(...numbers);
    const max = Math.max(...numbers);
    const range = max - min || 1;
    const points = numbers.map((value, index) => {
      const x = (index / (numbers.length - 1)) * 100;
      const y = 25 - ((value - min) / range) * 22;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    line.setAttribute("points", points.join(" "));
  }

  function renderLoadBars(rows) {
    const container = byId("load-bars");
    if (!container) return;
    const bucketCount = 12;
    const bucketMs = (24 * 3600000) / bucketCount;
    const now = Date.now();
    const buckets = Array.from({ length: bucketCount }, () => []);
    for (const row of rows) {
      const age = now - row._time;
      if (age < 0 || age > 24 * 3600000) continue;
      const index = Math.min(
        bucketCount - 1,
        Math.floor((24 * 3600000 - 1 - age) / bucketMs),
      );
      buckets[index].push(toNumber(row.load_w) ?? 0);
    }
    const averages = buckets.map((bucket) =>
      bucket.length
        ? bucket.reduce((sum, value) => sum + value, 0) / bucket.length
        : 0,
    );
    const max = Math.max(...averages, 1);
    container.innerHTML = averages
      .map((value) => {
        const height = Math.max(2, Math.round((value / max) * 28));
        const isPeak = value > 0 && value === max;
        return `<span class="${isPeak ? "is-peak" : ""}" style="height:${height}px"></span>`;
      })
      .join("");
  }

  function renderKpis() {
    const latest = state.latest;
    const rows = state.recent.rows;
    const dayStart = pktDayStartMs();
    const now = Date.now();

    const pvPower = toNumber(latest?.pv_w);
    const pvVoltage = toNumber(latest?.pv_v);
    const pvYield = resolvePvTodayKwh(latest, rows, now);
    const batterySoc = toNumber(latest?.battery_soc);
    const batteryVoltage = toNumber(latest?.battery_v);
    const batteryCurrent = describeBatteryCurrent(latest?.battery_a);
    const loadPower = toNumber(latest?.load_w);
    const loadPercent = toNumber(latest?.load_ratio_pct);
    const loadDaily = rows.length
      ? integrateEnergyKwh(rows, "load_w", dayStart, now)
      : null;
    const loadPeak = rows.length
      ? Math.max(...rows.map((row) => toNumber(row.load_w) ?? 0))
      : null;
    const gridPower = toNumber(latest?.grid_w);
    const gridVoltage = toNumber(latest?.grid_v);
    const gridFrequency = toNumber(latest?.grid_hz);
    const temperature = toNumber(latest?.inverter_temp);
    const tempInfo = describeTemperature(temperature);

    setText(
      byId("kpi-pv-power"),
      pvPower === null ? "\u2014" : formatNumber(pvPower, 0),
    );
    setText(byId("kpi-pv-yield"), formatKwh(pvYield));
    setText(byId("kpi-pv-voltage"), formatWithUnit(pvVoltage, 1, "V"));
    const pvBadge = byId("kpi-pv-badge");
    setText(pvBadge, latest ? (pvPower > 5 ? "Producing" : "Idle") : "No data");
    pvBadge.className = `kpi-badge ${latest && pvPower > 5 ? "is-live" : ""}`;

    setText(
      byId("kpi-battery-soc"),
      batterySoc === null ? "\u2014" : formatNumber(batterySoc, 1),
    );
    setText(byId("kpi-battery-voltage"), formatWithUnit(batteryVoltage, 1, "V"));
    setText(byId("kpi-battery-current"), batteryCurrent.text);
    setText(byId("kpi-battery-remaining"), estimateRemainingTime(latest));
    const ring = byId("battery-ring");
    const socClamped = batterySoc === null ? 0 : Math.max(0, Math.min(100, batterySoc));
    const circumference = 2 * Math.PI * 18;
    ring.style.strokeDashoffset = String(circumference * (1 - socClamped / 100));
    ring.style.stroke =
      batterySoc !== null && batterySoc < 20 ? "var(--danger)" : "var(--battery)";
    const batteryBadge = byId("kpi-battery-badge");
    setText(batteryBadge, batteryCurrent.label);
    batteryBadge.className = `kpi-badge ${
      batteryCurrent.flow === "charging"
        ? "is-good"
        : batteryCurrent.flow === "discharging"
          ? "is-warn"
          : ""
    }`;
    const chargingSource = describeChargingSource(latest);
    const chargingSourceEl = byId("battery-charging-source");
    if (chargingSourceEl) {
      if (chargingSource) {
        chargingSourceEl.hidden = false;
        chargingSourceEl.dataset.source = chargingSource.key;
        chargingSourceEl.title = chargingSource.title;
        chargingSourceEl.setAttribute("aria-label", chargingSource.text);
        setText(byId("battery-charging-source-text"), chargingSource.text);
      } else {
        chargingSourceEl.hidden = true;
        delete chargingSourceEl.dataset.source;
        chargingSourceEl.removeAttribute("title");
        chargingSourceEl.removeAttribute("aria-label");
        setText(byId("battery-charging-source-text"), "Source: \u2014");
      }
    }

    setText(
      byId("kpi-load-power"),
      loadPower === null ? "\u2014" : formatNumber(loadPower, 0),
    );
    setText(byId("kpi-load-percent"), formatPercent(loadPercent, 1));
    setText(byId("kpi-load-daily"), formatKwh(loadDaily));
    setText(
      byId("kpi-load-peak"),
      loadPeak === null ? "\u2014" : `${formatNumber(loadPeak / 1000, 2)} kW`,
    );
    const loadBadge = byId("kpi-load-badge");
    setText(loadBadge, formatPercent(loadPercent, 1));

    setText(
      byId("kpi-grid-power"),
      gridPower === null ? "\u2014" : formatNumber(gridPower, 0),
    );
    setText(byId("kpi-grid-voltage"), formatWithUnit(gridVoltage, 1, "V"));
    setText(byId("kpi-grid-frequency"), formatWithUnit(gridFrequency, 1, "Hz"));
    const solarShare =
      latest && (pvPower ?? 0) + (gridPower ?? 0) > 0.5
        ? ((pvPower ?? 0) / ((pvPower ?? 0) + (gridPower ?? 0))) * 100
        : null;
    setText(
      byId("kpi-grid-share"),
      solarShare === null ? "\u2014" : `${formatNumber(solarShare, 0)}%`,
    );
    const gridBadge = byId("kpi-grid-badge");
    setText(
      gridBadge,
      latest ? (gridPower > 5 || (gridVoltage ?? 0) > 180 ? "Active" : "Standby") : "\u2014",
    );
    gridBadge.className = `kpi-badge ${gridPower > 5 ? "is-good" : ""}`;

    setText(
      byId("kpi-inverter-temp"),
      temperature === null ? "\u2014" : formatNumber(temperature, 1),
    );
    setText(byId("kpi-inverter-efficiency"), estimateEfficiency(latest));
    const fanState =
      temperature === null
        ? "\u2014"
        : temperature >= 45 || (loadPower ?? 0) >= 2000
          ? "Active"
          : "Idle";
    setText(byId("kpi-inverter-fan"), fanState);
    setText(byId("kpi-inverter-status"), tempInfo.label);
    const thermalBadge = byId("kpi-inverter-thermal");
    setText(thermalBadge, tempInfo.label);
    thermalBadge.className = `kpi-badge ${tempInfo.className}`;

    const sparkRows = rows.slice(-20);
    renderSparkline(
      "spark-pv",
      sparkRows.map((row) => row.pv_w),
    );
    renderSparkline(
      "spark-grid",
      sparkRows.map((row) => row.grid_w),
    );
    renderLoadBars(rows);
  }

  function normalizeInverterCode(value) {
    if (value === null || value === undefined) return "";
    const text = String(value).trim();
    if (!text) return "";
    if (/^\d+$/.test(text)) {
      return text.replace(/^0+(?=\d)/, "").padStart(2, "0");
    }
    return text.toUpperCase();
  }

  function isZeroInverterCode(code) {
    return /^0+$/.test(code);
  }

  function readingWarningValues(reading) {
    let raw = reading ? reading.warning : null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      try {
        raw = JSON.parse(trimmed);
      } catch (_) {
        return [];
      }
    }
    return Array.isArray(raw) ? raw : [];
  }

  function getReadingFaultCode(reading) {
    const code = normalizeInverterCode(reading ? reading.fault1 : null);
    if (!code || isZeroInverterCode(code)) return null;
    return code;
  }

  function getReadingWarningCodes(reading) {
    const codes = [];
    const seen = new Set();
    for (const item of readingWarningValues(reading)) {
      const value =
        item && typeof item === "object" && !Array.isArray(item)
          ? item.code ?? item.value ?? item.warningCode ?? item.name
          : item;
      const code = normalizeInverterCode(value);
      if (!code || isZeroInverterCode(code) || seen.has(code)) continue;
      seen.add(code);
      codes.push(code);
    }
    return codes;
  }

  function getReadingAlertInfo(reading) {
    const faultCode = getReadingFaultCode(reading);
    const warningCodes = faultCode ? [] : getReadingWarningCodes(reading);
    const severity = faultCode
      ? "critical"
      : warningCodes.length > 0
        ? "warning"
        : "none";
    return {
      severity,
      faultCode,
      warningCodes,
      hasAlert: severity !== "none",
    };
  }

  function inverterCodeMeaning(code, kind = "fault") {
    if (kind === "warning" && INVERTER_WARNING_MEANINGS[code]) {
      return INVERTER_WARNING_MEANINGS[code];
    }
    return (
      INVERTER_CODE_MEANINGS[code] ||
      `Unknown code ${code} \u2014 check i.Solar Log / LCD.`
    );
  }

  function inverterCodeCheck(code, reading, kind = "fault") {
    if (kind === "warning" && INVERTER_WARNING_CHECKS[code]) {
      return INVERTER_WARNING_CHECKS[code];
    }
    return (
      INVERTER_CODE_CHECKS[code] ||
      "Check the inverter LCD and i.Solar Log for details."
    );
  }

  function alertPillHtml(kind, code) {
    const isFault = kind === "fault";
    const label = isFault
      ? `FAULT F${code}`
      : code === "05"
        ? "LINE FAIL"
        : `WARN ${code}`;
    return `<span class="alert-pill ${isFault ? "is-fault" : "is-warning"}">${escapeHtml(label)}</span>`;
  }

  function readingAlertPillsHtml(info) {
    const pills = [];
    if (info.faultCode) pills.push(alertPillHtml("fault", info.faultCode));
    for (const code of info.warningCodes) {
      pills.push(alertPillHtml("warning", code));
    }
    return pills.join("");
  }

  function readingRawWarningJson(reading) {
    return JSON.stringify(readingWarningValues(reading));
  }

  function readingRawFaultValue(reading) {
    const value = reading ? reading.fault1 : null;
    if (value === null || value === undefined) return "0";
    const text = String(value).trim();
    return text || "0";
  }

  function historyAlertDetailId(reading, index) {
    const source = readingId(reading);
    const safe =
      source !== null
        ? source.replace(/[^0-9A-Za-z_-]/g, "")
        : String(reading._time);
    return `history-alert-detail-${safe || "row"}-${index}`;
  }

  function historyAlertCellHtml(info, detailId) {
    if (!info.hasAlert) return '<span class="fault-none">\u2014</span>';
    return `<button type="button" class="alert-cell-button" data-alert-toggle aria-expanded="false" aria-controls="${escapeHtml(detailId)}" title="Show alert details">${readingAlertPillsHtml(info)}<svg class="icon alert-toggle-chevron" aria-hidden="true"><use href="#icon-chevron"></use></svg></button>`;
  }

  function historyAlertDetailRowHtml(reading, info, detailId) {
    const date = new Date(reading._time);
    const issues = [];
    if (info.faultCode) {
      issues.push(`<div class="alert-detail-issue is-fault">
        <span class="alert-pill is-fault">FAULT F${escapeHtml(info.faultCode)}</span>
        <div><strong>${escapeHtml(inverterCodeMeaning(info.faultCode))}</strong><span>${escapeHtml(inverterCodeCheck(info.faultCode, reading))}</span></div>
      </div>`);
    }
    for (const code of info.warningCodes) {
      const pillLabel = code === "05" ? "LINE FAIL" : `WARN ${code}`;
      const gridW = toNumber(reading.grid_w ?? reading.gridPowerInputActiveTotal) ?? 0;
      const gridV = toNumber(reading.grid_v ?? reading.gridVoltageR) ?? 0;
      const recoveringNote =
        code === "05" && (gridV > 180 || gridW > 0) ? " (recovering)" : "";
      issues.push(`<div class="alert-detail-issue is-warning">
        <span class="alert-pill is-warning">${escapeHtml(pillLabel)}</span>
        <div><strong>${escapeHtml(inverterCodeMeaning(code, "warning"))}${escapeHtml(recoveringNote)}</strong><span>${escapeHtml(inverterCodeCheck(code, reading, "warning"))}</span></div>
      </div>`);
    }
    const rawLine = `warning=${readingRawWarningJson(reading)} \u00b7 fault1=${readingRawFaultValue(reading)}`;
    const metrics = [
      ["PV", formatWithUnit(reading.pv_w, 0, "W")],
      ["Grid", formatWithUnit(reading.grid_w, 0, "W")],
      ["Load", formatWithUnit(reading.load_w, 0, "W")],
      [
        "Battery",
        `${formatWithUnit(reading.battery_v, 1, "V")} / ${formatPercent(reading.battery_soc, 1)}`,
      ],
      ["Temp", formatWithUnit(reading.inverter_temp, 1, "\u00b0C")],
    ];
    const metricHtml = metrics
      .map(
        ([label, value]) =>
          `<span>${escapeHtml(label)} <b>${escapeHtml(value)}</b></span>`,
      )
      .join("");
    return `<tr class="history-alert-detail-row" id="${escapeHtml(detailId)}" hidden>
      <td colspan="10">
        <div class="alert-detail-grid">
          <div class="alert-detail-issues">${issues.join("")}</div>
          <div class="alert-detail-raw"><span>Raw values</span><code>${escapeHtml(rawLine)}</code></div>
          <div class="alert-detail-metrics">${metricHtml}<span>Time <b><time datetime="${escapeHtml(reading.recorded_at)}">${escapeHtml(badgeTimeFormatter.format(date))} PKT</time></b></span></div>
        </div>
      </td>
    </tr>`;
  }

  function readingTimeCellHtml(reading) {
    const date = new Date(reading._time);
    return `<td><time datetime="${escapeHtml(reading.recorded_at)}" title="${escapeHtml(fullTimeFormatter.format(date))}"><span class="cell-time">${escapeHtml(tableTimeFormatter.format(date))}</span><span class="cell-date">${escapeHtml(tableDateFormatter.format(date))}</span></time></td>`;
  }

  function readingModeCellHtml(reading) {
    const rawMode =
      reading.work_mode === null || reading.work_mode === undefined
        ? ""
        : String(reading.work_mode).trim().toUpperCase();
    return rawMode
      ? `<td><span class="mode-pill-cell" data-mode="${escapeHtml(rawMode)}">${escapeHtml(rawMode)}</span></td>`
      : '<td><span class="fault-none">\u2014</span></td>';
  }

  function readingValueCellsHtml(reading) {
    const voltage = toNumber(reading.battery_v);
    const current = describeBatteryCurrent(reading.battery_a);
    const currentSub =
      current.flow !== "idle"
        ? `<span class="cell-sub ${current.className}">${escapeHtml(current.text)} ${escapeHtml(current.flow)}</span>`
        : `<span class="cell-sub ${current.className}">${escapeHtml(current.text)}</span>`;
    const temperature = toNumber(reading.inverter_temp);
    const batteryTemperature = toNumber(reading.battery_temp);
    const pvPower = toNumber(reading.pv_w);
    const gridPower = toNumber(reading.grid_w);
    const loadPower = toNumber(reading.load_w);
    const soc = toNumber(reading.battery_soc);
    return `<td class="num">${pvPower === null ? "\u2014" : formatNumber(pvPower, 0)}</td>
      <td class="num">${gridPower === null ? "\u2014" : formatNumber(gridPower, 0)}</td>
      <td class="num">${loadPower === null ? "\u2014" : formatNumber(loadPower, 0)}</td>
      <td class="num"><span class="cell-main">${voltage === null ? "\u2014" : `${formatNumber(voltage, 1)} V`}</span>${currentSub}</td>
      <td class="num">${soc === null ? "\u2014" : `${formatNumber(soc, 1)}%`}</td>
      <td class="num">${temperature === null ? "\u2014" : `${formatNumber(temperature, 1)}\u00b0`}</td>
      <td class="num">${batteryTemperature === null ? "\u2014" : `${formatNumber(batteryTemperature, 1)}\u00b0`}</td>`;
  }

  function readingRowHtml(reading) {
    const id = readingId(reading);
    const isNew = state.highlightId !== null && String(state.highlightId) === id;
    return `<tr${isNew ? ' class="is-new"' : ""}>${readingTimeCellHtml(reading)}${readingModeCellHtml(reading)}${readingValueCellsHtml(reading)}</tr>`;
  }

  function historyRowHtml(reading, index) {
    const info = getReadingAlertInfo(reading);
    const id = readingId(reading);
    const isNew = state.highlightId !== null && String(state.highlightId) === id;
    const detailId = historyAlertDetailId(reading, index);
    const classes = [];
    if (isNew) classes.push("is-new");
    if (info.hasAlert) classes.push("has-alert-row");
    const classAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
    const row = `<tr${classAttr}>${readingTimeCellHtml(reading)}${readingModeCellHtml(reading)}<td class="alert-cell">${historyAlertCellHtml(info, detailId)}</td>${readingValueCellsHtml(reading)}</tr>`;
    return info.hasAlert
      ? `${row}${historyAlertDetailRowHtml(reading, info, detailId)}`
      : row;
  }

  function historyRowsHtml(rows) {
    return rows.map(historyRowHtml).join("");
  }

  function renderTable() {
    const limit = Math.min(3, Math.max(1, Number(config.recentRows) || 3));
    const rows = [...state.recent.rows]
      .sort((left, right) => right._time - left._time)
      .slice(0, limit);
    if (!rows.length && state.latest) rows.push(state.latest);
    const count = state.recent.rows.length;
    const label = `${formatNumber(count, 0)} snapshot${count === 1 ? "" : "s"} in last 24 h`;
    setText(els.tableCount, label);
    if (!rows.length) {
      els.readingsBody.innerHTML =
        '<tr><td colspan="9" class="table-empty">No telemetry snapshots yet. The first poll will appear here.</td></tr>';
      return;
    }
    els.readingsBody.innerHTML = rows.map(readingRowHtml).join("");
  }

  function buildAlerts() {
    const alerts = [];
    const latest = state.latest;
    if (!latest) {
      alerts.push({
        key: "no-data",
        severity: "info",
        title: "Waiting for telemetry",
        detail: "No snapshot has been received from Tumcapp yet.",
      });
      return alerts;
    }
    const alertInfo = getReadingAlertInfo(latest);
    if (alertInfo.severity === "critical" && alertInfo.faultCode) {
      alerts.push({
        key: `inverter-fault-${alertInfo.faultCode}`,
        severity: "danger",
        title: `Critical Fault F${alertInfo.faultCode}`,
        detail: `${inverterCodeMeaning(alertInfo.faultCode)} ${inverterCodeCheck(alertInfo.faultCode, latest)}`,
      });
    } else if (alertInfo.severity === "warning") {
      alerts.push({
        key: `inverter-warning-${alertInfo.warningCodes.join("-")}`,
        severity: "warning",
        title: `Inverter Warning ${alertInfo.warningCodes.join(", ")}`,
        detail: alertInfo.warningCodes
          .map((code) => `${code}: ${inverterCodeMeaning(code)} ${inverterCodeCheck(code, latest)}`)
          .join(" \u00b7 "),
      });
    } else if (isFaultMode(latest)) {
      alerts.push({
        key: "fault",
        severity: "danger",
        title: "Inverter fault mode reported",
        detail: "Work mode is F. Check the inverter display.",
      });
    }
    const status = getStatus();
    if (status.key === "offline") {
      alerts.push({
        key: "offline",
        severity: "danger",
        title: "Telemetry offline",
        detail: "No fresh cloud snapshot has arrived recently.",
      });
    } else if (status.key === "stale") {
      alerts.push({
        key: "stale",
        severity: "warning",
        title: "Telemetry is stale",
        detail: "The latest snapshot is older than the live threshold.",
      });
    }
    const soc = toNumber(latest.battery_soc);
    if (soc !== null && soc < 20) {
      alerts.push({
        key: "low-battery",
        severity: "warning",
        title: "Battery state of charge is low",
        detail: `Battery is at ${formatNumber(soc, 1)}% SOC.`,
      });
    }
    const temperature = toNumber(latest.inverter_temp);
    if (temperature !== null && temperature >= 70) {
      alerts.push({
        key: "temp-hot",
        severity: "danger",
        title: "Inverter temperature is high",
        detail: `Inverter temperature is ${formatNumber(temperature, 1)}\u00b0C.`,
      });
    } else if (temperature !== null && temperature >= 55) {
      alerts.push({
        key: "temp-warm",
        severity: "warning",
        title: "Inverter is running warm",
        detail: `Inverter temperature is ${formatNumber(temperature, 1)}\u00b0C.`,
      });
    }
    return alerts;
  }

  function alertItemHtml(alert) {
    const icon = alert.severity === "danger" ? "#icon-alert" : alert.severity === "warning" ? "#icon-alert" : "#icon-activity";
    return `<div class="alert-item is-${escapeHtml(alert.severity)}">
      <svg class="icon" aria-hidden="true"><use href="${icon}"></use></svg>
      <div class="alert-item-copy">
        <strong>${escapeHtml(alert.title)}</strong>
        <span>${escapeHtml(alert.detail)}</span>
      </div>
    </div>`;
  }

  function syncBrowserNotifications(alerts) {
    const important = alerts.filter(
      (alert) => alert.severity === "danger" || alert.severity === "warning",
    );
    const signature = important.map((alert) => alert.key).join("|");
    if (
      state.settings.notificationsEnabled &&
      signature &&
      signature !== state.lastNotifiedSignature &&
      "Notification" in window &&
      window.Notification.permission === "granted"
    ) {
      try {
        new window.Notification(`Veyron Solar Monitor: ${important[0].title}`, {
          body: important[0].detail,
          icon: "icons/icon-192.png",
          tag: "inverter-alert",
        });
      } catch (_) {}
    }
    state.lastNotifiedSignature = signature;
  }

  function renderAlerts() {
    state.alerts = buildAlerts();
    const count = state.alerts.length;
    setText(els.notificationCount, String(count));
    els.notificationCount.hidden = count === 0;
    els.notificationsEmpty.hidden = count > 0;
    els.notificationsList.innerHTML = state.alerts.map(alertItemHtml).join("");
    syncBrowserNotifications(state.alerts);
  }

  function renderFaultBanner() {
    const latest = state.latest;
    if (!latest) {
      els.faultBanner.hidden = true;
      return;
    }
    const info = getReadingAlertInfo(latest);
    if (!info.hasAlert) {
      if (!isFaultMode(latest)) {
        els.faultBanner.hidden = true;
        return;
      }
      els.faultBanner.classList.remove("alert-warning");
      els.faultBanner.classList.add("alert-danger");
      setText(els.faultTitle, "Critical Fault Mode Active");
      setText(
        els.faultDetail,
        "Work mode is F. Check the inverter LCD and i.Solar Log.",
      );
      els.faultCodes.innerHTML =
        '<span class="alert-pill is-fault">MODE F</span>';
      els.faultBanner.hidden = false;
      return;
    }

    const isCritical = info.severity === "critical";
    els.faultBanner.classList.remove("alert-banner--recovering");
    els.faultBanner.classList.toggle("alert-danger", isCritical);
    els.faultBanner.classList.toggle("alert-warning", !isCritical);
    if (isCritical && info.faultCode) {
      setText(els.faultTitle, `Critical Fault Active \u00b7 F${info.faultCode}`);
      setText(
        els.faultDetail,
        `${inverterCodeMeaning(info.faultCode)} ${inverterCodeCheck(info.faultCode, latest)}`,
      );
      els.faultCodes.innerHTML = readingAlertPillsHtml(info);
    } else if (
      info.warningCodes.length === 1 &&
      info.warningCodes[0] === "05"
    ) {
      const gridW = toNumber(latest.grid_w ?? latest.gridPowerInputActiveTotal) ?? 0;
      const gridV = toNumber(latest.grid_v ?? latest.gridVoltageR) ?? 0;
      if (gridW > 0 || gridV > 180) {
        els.faultBanner.classList.remove("alert-warning");
        els.faultBanner.classList.add("alert-banner--recovering");
        setText(els.faultTitle, "Grid Voltage Low / Line Fail (Recovering)");
        setText(
          els.faultDetail,
          `Grid is back (${gridV.toFixed(1)} V, ${Math.round(gridW)} W), but warning 05 is still clearing in cloud telemetry.`,
        );
        els.faultCodes.innerHTML =
          '<span class="alert-pill alert-badge--recovering">RECOVERING</span>';
      } else {
        setText(els.faultTitle, "Grid Offline (Line Fail)");
        setText(
          els.faultDetail,
          `${inverterCodeMeaning("05", "warning")} ${inverterCodeCheck("05", latest, "warning")}`,
        );
        els.faultCodes.innerHTML = readingAlertPillsHtml(info);
      }
    } else {
      setText(
        els.faultTitle,
        `Warning Active \u00b7 ${info.warningCodes.join(", ")}`,
      );
      setText(
        els.faultDetail,
        info.warningCodes
          .map((code) => `${code}: ${inverterCodeMeaning(code, "warning")}`)
          .join(" \u00b7 "),
      );
      els.faultCodes.innerHTML = readingAlertPillsHtml(info);
    }
    els.faultBanner.hidden = false;
  }

  function renderChartHeader() {
    const timeframe = TIMEFRAMES[state.timeframe] || TIMEFRAMES["24h"];
    setText(els.historyWindow, `(${timeframe.chartLabel})`);
    setText(
      els.historySubtitle,
      `${timeframe.subtitle} \u00b7 Asia/Karachi (PKT)`,
    );
    setText(els.historyRange, timeframe.title);
    const points = state.history.rows.length;
    setText(
      els.historyPoints,
      `${formatNumber(points, 0)} point${points === 1 ? "" : "s"}`,
    );
    document.querySelectorAll(".timeframe-button").forEach((button) => {
      const active = button.getAttribute("data-timeframe") === state.timeframe;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function downsampleRows(rows, maxPoints = 420) {
    if (rows.length <= maxPoints) return rows;
    const bucketSize = Math.ceil(rows.length / maxPoints);
    const output = [];
    for (let index = 0; index < rows.length; index += bucketSize) {
      const bucket = rows.slice(index, index + bucketSize);
      const sample = { ...bucket[Math.floor(bucket.length / 2)] };
      for (const field of [
        "pv_w",
        "grid_w",
        "load_w",
        "battery_soc",
      ]) {
        const numbers = bucket
          .map((row) => toNumber(row[field]))
          .filter((value) => value !== null);
        sample[field] = numbers.length
          ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length
          : null;
      }
      output.push(sample);
    }
    return output;
  }

  function applyChartTheme() {
    const chart = state.chart;
    if (!chart) return;
    const pv = cssVar("--pv", "#f59e0b");
    const grid = cssVar("--grid", "#3b82f6");
    const load = cssVar("--load", "#a855f7");
    const battery = cssVar("--battery", "#06b6d4");
    const text = cssVar("--text-soft", "#aab8ca");
    const muted = cssVar("--muted", "#73859c");
    const gridColor = cssVar("--chart-grid", "rgba(148, 163, 184, 0.09)");
    const tooltipBg = cssVar("--tooltip-bg", "#0d1420");
    const tooltipBorder = cssVar("--tooltip-border", "#29394d");
    const textColor = cssVar("--text", "#e6edf7");

    const colors = [pv, load, grid, battery];
    chart.data.datasets.forEach((dataset, index) => {
      const color = colors[index];
      if (!color) return;
      dataset.borderColor = color;
      dataset.backgroundColor = chartAreaFill;
      dataset.pointHoverBackgroundColor = color;
      dataset.pointHoverBorderColor = textColor;
    });
    chart.options.scales.x.ticks.color = muted;
    chart.options.scales.y.ticks.color = muted;
    chart.options.scales.y.grid.color = gridColor;
    chart.options.scales.y1.ticks.color = muted;
    chart.options.plugins.tooltip.backgroundColor = tooltipBg;
    chart.options.plugins.tooltip.borderColor = tooltipBorder;
    chart.options.plugins.tooltip.titleColor = textColor;
    chart.options.plugins.tooltip.bodyColor = text;
    chart.update("none");
  }

  function initChart() {
    if (!window.Chart) {
      const empty = els.historyEmpty;
      empty.hidden = false;
      empty.querySelector("strong").textContent = "Chart library unavailable";
      empty.querySelector("span").textContent =
        "Check your network connection and reload the page.";
      return;
    }
    const Chart = window.Chart;
    Chart.defaults.font.family = '"Manrope", ui-sans-serif, system-ui, sans-serif';
    Chart.defaults.font.size = 11;

    const crosshairPlugin = {
      id: "crosshair",
      afterDatasetsDraw(chart) {
        const active = chart.tooltip?.getActiveElements?.();
        if (!active || !active.length) return;
        const x = active[0].element.x;
        const { top, bottom } = chart.chartArea;
        const context = chart.ctx;
        context.save();
        context.beginPath();
        context.setLineDash([4, 4]);
        context.lineWidth = 1;
        context.strokeStyle = cssVar("--border-strong", "rgba(148,163,184,0.3)");
        context.moveTo(x, top);
        context.lineTo(x, bottom);
        context.stroke();
        context.restore();
      },
    };
    Chart.register(crosshairPlugin);

    const lineGlowPlugin = {
      id: "lineGlow",
      beforeDatasetDraw(chart, args) {
        const dataset = chart.data.datasets[args.index];
        if (!dataset) return;
        const context = chart.ctx;
        context.save();
        context.shadowColor = hexToRgba(dataset.borderColor, 0.42);
        context.shadowBlur = 9;
        context.shadowOffsetX = 0;
        context.shadowOffsetY = 0;
      },
      afterDatasetDraw(chart) {
        chart.ctx.restore();
      },
    };
    Chart.register(lineGlowPlugin);

    const pv = cssVar("--pv", "#f59e0b");
    const grid = cssVar("--grid", "#3b82f6");
    const load = cssVar("--load", "#a855f7");
    const battery = cssVar("--battery", "#06b6d4");
    const tooltipBg = cssVar("--tooltip-bg", "#0d1420");
    const tooltipBorder = cssVar("--tooltip-border", "#29394d");
    const text = cssVar("--text", "#e6edf7");
    const textSoft = cssVar("--text-soft", "#aab8ca");
    const muted = cssVar("--muted", "#73859c");
    const gridColor = cssVar("--chart-grid", "rgba(148, 163, 184, 0.09)");

    function axisLabel(value) {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return value;
      return ["7d", "30d"].includes(state.timeframe)
        ? axisDateFormatter.format(date)
        : axisTimeFormatter.format(date);
    }

    function formatAxisWatts(value) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return "";
      if (Math.abs(parsed) >= 1000) {
        const kw = parsed / 1000;
        return `${formatNumber(kw, Number.isInteger(kw * 10) ? 1 : 2)} kW`;
      }
      return `${formatNumber(parsed, 0)} W`;
    }

    state.chart = new Chart(els.historyChart.getContext("2d"), {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "PV",
            data: [],
            borderColor: pv,
            backgroundColor: chartAreaFill,
            fill: true,
            tension: 0.4,
            cubicInterpolationMode: "monotone",
            borderWidth: 2.2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: text,
            pointHoverBackgroundColor: pv,
            yAxisID: "y",
            unit: "W",
            digits: 0,
            spanGaps: true,
          },
          {
            label: "Load",
            data: [],
            borderColor: load,
            backgroundColor: chartAreaFill,
            fill: true,
            tension: 0.4,
            cubicInterpolationMode: "monotone",
            borderWidth: 2.2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: text,
            pointHoverBackgroundColor: load,
            yAxisID: "y",
            unit: "W",
            digits: 0,
            spanGaps: true,
          },
          {
            label: "Grid",
            data: [],
            borderColor: grid,
            backgroundColor: chartAreaFill,
            fill: true,
            tension: 0.4,
            cubicInterpolationMode: "monotone",
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: text,
            pointHoverBackgroundColor: grid,
            yAxisID: "y",
            unit: "W",
            digits: 0,
            spanGaps: true,
          },
          {
            label: "Battery",
            data: [],
            borderColor: battery,
            backgroundColor: chartAreaFill,
            fill: true,
            tension: 0.4,
            cubicInterpolationMode: "monotone",
            borderWidth: 2.2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: text,
            pointHoverBackgroundColor: battery,
            yAxisID: "y1",
            unit: "%",
            digits: 1,
            spanGaps: true,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false, axis: "x" },
        animation: { duration: 420, easing: "easeOutQuart" },
        layout: { padding: { top: 10, right: 4, left: 0, bottom: 0 } },
        elements: {
          line: { borderCapStyle: "round", borderJoinStyle: "round" },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            padding: 11,
            cornerRadius: 9,
            caretPadding: 8,
            titleColor: text,
            bodyColor: textSoft,
            titleFont: { family: '"Manrope", sans-serif', size: 12, weight: "700" },
            bodyFont: {
              family: '"JetBrains Mono", monospace',
              size: 11,
              weight: "500",
            },
            titleMarginBottom: 6,
            bodySpacing: 5,
            displayColors: true,
            boxWidth: 8,
            boxHeight: 8,
            boxPadding: 4,
            callbacks: {
              title(items) {
                if (!items.length) return "";
                const date = new Date(items[0].label);
                return Number.isFinite(date.getTime())
                  ? tooltipTimeFormatter.format(date)
                  : String(items[0].label);
              },
              label(context) {
                const dataset = context.dataset;
                if (context.parsed.y === null || context.parsed.y === undefined) {
                  return ` ${dataset.label}: \u2014`;
                }
                return ` ${dataset.label}: ${formatNumber(
                  context.parsed.y,
                  dataset.digits,
                )} ${dataset.unit}`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              autoSkip: true,
              maxRotation: 0,
              maxTicksLimit: window.innerWidth <= 600 ? 4 : 7,
              padding: 8,
              color: muted,
              font: { size: 10.5 },
              callback(value) {
                return axisLabel(this.getLabelForValue(value));
              },
            },
          },
          y: {
            beginAtZero: true,
            grace: "8%",
            border: { display: false },
            grid: { color: gridColor, drawTicks: false, lineWidth: 1 },
            ticks: {
              maxTicksLimit: 5,
              padding: 8,
              color: muted,
              font: { size: 10.5 },
              callback(value) {
                return formatAxisWatts(value);
              },
            },
          },
          y1: {
            min: 0,
            max: 100,
            position: "right",
            border: { display: false },
            grid: { drawOnChartArea: false, drawTicks: false },
            ticks: {
              stepSize: 25,
              padding: 6,
              color: muted,
              font: { size: 10.5 },
              callback(value) {
                return `${Math.round(Number(value))}%`;
              },
            },
          },
        },
      },
    });
    state.chartsAvailable = true;
    applyChartTheme();
  }

  function renderCharts() {
    renderChartHeader();
    const rows = state.history.rows;
    if (!state.chartsAvailable || !state.chart) {
      els.historyEmpty.hidden = false;
      return;
    }
    els.historyEmpty.hidden = rows.length > 0;
    const sampled = downsampleRows(rows, 420);
    const labels = sampled.map((row) => new Date(row._time).toISOString());
    const series = [
      sampled.map((row) => toNumber(row.pv_w)),
      sampled.map((row) => toNumber(row.load_w)),
      sampled.map((row) => toNumber(row.grid_w)),
      sampled.map((row) => toNumber(row.battery_soc)),
    ];
    const previousLabels = state.chart.data.labels || [];
    state.chart.data.labels = labels;
    series.forEach((values, index) => {
      const dataset = state.chart.data.datasets[index];
      if (dataset) dataset.data = values;
    });
    state.chart.update(previousLabels.length ? "none" : undefined);
  }

  function renderAll() {
    renderHeaderStatus();
    renderFlow(state.latest);
    renderKpis();
    renderFaultBanner();
    renderCharts();
    renderTable();
    renderAlerts();
    updateSyncButton();
  }

  function setRealtimeStatus(status) {
    const key = REALTIME_VIEW[status] ? status : "connecting";
    state.realtimeStatus = key;
    const view = REALTIME_VIEW[key];
    els.realtimePill.dataset.state = key;
    els.realtimePill.title = view.title;
    setText(els.realtimeText, view.pill);
  }

  function showError(message) {
    setText(els.errorMessage, message);
    els.errorBanner.hidden = false;
  }

  function clearError() {
    els.errorBanner.hidden = true;
  }

  async function fetchLatest() {
    const { data, error } = await state.supabase
      .from("latest_inverter_status")
      .select(LATEST_COLUMNS)
      .limit(1);
    if (error) throw error;
    return normalizeReading(data?.[0]);
  }

  async function fetchRows(cutoffMs, maxRows) {
    const pageSize = 1000;
    const limit = Math.max(1, Number(maxRows) || 6000);
    const collected = [];
    let offset = 0;
    while (collected.length < limit) {
      const remaining = limit - collected.length;
      const pageEnd = offset + Math.min(pageSize, remaining) - 1;
      const { data, error } = await state.supabase
        .from("inverter_telemetry")
        .select(TELEMETRY_COLUMNS)
        .gte("recorded_at", new Date(cutoffMs).toISOString())
        .order("recorded_at", { ascending: false })
        .range(offset, pageEnd);
      if (error) throw error;
      const rows = data || [];
      collected.push(...rows);
      if (rows.length < pageEnd - offset + 1) break;
      offset += rows.length;
    }
    return collected.slice(0, limit);
  }

  async function refreshLive(manual = false) {
    if (!state.supabase) return;
    if (state.refreshInFlight) {
      state.refreshQueued = true;
      state.manualQueued = state.manualQueued || manual;
      return;
    }
    state.refreshInFlight = true;
    els.syncButton.classList.toggle("is-loading", false);
    try {
      const now = Date.now();
      const [latestFromView, recentRows] = await Promise.all([
        fetchLatest(),
        fetchRows(now - 24 * 3600000, Math.min(Number(config.maxHistoryRows) || 6000, 1500)),
      ]);
      if (latestFromView && (!state.latest || latestFromView._time >= state.latest._time)) {
        state.latest = latestFromView;
        const serverAge = toNumber(latestFromView.age_minutes);
        const computedAge = (Date.now() - latestFromView._time) / 60000;
        state.latestAge = {
          baseMinutes: serverAge === null ? computedAge : serverAge,
          at: Date.now(),
        };
      } else if (!state.latest && recentRows.length > 0) {
        const last = normalizeReading(recentRows[recentRows.length - 1]);
        state.latest = last;
        state.latestAge = null;
      }
      replaceStore(
        state.recent,
        recentRows,
        now - 24 * 3600000,
        Math.min(Number(config.maxHistoryRows) || 6000, 1500),
      );
      const historyCutoff = now - (TIMEFRAMES[state.timeframe] || TIMEFRAMES["24h"]).windowMs;
      for (const row of state.recent.rows) {
        addToStore(
          state.history,
          row,
          historyCutoff,
          Number(config.maxHistoryRows) || 6000,
        );
      }
      clearError();
      renderAll();
      refreshTodayAlertCount();
      if (state.history.rows.length === 0) loadHistory();
    } catch (error) {
      console.error("Telemetry refresh failed:", error);
      showError(
        "Telemetry could not be refreshed from Supabase. Retrying automatically.",
      );
      renderAlerts();
    } finally {
      state.refreshInFlight = false;
      if (state.refreshQueued) {
        const nextManual = state.manualQueued;
        state.refreshQueued = false;
        state.manualQueued = false;
        refreshLive(nextManual);
      }
    }
  }

  async function loadHistory() {
    if (!state.supabase) return;
    const requestId = ++state.historyRequestId;
    const timeframe = TIMEFRAMES[state.timeframe] || TIMEFRAMES["24h"];
    const cutoff = Date.now() - timeframe.windowMs;
    renderChartHeader();
    try {
      const rows = await fetchRows(cutoff, Number(config.maxHistoryRows) || 6000);
      if (requestId !== state.historyRequestId) return;
      replaceStore(
        state.history,
        rows,
        cutoff,
        Number(config.maxHistoryRows) || 6000,
      );
      renderCharts();
    } catch (error) {
      if (requestId !== state.historyRequestId) return;
      console.error("History refresh failed:", error);
      showError("History could not be refreshed from Supabase.");
    }
  }

  function handleRealtimeInsert(payload) {
    const incoming = normalizeReading(payload?.new);
    if (!incoming) return;
    const now = Date.now();
    const addedRecent = addToStore(
      state.recent,
      incoming,
      now - 24 * 3600000,
      Math.min(Number(config.maxHistoryRows) || 6000, 1500),
    );
    const timeframe = TIMEFRAMES[state.timeframe] || TIMEFRAMES["24h"];
    const addedHistory = addToStore(
      state.history,
      incoming,
      now - timeframe.windowMs,
      Number(config.maxHistoryRows) || 6000,
    );
    if (!addedRecent && !addedHistory) return;
    if (!state.latest || incoming._time >= state.latest._time) {
      state.latest = incoming;
      state.latestAge = null;
    }
    state.highlightId = readingId(incoming);
    if (state.highlightTimer) window.clearTimeout(state.highlightTimer);
    state.highlightTimer = window.setTimeout(() => {
      state.highlightId = null;
      renderTable();
    }, 2900);
    renderAll();
    if (getReadingAlertInfo(incoming).hasAlert) refreshTodayAlertCount();
    if (state.view === "history" && state.historyPage === 1) {
      loadHistoryPage(1);
    }
  }

  function handleRealtimeStatus(status) {
    if (status === "SUBSCRIBED") {
      setRealtimeStatus("connected");
      refreshLive();
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      setRealtimeStatus("reconnecting");
    } else if (status === "CLOSED") {
      setRealtimeStatus("disconnected");
    } else {
      setRealtimeStatus("connecting");
    }
  }

  function subscribeRealtime() {
    if (!state.supabase) return;
    if (state.channel) state.supabase.removeChannel(state.channel);
    state.channel = state.supabase
      .channel("inverter-telemetry-stream")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "inverter_telemetry" },
        handleRealtimeInsert,
      )
      .subscribe(handleRealtimeStatus);
  }

  function showToast(message, type = "info", duration = 4500) {
    const toast = document.createElement("div");
    toast.className = `toast${type === "error" ? " is-error" : type === "warn" ? " is-warn" : ""}`;
    toast.textContent = message;
    els.toastRegion.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, duration);
  }

  function syncEndpoint() {
    if (config.syncUrl) return String(config.syncUrl);
    if (!config.supabaseUrl) return "";
    return `${String(config.supabaseUrl).replace(/\/+$/, "")}/functions/v1/force-sync`;
  }

  function updateSyncButton() {
    const label = els.syncLabel;
    const button = els.syncButton;
    const now = Date.now();
    if (state.syncInFlight) {
      button.disabled = true;
      button.classList.add("is-loading");
      button.classList.remove("is-cooling");
      setText(label, "Syncing\u2026");
      return;
    }
    button.classList.remove("is-loading");
    if (state.syncCooldownUntil > now) {
      const seconds = Math.ceil((state.syncCooldownUntil - now) / 1000);
      button.disabled = true;
      button.classList.add("is-cooling");
      setText(label, `Wait ${seconds}s`);
      return;
    }
    button.disabled = false;
    button.classList.remove("is-cooling");
    setText(label, "Sync Now");
  }

  function startSyncCooldown(seconds) {
    const cooldown = Math.max(0, Number(seconds) || Number(config.syncCooldownSeconds) || 30);
    state.syncCooldownUntil = Date.now() + cooldown * 1000;
    updateSyncButton();
    if (state.syncTimer) window.clearInterval(state.syncTimer);
    state.syncTimer = window.setInterval(() => {
      if (Date.now() >= state.syncCooldownUntil) {
        window.clearInterval(state.syncTimer);
        state.syncTimer = null;
      }
      updateSyncButton();
    }, 1000);
  }

  async function requestSync() {
    if (!state.supabase || state.syncInFlight || Date.now() < state.syncCooldownUntil) {
      return;
    }
    const endpoint = syncEndpoint();
    if (!endpoint) {
      showToast("Sync endpoint is not configured.", "error");
      return;
    }
    state.syncInFlight = true;
    updateSyncButton();
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: config.supabaseKey,
        },
        body: JSON.stringify({ wait_for_fresh: true }),
        signal: controller.signal,
      });
      let body = null;
      try {
        body = await response.json();
      } catch (_) {}
      if (response.ok && body && body.ok) {
        const retryAfter = Math.max(
          1,
          Number(body.retry_after_seconds) || Number(config.syncCooldownSeconds) || 30,
        );
        startSyncCooldown(retryAfter);
        let detail = "Fresh inverter upload requested.";
        if (body.snapshot && body.snapshot.recorded_at) {
          const date = new Date(body.snapshot.recorded_at);
          if (Number.isFinite(date.getTime())) {
            detail = body.snapshot.duplicate
              ? `Dongle hasn't published a newer reading yet — latest is ${snapshotTimeFormatter.format(date)} PKT.`
              : `Fresh snapshot received (${snapshotTimeFormatter.format(date)} PKT).`;
          }
        }
        showToast(detail);
        window.setTimeout(() => refreshLive(), 1200);
        window.setTimeout(() => refreshLive(), 6000);
        return;
      }
      if (response.status === 429) {
        startSyncCooldown(
          Number(body?.retry_after_seconds) || Number(config.syncCooldownSeconds) || 30,
        );
        showToast(
          body?.message || "A sync was requested recently. Please wait before retrying.",
          "warn",
          5000,
        );
        return;
      }
      const message =
        body?.message || body?.error || `Sync request failed with HTTP ${response.status}.`;
      showToast(message, "error", 6500);
    } catch (error) {
      console.error("Sync request failed:", error);
      showToast(
        error && error.name === "AbortError"
          ? "Sync request timed out while waiting for the cloud. The collector will retry automatically."
          : "Sync request failed. Check your network connection and try again.",
        "error",
        6500,
      );
    } finally {
      window.clearTimeout(timeoutId);
      state.syncInFlight = false;
      updateSyncButton();
    }
  }

  async function autoSync() {
    if (
      document.hidden ||
      !state.supabase ||
      state.syncInFlight ||
      Date.now() < state.syncCooldownUntil
    ) {
      return;
    }
    const endpoint = syncEndpoint();
    if (!endpoint) return;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: config.supabaseKey,
        },
        body: "{}",
      });
      if (response.ok) {
        startSyncCooldown(Number(config.syncCooldownSeconds) || 30);
        window.setTimeout(() => refreshLive(), 1500);
      }
    } catch (_) {}
  }

  function applyTheme(theme, persist = true) {
    const key = THEME_META[theme] ? theme : "dark";
    state.theme = key;
    document.documentElement.dataset.theme = key;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_META[key].themeColor);
    document.querySelectorAll("[data-theme-option]").forEach((button) => {
      const active = button.getAttribute("data-theme-option") === key;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (els.settingsTheme) els.settingsTheme.value = key;
    if (persist) {
      try {
        localStorage.setItem(STORAGE_THEME, key);
      } catch (_) {}
    }
    applyChartTheme();
  }

  function loadSettings() {
    let stored = {};
    try {
      stored = JSON.parse(localStorage.getItem(STORAGE_SETTINGS) || "{}") || {};
    } catch (_) {
      stored = {};
    }
    const capacity = Number(stored.batteryCapacityAh);
    state.settings = {
      batteryCapacityAh:
        Number.isFinite(capacity) && capacity >= 10 && capacity <= 2000
          ? capacity
          : DEFAULT_SETTINGS.batteryCapacityAh,
      notificationsEnabled: Boolean(stored.notificationsEnabled),
      reduceMotion: Boolean(stored.reduceMotion),
    };
    applySettings();
  }

  function applySettings() {
    document.documentElement.classList.toggle(
      "reduce-motion",
      Boolean(state.settings.reduceMotion),
    );
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(state.settings));
    } catch (_) {}
  }

  function populateSettingsForm() {
    els.settingsTheme.value = state.theme;
    els.settingsBatteryCapacity.value = String(state.settings.batteryCapacityAh);
    els.settingsNotifications.checked = Boolean(state.settings.notificationsEnabled);
    els.settingsReduceMotion.checked = Boolean(state.settings.reduceMotion);
    const endpoint = syncEndpoint();
    setText(els.settingsSyncUrl, endpoint || "Not configured");
    els.settingsSyncUrl.title = endpoint || "Not configured";
  }

  function openSettings() {
    closePopovers();
    populateSettingsForm();
    if (typeof els.settingsDialog.showModal === "function") {
      els.settingsDialog.showModal();
    } else {
      els.settingsDialog.setAttribute("open", "");
    }
  }

  function closeSettings() {
    if (typeof els.settingsDialog.close === "function") {
      els.settingsDialog.close();
    } else {
      els.settingsDialog.removeAttribute("open");
    }
  }

  async function submitSettings() {
    const capacity = Number(els.settingsBatteryCapacity.value);
    const next = {
      batteryCapacityAh:
        Number.isFinite(capacity) && capacity >= 10 && capacity <= 2000
          ? capacity
          : DEFAULT_SETTINGS.batteryCapacityAh,
      notificationsEnabled: els.settingsNotifications.checked,
      reduceMotion: els.settingsReduceMotion.checked,
    };
    if (
      next.notificationsEnabled &&
      !state.settings.notificationsEnabled &&
      "Notification" in window &&
      window.Notification.permission === "default"
    ) {
      try {
        const permission = await window.Notification.requestPermission();
        if (permission !== "granted") {
          next.notificationsEnabled = false;
          showToast("Browser notifications were not granted; alert popover still works.", "warn");
        }
      } catch (_) {
        next.notificationsEnabled = false;
      }
    }
    state.settings = next;
    applyTheme(els.settingsTheme.value);
    applySettings();
    saveSettings();
    closeSettings();
    renderAll();
    if (state.view === "history" && state.historyPage === 1) {
      loadHistoryPage(1);
    }
  }

  function resetSettings() {
    state.settings = { ...DEFAULT_SETTINGS };
    applySettings();
    saveSettings();
    applyTheme("dark");
    populateSettingsForm();
    renderAll();
    showToast("Preferences reset to defaults.");
  }

  function openPopover(popover, button) {
    const isOpen = !popover.hidden;
    closePopovers();
    if (isOpen) return;
    popover.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const rect = button.getBoundingClientRect();
    const top = Math.min(rect.bottom + 8, window.innerHeight - 240);
    const right = Math.max(10, window.innerWidth - rect.right);
    popover.style.top = `${Math.max(8, top)}px`;
    popover.style.right = `${right}px`;
  }

  function closePopovers() {
    els.themePopover.hidden = true;
    els.notificationsPopover.hidden = true;
    els.themeButton.setAttribute("aria-expanded", "false");
    els.notificationsButton.setAttribute("aria-expanded", "false");
  }

  function setTimeframe(timeframe) {
    if (!TIMEFRAMES[timeframe] || timeframe === state.timeframe) return;
    state.timeframe = timeframe;
    const cutoff = Date.now() - TIMEFRAMES[timeframe].windowMs;
    pruneStore(state.history, cutoff, Number(config.maxHistoryRows) || 6000);
    renderChartHeader();
    renderCharts();
    renderTable();
    loadHistory();
  }

  function focusKpi(targetId) {
    const target = document.getElementById(targetId);
    if (!target) return;
    target.scrollIntoView({
      behavior: state.settings.reduceMotion ? "auto" : "smooth",
      block: "center",
    });
    target.classList.remove("is-flash");
    void target.offsetWidth;
    target.classList.add("is-flash");
    window.setTimeout(() => target.classList.remove("is-flash"), 1100);
  }

  function normalizeHistoryAlertFilter(value) {
    return value === "warnings" || value === "critical" ? value : "all";
  }

  function renderHistoryAlertTabs() {
    const active = normalizeHistoryAlertFilter(state.historyAlertFilter);
    document.querySelectorAll("[data-history-alert-filter]").forEach((button) => {
      const isActive =
        button.getAttribute("data-history-alert-filter") === active;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-selected", isActive ? "true" : "false");
    });
  }

  function setHistoryAlertFilter(value, loadPage = true) {
    state.historyAlertFilter = normalizeHistoryAlertFilter(value);
    renderHistoryAlertTabs();
    if (loadPage) {
      state.historyPage = 1;
      loadHistoryPage(1);
    }
  }

  function renderTodayAlertBadge() {
    const shortcut = els.historyWarningShortcut;
    const count = Math.max(0, Number(state.todayAlertCount) || 0);
    const label = `${formatNumber(count, 0)} warning${count === 1 ? "" : "s"} today`;
    setText(els.historyWarningCount, label);
    if (!shortcut) return;
    shortcut.classList.toggle("is-zero", count === 0);
    shortcut.setAttribute(
      "aria-label",
      `${label} \u2014 open Warnings & Faults`,
    );
    shortcut.title =
      count === 0
        ? "Open Warnings & Faults"
        : `Show ${count} warning${count === 1 ? "" : "s"} and fault snapshot${count === 1 ? "" : "s"} from today`;
  }

  async function refreshTodayAlertCount() {
    if (!state.supabase) return;
    const requestId = ++state.todayAlertCountRequestId;
    const startIso = new Date(pktDayStartMs(Date.now())).toISOString();
    try {
      const { count, error } = await state.supabase
        .from("inverter_telemetry")
        .select("id", { count: "exact", head: true })
        .gte("recorded_at", startIso)
        .or("fault1.neq.0,warning.neq.[]");
      if (requestId !== state.todayAlertCountRequestId) return;
      if (error) throw error;
      state.todayAlertCount = Number(count) || 0;
      renderTodayAlertBadge();
    } catch (error) {
      console.error("Today's alert count failed:", error);
    }
  }

  function setView(viewName) {
    const mainEl = document.querySelector("main");
    const historyEl = byId("history-view");
    if (!mainEl || !historyEl) return;
    const isHistory = viewName === "history";
    state.view = isHistory ? "history" : "dashboard";
    mainEl.hidden = isHistory;
    historyEl.hidden = !isHistory;
    if (isHistory) {
      state.historyPage = 1;
      renderHistoryAlertTabs();
      refreshTodayAlertCount();
      if (window.location.hash !== "#history") {
        history.replaceState(null, "", "#history");
      }
      loadHistoryPage(1);
    } else if (window.location.hash === "#history") {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }

  function getHistoryFilterRange() {
    const range = byId("history-range-filter")?.value || "24h";
    const now = Date.now();
    if (range === "today") {
      return { startIso: new Date(pktDayStartMs(now)).toISOString(), endIso: null };
    }
    if (range === "24h") {
      return { startIso: new Date(now - 24 * 3600000).toISOString(), endIso: null };
    }
    if (range === "7d") {
      return { startIso: new Date(now - 7 * 24 * 3600000).toISOString(), endIso: null };
    }
    if (range === "30d") {
      return { startIso: new Date(now - 30 * 24 * 3600000).toISOString(), endIso: null };
    }
    const fromVal = byId("history-from")?.value;
    const toVal = byId("history-to")?.value;
    return {
      startIso: fromVal ? new Date(`${fromVal}T00:00:00+05:00`).toISOString() : null,
      endIso: toVal ? new Date(`${toVal}T23:59:59+05:00`).toISOString() : null,
    };
  }

  function getHistoryFilters() {
    const range = byId("history-range-filter")?.value || "24h";
    const { startIso, endIso } = getHistoryFilterRange();
    return {
      range,
      startIso,
      endIso,
      mode: byId("history-mode-filter")?.value || "all",
      watt: byId("history-watt-filter")?.value || "all",
      alert: normalizeHistoryAlertFilter(state.historyAlertFilter),
      from: byId("history-from")?.value || "",
      to: byId("history-to")?.value || "",
    };
  }

  function createHistoryQuery(withCount = false) {
    const base = withCount
      ? state.supabase
          .from("inverter_telemetry")
          .select(TELEMETRY_COLUMNS, { count: "exact" })
      : state.supabase.from("inverter_telemetry").select(TELEMETRY_COLUMNS);
    return base.order("recorded_at", { ascending: false });
  }

  function applyHistoryFilters(query, filters) {
    let next = query;
    if (filters.startIso) next = next.gte("recorded_at", filters.startIso);
    if (filters.endIso) next = next.lte("recorded_at", filters.endIso);
    if (filters.mode !== "all") next = next.eq("work_mode", filters.mode);
    if (filters.watt === "pv_gt_0") next = next.gt("pv_w", 0);
    if (filters.watt === "load_gt_500") next = next.gt("load_w", 500);
    if (filters.alert === "warnings") {
      next = next.or("fault1.neq.0,warning.neq.[]");
    } else if (filters.alert === "critical") {
      next = next.neq("fault1", "0");
    }
    return next;
  }

  function isRangeNotSatisfiable(error) {
    if (!error) return false;
    return (
      Number(error.status) === 416 ||
      error.code === "PGRST103" ||
      /range not satisfiable/i.test(String(error.message || ""))
    );
  }

  function getHistoryPageSize() {
    return Math.max(1, Math.floor(Number(state.historyPageSize) || 20));
  }

  async function loadHistoryPage(page = 1) {
    if (!state.supabase) return;
    const tbody = byId("history-table-body");
    const metaEl = byId("history-view-meta");
    const pageInfoEl = byId("history-page-info");
    const prevBtn = byId("history-prev-page");
    const nextBtn = byId("history-next-page");
    if (!tbody) return;

    state.historyPage = Math.max(1, Math.floor(Number(page) || 1));
    const pageSize = getHistoryPageSize();
    const filters = getHistoryFilters();

    tbody.innerHTML = '<tr><td colspan="10" class="table-empty">Loading history\u2026</td></tr>';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;

    let rangeFallbackUsed = false;
    let clampAttempts = 0;

    while (true) {
      const from = (state.historyPage - 1) * pageSize;
      const to = from + pageSize - 1;
      const { data, count, error } = await applyHistoryFilters(
        createHistoryQuery(true),
        filters,
      ).range(from, to);

      if (error) {
        if (
          isRangeNotSatisfiable(error) &&
          state.historyPage !== 1 &&
          !rangeFallbackUsed
        ) {
          rangeFallbackUsed = true;
          state.historyPage = 1;
          continue;
        }
        state.historyRows = [];
        tbody.innerHTML = '<tr><td colspan="10" class="table-empty">Failed to load history.</td></tr>';
        if (prevBtn) prevBtn.disabled = state.historyPage <= 1;
        if (nextBtn) nextBtn.disabled = true;
        return;
      }

      const total = Number(count) || 0;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (state.historyPage > totalPages && clampAttempts < 2) {
        clampAttempts += 1;
        state.historyPage = totalPages;
        continue;
      }

      const rows = (data || []).map(normalizeReading).filter(Boolean);
      state.historyRows = rows;
      state.historyTotal = total;

      const filterLabel = HISTORY_ALERT_FILTER_LABELS[filters.alert] || "";
      if (metaEl) {
        setText(
          metaEl,
          `${formatNumber(total, 0)} matching record${total === 1 ? "" : "s"}${filterLabel ? ` \u00b7 ${filterLabel}` : ""}`,
        );
      }
      if (pageInfoEl) {
        setText(pageInfoEl, `Page ${state.historyPage} of ${totalPages}`);
      }
      if (prevBtn) prevBtn.disabled = state.historyPage <= 1;
      if (nextBtn) nextBtn.disabled = state.historyPage >= totalPages;

      if (!rows.length) {
        const emptyMessage =
          filters.alert === "warnings"
            ? "No warnings or faults match the selected filters."
            : filters.alert === "critical"
              ? "No critical faults match the selected filters."
              : "No readings match the selected filters.";
        tbody.innerHTML = `<tr><td colspan="10" class="table-empty">${emptyMessage}</td></tr>`;
        return;
      }
      tbody.innerHTML = historyRowsHtml(rows);
      return;
    }
  }

  function csvCell(value) {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function pktDateStamp(ms = Date.now()) {
    const pkt = new Date(ms + 5 * 3600000);
    const year = pkt.getUTCFullYear();
    const month = String(pkt.getUTCMonth() + 1).padStart(2, "0");
    const day = String(pkt.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function historyExportFilename(filters) {
    if (filters.range === "custom") {
      const from = (filters.from || "start").replace(/[^0-9A-Za-z_-]/g, "-");
      const to = (filters.to || "end").replace(/[^0-9A-Za-z_-]/g, "-");
      return `inverex-telemetry-custom-${from}-to-${to}.csv`;
    }
    const range = (filters.range || "24h").replace(/[^0-9A-Za-z_-]/g, "-");
    return `inverex-telemetry-${range}-${pktDateStamp()}.csv`;
  }

  async function fetchAllHistoryForExport(filters) {
    const batchSize = 1000;
    const rows = [];
    let offset = 0;
    while (true) {
      const { data, error } = await applyHistoryFilters(
        createHistoryQuery(false),
        filters,
      ).range(offset, offset + batchSize - 1);
      if (error) {
        if (isRangeNotSatisfiable(error) && offset > 0) break;
        throw new Error(error.message || "History export query failed.");
      }
      const batch = Array.isArray(data) ? data : [];
      rows.push(...batch);
      if (batch.length < batchSize) break;
      offset += batchSize;
    }
    return rows;
  }

  async function exportHistoryCsv() {
    const button = byId("export-csv-button");
    const originalLabel = button ? button.textContent : "Export CSV";
    if (button) {
      button.disabled = true;
      button.textContent = "Exporting...";
    }
    try {
      const filters = getHistoryFilters();
      const rows = await fetchAllHistoryForExport(filters);
      if (!rows.length) {
        showToast("No readings match the selected filters to export.", "warn");
        return;
      }
      const headers = [
        "recorded_at",
        "work_mode",
        "fault1",
        "warning",
        "pv_w",
        "pv_v",
        "grid_w",
        "grid_v",
        "grid_hz",
        "load_w",
        "load_ratio_pct",
        "battery_soc",
        "battery_v",
        "battery_a",
        "inverter_temp",
        "battery_temp",
      ];
      const lines = [headers.join(",")];
      for (const row of rows) {
        lines.push(
          headers
            .map((header) => {
              const value = row[header];
              if (header === "warning" && Array.isArray(value)) {
                return csvCell(JSON.stringify(value));
              }
              return csvCell(value ?? "");
            })
            .join(","),
        );
      }
      const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = historyExportFilename(filters);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`Exported ${formatNumber(rows.length, 0)} readings.`);
    } catch (error) {
      console.error("History CSV export failed:", error);
      showToast("Failed to load history for export. Try again.", "error");
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = originalLabel;
      }
    }
  }

  function bindEvents() {
    byId("open-history-button")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setView("history");
    });
    byId("history-warning-shortcut")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setHistoryAlertFilter("warnings", false);
      setView("history");
    });
    byId("back-to-dashboard")?.addEventListener("click", () => setView("dashboard"));
    byId("export-csv-button")?.addEventListener("click", exportHistoryCsv);
    byId("history-prev-page")?.addEventListener("click", () => loadHistoryPage(state.historyPage - 1));
    byId("history-next-page")?.addEventListener("click", () => loadHistoryPage(state.historyPage + 1));

    byId("history-alert-tabs")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-history-alert-filter]");
      if (!button) return;
      const nextFilter = normalizeHistoryAlertFilter(
        button.getAttribute("data-history-alert-filter"),
      );
      if (nextFilter === state.historyAlertFilter) return;
      setHistoryAlertFilter(nextFilter);
    });

    byId("history-table-body")?.addEventListener("click", (event) => {
      const toggle = event.target.closest("[data-alert-toggle]");
      if (!toggle) return;
      const detailId = toggle.getAttribute("aria-controls");
      const detail = detailId ? document.getElementById(detailId) : null;
      if (!detail) return;
      const isExpanded = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", isExpanded ? "false" : "true");
      detail.hidden = isExpanded;
    });

    const onFilterChange = () => {
      const isCustom = byId("history-range-filter")?.value === "custom";
      const fromWrap = byId("history-from-wrap");
      const toWrap = byId("history-to-wrap");
      if (fromWrap) fromWrap.hidden = !isCustom;
      if (toWrap) toWrap.hidden = !isCustom;
      state.historyPage = 1;
      loadHistoryPage(1);
    };
    ["history-range-filter", "history-from", "history-to", "history-mode-filter", "history-watt-filter"].forEach(
      (id) => byId(id)?.addEventListener("change", onFilterChange),
    );

    els.syncButton.addEventListener("click", requestSync);
    els.errorRetry.addEventListener("click", () => {
      refreshLive(true);
      if (state.history.rows.length === 0) loadHistory();
    });

    els.timeframeControl.addEventListener("click", (event) => {
      const button = event.target.closest("[data-timeframe]");
      if (!button) return;
      setTimeframe(button.getAttribute("data-timeframe"));
    });

    els.themeButton.addEventListener("click", (event) => {
      event.stopPropagation();
      openPopover(els.themePopover, els.themeButton);
    });

    els.themeOptions.addEventListener("click", (event) => {
      const button = event.target.closest("[data-theme-option]");
      if (!button) return;
      applyTheme(button.getAttribute("data-theme-option"));
      closePopovers();
    });

    els.notificationsButton.addEventListener("click", (event) => {
      event.stopPropagation();
      renderAlerts();
      openPopover(els.notificationsPopover, els.notificationsButton);
    });
    els.notificationsClose.addEventListener("click", closePopovers);

    els.settingsButton.addEventListener("click", openSettings);
    els.settingsClose.addEventListener("click", closeSettings);
    els.settingsCancel.addEventListener("click", closeSettings);
    els.settingsReset.addEventListener("click", resetSettings);
    els.settingsForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitSettings();
    });

    document.addEventListener("click", (event) => {
      if (
        !event.target.closest(".popover") &&
        !event.target.closest("#theme-button") &&
        !event.target.closest("#notifications-button")
      ) {
        closePopovers();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closePopovers();
    });
    window.addEventListener("resize", () => {
      const xTicks = state.chart?.options?.scales?.x?.ticks;
      const xTickLimit = window.innerWidth <= 600 ? 4 : 7;
      if (xTicks && xTicks.maxTicksLimit !== xTickLimit) {
        xTicks.maxTicksLimit = xTickLimit;
        state.chart.update("none");
      }
      if (!els.themePopover.hidden) {
        openPopover(els.themePopover, els.themeButton);
      } else if (!els.notificationsPopover.hidden) {
        openPopover(els.notificationsPopover, els.notificationsButton);
      }
    });

    document.querySelectorAll(".flow-node").forEach((node) => {
      const activate = () => focusKpi(node.getAttribute("data-node-target"));
      node.addEventListener("click", activate);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      });
    });
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  function init() {
    bindEvents();
    loadSettings();
    let storedTheme = "dark";
    try {
      storedTheme = localStorage.getItem(STORAGE_THEME) || "dark";
    } catch (_) {}
    applyTheme(storedTheme, false);
    renderHistoryAlertTabs();
    renderTodayAlertBadge();
    setRealtimeStatus("connecting");
    renderAll();

    if (!config.supabaseUrl || !config.supabaseKey) {
      showError(
        "Supabase configuration is missing. Add supabaseUrl and supabaseKey to dashboard/config.js.",
      );
      setRealtimeStatus("disconnected");
      return;
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      showError(
        "The Supabase client failed to load. Check your network connection and reload the page.",
      );
      setRealtimeStatus("disconnected");
      return;
    }
    try {
      state.supabase = window.supabase.createClient(
        config.supabaseUrl,
        config.supabaseKey,
        {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
          },
        },
      );
    } catch (error) {
      console.error("Supabase client initialization failed:", error);
      showError("Supabase configuration is invalid. Check dashboard/config.js.");
      setRealtimeStatus("disconnected");
      return;
    }

    initChart();
    refreshLive();
    loadHistory();
    subscribeRealtime();
    if (window.location.hash === "#history") {
      setView("history");
    }

    window.setInterval(() => {
      renderHeaderStatus();
      updateSyncButton();
    }, 1000);
    window.setInterval(() => {
      renderFlow(state.latest);
      renderAlerts();
    }, 15000);
    window.setInterval(
      () => refreshLive(),
      Math.max(15000, Number(config.refreshIntervalMs) || 45000),
    );
    window.setInterval(() => autoSync(), 5 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshLive();
    });
    window.addEventListener("online", () => refreshLive());
  }

  registerServiceWorker();
  init();
})();
