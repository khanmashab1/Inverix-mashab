(() => {
  "use strict";

  const config = Object.assign(
    {
      supabaseUrl: "",
      supabaseKey: "",
      liveMaxAgeMinutes: 15,
      staleMaxAgeMinutes: 60,
      historyHours: 24,
      recentRows: 10,
      refreshIntervalMs: 45000,
      maxHistoryRows: 2000,
    },
    window.INVERTER_DASHBOARD_CONFIG || {},
  );

  const TELEMETRY_COLUMNS = [
    "id",
    "recorded_at",
    "source",
    "pv_power_w",
    "pv_voltage_v",
    "grid_power_w",
    "grid_voltage_v",
    "grid_frequency_hz",
    "load_power_w",
    "load_percent",
    "battery_voltage_v",
    "battery_soc_pct",
    "battery_current_a",
    "inverter_temp_c",
    "inverter_mode",
    "fault_code",
  ].join(",");
  const LATEST_COLUMNS = `${TELEMETRY_COLUMNS},minutes_since_last_update`;

  const MODE_INFO = {
    L: { name: "Line mode", description: "Grid / utility source is active" },
    B: { name: "Battery mode", description: "Battery is supplying the load" },
    S: { name: "Standby mode", description: "Standby or power-saving state" },
    F: { name: "Fault mode", description: "Inverter has flagged a fault state" },
    C: { name: "Charge mode", description: "Battery charging is in progress" },
  };

  const SOURCE_LABELS = {
    tumcapp_cloud: "Tumcapp cloud",
    demo: "Demo generator",
  };

  const REALTIME_VIEW = {
    connected: {
      pill: "Realtime on",
      ribbon: "Connected",
      title: "Supabase Realtime is connected",
    },
    connecting: {
      pill: "Connecting",
      ribbon: "Connecting\u2026",
      title: "Connecting to Supabase Realtime",
    },
    reconnecting: {
      pill: "Reconnecting",
      ribbon: "Reconnecting\u2026",
      title: "Realtime is reconnecting while polling continues",
    },
    disconnected: {
      pill: "Realtime off",
      ribbon: "Disconnected",
      title: "Realtime is disconnected; polling fallback stays active",
    },
  };

  const HTML_ESCAPES = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };

  const snapshotTimeFormatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const fullTimeFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: "full",
    timeStyle: "long",
  });
  const tooltipTimeFormatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const axisTimeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const tableTimeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const tableDateFormatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  });

  const numberFormatters = new Map();

  const state = {
    supabase: null,
    channel: null,
    charts: { power: null, battery: null },
    chartsAvailable: false,
    latest: null,
    latestAge: null,
    readings: [],
    seenIds: new Set(),
    seenTimes: new Set(),
    realtimeStatus: "connecting",
    refreshInFlight: false,
    refreshQueued: false,
    manualQueued: false,
    highlightId: null,
    highlightTimer: null,
  };

  const els = {
    statusBadge: document.getElementById("status-badge"),
    statusLabel: document.getElementById("status-label"),
    refreshButton: document.getElementById("refresh-button"),
    realtimePill: document.getElementById("realtime-pill"),
    realtimeText: document.getElementById("realtime-text"),
    realtimeState: document.getElementById("realtime-state"),
    errorBanner: document.getElementById("error-banner"),
    errorMessage: document.getElementById("error-message"),
    errorRetry: document.getElementById("error-retry"),
    faultBanner: document.getElementById("fault-banner"),
    faultCode: document.getElementById("fault-code"),
    modeCode: document.getElementById("mode-code"),
    modeName: document.getElementById("mode-name"),
    modeDescription: document.getElementById("mode-description"),
    lastUpdateAbsolute: document.getElementById("last-update-absolute"),
    lastUpdateRelative: document.getElementById("last-update-relative"),
    sourceValue: document.getElementById("source-value"),
    sampleCount: document.getElementById("sample-count"),
    kpiPvPower: document.getElementById("kpi-pv-power"),
    kpiPvVoltage: document.getElementById("kpi-pv-voltage"),
    kpiGridPower: document.getElementById("kpi-grid-power"),
    kpiGridDetail: document.getElementById("kpi-grid-detail"),
    kpiLoadPower: document.getElementById("kpi-load-power"),
    kpiLoadPercent: document.getElementById("kpi-load-percent"),
    kpiBatterySoc: document.getElementById("kpi-battery-soc"),
    kpiBatteryProgress: document.getElementById("kpi-battery-progress"),
    kpiBatteryBar: document.getElementById("kpi-battery-bar"),
    kpiBatteryVoltage: document.getElementById("kpi-battery-voltage"),
    kpiBatteryFlowLabel: document.getElementById("kpi-battery-flow-label"),
    kpiBatteryCurrent: document.getElementById("kpi-battery-current"),
    kpiTempValue: document.getElementById("kpi-temp-value"),
    kpiTempStatus: document.getElementById("kpi-temp-status"),
    powerChart: document.getElementById("power-chart"),
    powerEmpty: document.getElementById("power-empty"),
    batteryChart: document.getElementById("battery-chart"),
    batteryEmpty: document.getElementById("battery-empty"),
    tableCount: document.getElementById("table-count"),
    readingsBody: document.getElementById("readings-body"),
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

  function describeBatteryCurrent(value) {
    const current = toNumber(value);
    if (current === null) {
      return {
        label: "Current",
        text: "\u2014",
        className: "is-idle",
        shortFlow: "",
      };
    }
    if (current > 0.05) {
      return {
        label: "Charging",
        text: `+${formatNumber(current, 1)} A`,
        className: "is-charging",
        shortFlow: "charging",
      };
    }
    if (current < -0.05) {
      return {
        label: "Discharging",
        text: `-${formatNumber(Math.abs(current), 1)} A`,
        className: "is-discharging",
        shortFlow: "discharging",
      };
    }
    return {
      label: "Idle",
      text: "0.0 A",
      className: "is-idle",
      shortFlow: "idle",
    };
  }

  function temperatureState(value) {
    const temperature = toNumber(value);
    if (temperature === null) {
      return { label: "No sensor", className: "" };
    }
    if (temperature >= 70) {
      return { label: "Hot", className: "temp-hot" };
    }
    if (temperature >= 55) {
      return { label: "Warm", className: "temp-warm" };
    }
    return { label: "Normal", className: "temp-normal" };
  }

  function normalizeReading(row) {
    if (!row || typeof row !== "object") return null;
    const time = new Date(row.recorded_at).getTime();
    if (!Number.isFinite(time)) return null;
    return { ...row, _time: time };
  }

  function idKey(reading) {
    return reading && reading.id !== null && reading.id !== undefined
      ? String(reading.id)
      : null;
  }

  function rebuildSeenSets() {
    state.seenIds = new Set();
    state.seenTimes = new Set();
    for (const reading of state.readings) {
      const key = idKey(reading);
      if (key !== null) state.seenIds.add(key);
      state.seenTimes.add(reading._time);
    }
  }

  function addReading(row) {
    const reading = normalizeReading(row);
    if (!reading) return null;
    const key = idKey(reading);
    if (key !== null && state.seenIds.has(key)) return null;
    if (state.seenTimes.has(reading._time)) return null;
    if (key !== null) state.seenIds.add(key);
    state.seenTimes.add(reading._time);
    state.readings.push(reading);
    state.readings.sort(
      (left, right) =>
        left._time - right._time || Number(left.id || 0) - Number(right.id || 0),
    );
    return reading;
  }

  function pruneReadings() {
    const cutoff = Date.now() - Number(config.historyHours) * 3600 * 1000;
    let next = state.readings.filter((reading) => reading._time >= cutoff);
    const maxRows = Math.max(1, Number(config.maxHistoryRows) || 2000);
    if (next.length > maxRows) next = next.slice(-maxRows);
    if (next.length !== state.readings.length) {
      state.readings = next;
      rebuildSeenSets();
    }
  }

  function computeAgeMinutes() {
    if (!state.latest) return null;
    if (state.latestAge && Number.isFinite(state.latestAge.baseMinutes)) {
      const elapsed = Math.max(0, Date.now() - state.latestAge.at) / 60000;
      return state.latestAge.baseMinutes + elapsed;
    }
    return (Date.now() - state.latest._time) / 60000;
  }

  function getStatus() {
    if (!state.latest) {
      return { key: "offline", label: "OFFLINE", ageMinutes: null };
    }
    const ageMinutes = computeAgeMinutes();
    if (ageMinutes < -2) {
      return { key: "offline", label: "OFFLINE", ageMinutes, future: true };
    }
    if (ageMinutes <= Number(config.liveMaxAgeMinutes)) {
      return { key: "live", label: "LIVE", ageMinutes };
    }
    if (ageMinutes <= Number(config.staleMaxAgeMinutes)) {
      return { key: "stale", label: "STALE", ageMinutes };
    }
    return { key: "offline", label: "OFFLINE", ageMinutes };
  }

  function formatRelativeAge(ageMinutes) {
    if (ageMinutes === null) return "Waiting for first poll";
    if (ageMinutes < -2) {
      return `Snapshot is ${Math.ceil(Math.abs(ageMinutes))} min in the future`;
    }
    if (ageMinutes < 1) return "Updated just now";
    if (ageMinutes < 60) return `Updated ${Math.floor(ageMinutes)} min ago`;
    const hours = Math.floor(ageMinutes / 60);
    if (hours < 24) {
      const minutes = Math.floor(ageMinutes % 60);
      return minutes > 0
        ? `Updated ${hours} h ${minutes} min ago`
        : `Updated ${hours} h ago`;
    }
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return remainingHours > 0
      ? `Updated ${days} d ${remainingHours} h ago`
      : `Updated ${days} d ago`;
  }

  function renderFreshness() {
    const status = getStatus();
    const liveLimit = Number(config.liveMaxAgeMinutes);
    const staleLimit = Number(config.staleMaxAgeMinutes);

    els.statusBadge.className = `status-badge status-${status.key}`;
    setText(els.statusLabel, status.label);
    els.statusBadge.title = status.future
      ? "Latest snapshot is timestamped in the future. Check the device or dashboard clock."
      : `LIVE: up to ${liveLimit} min old. STALE: up to ${staleLimit} min old. OFFLINE: older or no data.`;
    els.statusBadge.setAttribute(
      "aria-label",
      `Telemetry status: ${status.label}${
        status.ageMinutes === null ? "" : `, ${formatRelativeAge(status.ageMinutes)}`
      }`,
    );

    if (state.latest) {
      const date = new Date(state.latest.recorded_at);
      setText(els.lastUpdateAbsolute, snapshotTimeFormatter.format(date));
      els.lastUpdateAbsolute.title = fullTimeFormatter.format(date);
      setText(els.lastUpdateRelative, formatRelativeAge(status.ageMinutes));

      const rawSource = state.latest.source ? String(state.latest.source) : "";
      setText(els.sourceValue, SOURCE_LABELS[rawSource] || rawSource || "\u2014");
      els.sourceValue.title = rawSource;
    } else {
      setText(els.lastUpdateAbsolute, "\u2014");
      els.lastUpdateAbsolute.removeAttribute("title");
      setText(els.lastUpdateRelative, "Waiting for first poll");
      setText(els.sourceValue, "\u2014");
      els.sourceValue.removeAttribute("title");
    }

    const count = state.readings.length;
    const snapshotLabel = `${formatNumber(count, 0)} snapshot${
      count === 1 ? "" : "s"
    } in last 24 h`;
    setText(els.sampleCount, snapshotLabel);
    setText(els.tableCount, snapshotLabel);
  }

  function renderMode() {
    const rawMode =
      state.latest && state.latest.inverter_mode !== null && state.latest.inverter_mode !== undefined
        ? String(state.latest.inverter_mode).trim().toUpperCase()
        : "";
    const info =
      MODE_INFO[rawMode] ||
      (rawMode
        ? { name: `Mode ${rawMode}`, description: "Reported by the inverter" }
        : {
            name: "Waiting for telemetry",
            description: "No snapshot has been received yet",
          });

    setText(els.modeCode, rawMode ? rawMode.slice(0, 2) : "\u2014");
    els.modeCode.dataset.mode = rawMode;
    els.modeCode.title = rawMode ? `Work mode: ${rawMode}` : "";
    setText(els.modeName, info.name);
    setText(els.modeDescription, info.description);
  }

  function renderKpis() {
    const latest = state.latest;
    const pvPower = toNumber(latest?.pv_power_w);
    const pvVoltage = toNumber(latest?.pv_voltage_v);
    const gridPower = toNumber(latest?.grid_power_w);
    const gridVoltage = toNumber(latest?.grid_voltage_v);
    const gridFrequency = toNumber(latest?.grid_frequency_hz);
    const loadPower = toNumber(latest?.load_power_w);
    const loadPercent = toNumber(latest?.load_percent);
    const batterySoc = toNumber(latest?.battery_soc_pct);
    const batteryVoltage = toNumber(latest?.battery_voltage_v);
    const batteryCurrent = describeBatteryCurrent(latest?.battery_current_a);
    const temperature = toNumber(latest?.inverter_temp_c);
    const tempState = temperatureState(temperature);

    setText(els.kpiPvPower, pvPower === null ? "\u2014" : formatNumber(pvPower, 0));
    setText(els.kpiPvVoltage, formatWithUnit(pvVoltage, 1, "V"));

    setText(els.kpiGridPower, gridPower === null ? "\u2014" : formatNumber(gridPower, 0));
    const supplyParts = [];
    if (gridVoltage !== null) supplyParts.push(`${formatNumber(gridVoltage, 1)} V`);
    if (gridFrequency !== null) supplyParts.push(`${formatNumber(gridFrequency, 1)} Hz`);
    setText(els.kpiGridDetail, supplyParts.length ? supplyParts.join(" \u00b7 ") : "\u2014");

    setText(els.kpiLoadPower, loadPower === null ? "\u2014" : formatNumber(loadPower, 0));
    setText(els.kpiLoadPercent, formatPercent(loadPercent, 1));

    setText(els.kpiBatterySoc, batterySoc === null ? "\u2014" : formatNumber(batterySoc, 1));
    const batteryWidth = batterySoc === null ? 0 : Math.max(0, Math.min(100, batterySoc));
    els.kpiBatteryBar.style.width = `${batteryWidth}%`;
    els.kpiBatteryBar.className = "kpi-progress-bar";
    if (batterySoc !== null) {
      if (batterySoc < 20) els.kpiBatteryBar.classList.add("level-low");
      else if (batterySoc < 50) els.kpiBatteryBar.classList.add("level-mid");
      else els.kpiBatteryBar.classList.add("level-good");
    }
    els.kpiBatteryProgress.setAttribute("aria-valuenow", String(Math.round(batteryWidth)));
    setText(els.kpiBatteryVoltage, formatWithUnit(batteryVoltage, 1, "V"));
    setText(els.kpiBatteryFlowLabel, batteryCurrent.label);
    setText(els.kpiBatteryCurrent, batteryCurrent.text);
    els.kpiBatteryCurrent.className = batteryCurrent.className;
    els.kpiBatteryFlowLabel.title =
      "Positive current is charging; negative current is discharging";

    setText(els.kpiTempValue, temperature === null ? "\u2014" : formatNumber(temperature, 1));
    setText(els.kpiTempStatus, tempState.label);
    els.kpiTempStatus.className = tempState.className;
  }

  function renderFaultBanner() {
    const rawFault = state.latest?.fault_code;
    const faultText = rawFault === null || rawFault === undefined ? "" : String(rawFault).trim();
    const hasFault =
      faultText !== "" &&
      faultText !== "0" &&
      faultText.toLowerCase() !== "null" &&
      faultText.toLowerCase() !== "none";

    if (hasFault) {
      setText(els.faultCode, faultText);
      els.faultBanner.hidden = false;
    } else {
      setText(els.faultCode, "\u2014");
      els.faultBanner.hidden = true;
    }
  }

  function createPowerGradient(context) {
    const chart = context.chart;
    const area = chart.chartArea;
    if (!area) return "rgba(251, 191, 36, 0.12)";
    const gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    gradient.addColorStop(0, "rgba(251, 191, 36, 0.22)");
    gradient.addColorStop(1, "rgba(251, 191, 36, 0.01)");
    return gradient;
  }

  function createSocGradient(context) {
    const chart = context.chart;
    const area = chart.chartArea;
    if (!area) return "rgba(52, 211, 153, 0.12)";
    const gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    gradient.addColorStop(0, "rgba(52, 211, 153, 0.2)");
    gradient.addColorStop(1, "rgba(52, 211, 153, 0.01)");
    return gradient;
  }

  function baseChartOptions() {
    return {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      animation: { duration: 350 },
      layout: { padding: { top: 4, right: 4, left: 0, bottom: 0 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "rgba(8, 17, 25, 0.96)",
          borderColor: "rgba(148, 163, 184, 0.22)",
          borderWidth: 1,
          padding: 12,
          cornerRadius: 10,
          titleColor: "#e8f2f6",
          bodyColor: "#c0d1dc",
          titleFont: { family: '"Manrope", sans-serif', size: 12, weight: "700" },
          bodyFont: { family: '"JetBrains Mono", monospace', size: 12, weight: "500" },
          bodySpacing: 5,
          displayColors: true,
          boxWidth: 8,
          boxHeight: 8,
          boxPadding: 4,
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { display: false },
          ticks: {
            autoSkip: true,
            maxRotation: 0,
            padding: 8,
            color: "#7f97a6",
            font: { size: 11 },
            callback(value) {
              const rawLabel = this.getLabelForValue(value);
              const date = new Date(rawLabel);
              return Number.isFinite(date.getTime())
                ? axisTimeFormatter.format(date)
                : rawLabel;
            },
          },
        },
      },
    };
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

  function initCharts() {
    if (!window.Chart) {
      els.powerEmpty.querySelector("strong").textContent = "Chart library unavailable";
      els.powerEmpty.querySelector("span").textContent =
        "Check your network connection and reload the page.";
      els.batteryEmpty.querySelector("strong").textContent = "Chart library unavailable";
      els.batteryEmpty.querySelector("span").textContent =
        "Check your network connection and reload the page.";
      return;
    }

    const Chart = window.Chart;
    Chart.defaults.font.family = '"Manrope", ui-sans-serif, system-ui, sans-serif';
    Chart.defaults.font.size = 11;
    Chart.defaults.color = "#839baa";
    Chart.defaults.borderColor = "rgba(148, 163, 184, 0.08)";

    const sharedOptions = baseChartOptions();

    state.charts.power = new Chart(els.powerChart.getContext("2d"), {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "PV",
            data: [],
            borderColor: "#fbbf24",
            backgroundColor: createPowerGradient,
            fill: true,
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: "#0a1620",
            pointHoverBackgroundColor: "#fbbf24",
            pointBackgroundColor: "#fbbf24",
            pointBorderColor: "#0a1620",
            unit: "W",
            decimals: 0,
          },
          {
            label: "Grid",
            data: [],
            borderColor: "#38bdf8",
            backgroundColor: "transparent",
            fill: false,
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: "#0a1620",
            pointHoverBackgroundColor: "#38bdf8",
            pointBackgroundColor: "#38bdf8",
            pointBorderColor: "#0a1620",
            unit: "W",
            decimals: 0,
          },
          {
            label: "Load",
            data: [],
            borderColor: "#a78bfa",
            backgroundColor: "transparent",
            fill: false,
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: "#0a1620",
            pointHoverBackgroundColor: "#a78bfa",
            pointBackgroundColor: "#a78bfa",
            pointBorderColor: "#0a1620",
            unit: "W",
            decimals: 0,
          },
        ],
      },
      options: {
        ...sharedOptions,
        plugins: {
          ...sharedOptions.plugins,
          tooltip: {
            ...sharedOptions.plugins.tooltip,
            callbacks: {
              title(items) {
                if (!items.length) return "";
                const date = new Date(items[0].label);
                return Number.isFinite(date.getTime())
                  ? tooltipTimeFormatter.format(date)
                  : items[0].label;
              },
              label(context) {
                const dataset = context.dataset;
                return ` ${dataset.label}: ${formatNumber(
                  context.parsed.y,
                  dataset.decimals,
                )} ${dataset.unit}`;
              },
            },
          },
        },
        scales: {
          ...sharedOptions.scales,
          x: {
            ...sharedOptions.scales.x,
            ticks: { ...sharedOptions.scales.x.ticks, maxTicksLimit: 7 },
          },
          y: {
            beginAtZero: true,
            grace: "8%",
            border: { display: false },
            grid: { color: "rgba(148, 163, 184, 0.08)", drawTicks: false },
            ticks: {
              maxTicksLimit: 6,
              padding: 8,
              color: "#7f97a6",
              font: { size: 11 },
              callback(value) {
                return formatAxisWatts(value);
              },
            },
          },
        },
      },
    });

    state.charts.battery = new Chart(els.batteryChart.getContext("2d"), {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "SOC",
            data: [],
            borderColor: "#34d399",
            backgroundColor: createSocGradient,
            fill: true,
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: "#0a1620",
            pointHoverBackgroundColor: "#34d399",
            pointBackgroundColor: "#34d399",
            pointBorderColor: "#0a1620",
            yAxisID: "y",
            unit: "%",
            decimals: 1,
          },
          {
            label: "Voltage",
            data: [],
            borderColor: "#fb7185",
            backgroundColor: "transparent",
            fill: false,
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: "#0a1620",
            pointHoverBackgroundColor: "#fb7185",
            pointBackgroundColor: "#fb7185",
            pointBorderColor: "#0a1620",
            yAxisID: "y1",
            unit: "V",
            decimals: 2,
          },
        ],
      },
      options: {
        ...sharedOptions,
        plugins: {
          ...sharedOptions.plugins,
          tooltip: {
            ...sharedOptions.plugins.tooltip,
            callbacks: {
              title(items) {
                if (!items.length) return "";
                const date = new Date(items[0].label);
                return Number.isFinite(date.getTime())
                  ? tooltipTimeFormatter.format(date)
                  : items[0].label;
              },
              label(context) {
                const dataset = context.dataset;
                return ` ${dataset.label}: ${formatNumber(
                  context.parsed.y,
                  dataset.decimals,
                )} ${dataset.unit}`;
              },
            },
          },
        },
        scales: {
          ...sharedOptions.scales,
          x: {
            ...sharedOptions.scales.x,
            ticks: { ...sharedOptions.scales.x.ticks, maxTicksLimit: 6 },
          },
          y: {
            min: 0,
            max: 100,
            position: "left",
            border: { display: false },
            grid: { color: "rgba(148, 163, 184, 0.08)", drawTicks: false },
            ticks: {
              stepSize: 25,
              padding: 8,
              color: "#7f97a6",
              font: { size: 11 },
              callback(value) {
                return `${Math.round(Number(value))}%`;
              },
            },
          },
          y1: {
            beginAtZero: false,
            grace: "12%",
            position: "right",
            border: { display: false },
            grid: { drawOnChartArea: false, drawTicks: false },
            ticks: {
              maxTicksLimit: 6,
              padding: 8,
              color: "#7f97a6",
              font: { size: 11 },
              callback(value) {
                return `${formatNumber(value, 1)} V`;
              },
            },
          },
        },
      },
    });

    state.chartsAvailable = true;
  }

  function updateSeries(chart, labels, seriesList) {
    if (!chart) return;
    const hadData = Array.isArray(chart.data.labels) && chart.data.labels.length > 0;
    const pointRadius = labels.length > 0 && labels.length <= 2 ? 3 : 0;
    chart.data.labels = labels;
    seriesList.forEach((values, index) => {
      const dataset = chart.data.datasets[index];
      if (!dataset) return;
      dataset.data = values;
      dataset.pointRadius = pointRadius;
    });
    chart.update(hadData ? "none" : undefined);
  }

  function renderCharts() {
    if (!state.chartsAvailable) {
      els.powerEmpty.hidden = false;
      els.batteryEmpty.hidden = false;
      return;
    }

    const rows = state.readings;
    const labels = rows.map((reading) => new Date(reading._time).toISOString());
    const hasRows = rows.length > 0;

    els.powerEmpty.hidden = hasRows;
    els.batteryEmpty.hidden = hasRows;

    updateSeries(state.charts.power, labels, [
      rows.map((reading) => toNumber(reading.pv_power_w)),
      rows.map((reading) => toNumber(reading.grid_power_w)),
      rows.map((reading) => toNumber(reading.load_power_w)),
    ]);

    updateSeries(state.charts.battery, labels, [
      rows.map((reading) => toNumber(reading.battery_soc_pct)),
      rows.map((reading) => toNumber(reading.battery_voltage_v)),
    ]);
  }

  function readingRowHtml(reading) {
    const date = new Date(reading._time);
    const id = idKey(reading);
    const isNew = state.highlightId !== null && String(state.highlightId) === id;
    const rawMode =
      reading.inverter_mode === null || reading.inverter_mode === undefined
        ? ""
        : String(reading.inverter_mode).trim().toUpperCase();
    const modeHtml = rawMode
      ? `<span class="mode-pill" data-mode="${escapeHtml(rawMode)}">${escapeHtml(rawMode)}</span>`
      : `<span class="fault-none">\u2014</span>`;

    const rawFault =
      reading.fault_code === null || reading.fault_code === undefined
        ? ""
        : String(reading.fault_code).trim();
    const hasFault =
      rawFault !== "" &&
      rawFault !== "0" &&
      rawFault.toLowerCase() !== "none" &&
      rawFault.toLowerCase() !== "null";
    const faultHtml = hasFault
      ? `<span class="fault-tag">${escapeHtml(rawFault)}</span>`
      : `<span class="fault-none">None</span>`;

    const voltage = toNumber(reading.battery_voltage_v);
    const current = describeBatteryCurrent(reading.battery_current_a);
    const currentSub = current.shortFlow
      ? `<span class="cell-sub ${current.className}">${escapeHtml(current.text)} ${escapeHtml(current.shortFlow)}</span>`
      : "";
    const temperature = toNumber(reading.inverter_temp_c);
    const pvPower = toNumber(reading.pv_power_w);
    const gridPower = toNumber(reading.grid_power_w);
    const loadPower = toNumber(reading.load_power_w);
    const soc = toNumber(reading.battery_soc_pct);

    return `<tr${isNew ? ' class="is-new"' : ""}>
      <td><time datetime="${escapeHtml(reading.recorded_at)}" title="${escapeHtml(fullTimeFormatter.format(date))}"><span class="cell-time">${escapeHtml(tableTimeFormatter.format(date))}</span><span class="cell-date">${escapeHtml(tableDateFormatter.format(date))}</span></time></td>
      <td>${modeHtml}</td>
      <td class="num">${pvPower === null ? "\u2014" : formatNumber(pvPower, 0)}</td>
      <td class="num">${gridPower === null ? "\u2014" : formatNumber(gridPower, 0)}</td>
      <td class="num">${loadPower === null ? "\u2014" : formatNumber(loadPower, 0)}</td>
      <td class="num"><span class="cell-main">${voltage === null ? "\u2014" : `${formatNumber(voltage, 1)} V`}</span>${currentSub}</td>
      <td class="num">${soc === null ? "\u2014" : `${formatNumber(soc, 1)}%`}</td>
      <td class="num">${temperature === null ? "\u2014" : `${formatNumber(temperature, 1)}\u00b0`}</td>
      <td>${faultHtml}</td>
    </tr>`;
  }

  function renderTable() {
    const recentLimit = Math.max(1, Number(config.recentRows) || 10);
    const rows = [...state.readings]
      .sort((left, right) => right._time - left._time)
      .slice(0, recentLimit);
    if (!rows.length && state.latest) rows.push(state.latest);

    if (!rows.length) {
      els.readingsBody.innerHTML =
        '<tr><td colspan="9" class="table-empty">No telemetry snapshots yet. The first poll will appear here.</td></tr>';
      return;
    }
    els.readingsBody.innerHTML = rows.map(readingRowHtml).join("");
  }

  function renderAll() {
    renderFreshness();
    renderMode();
    renderKpis();
    renderFaultBanner();
    renderCharts();
    renderTable();
  }

  function setRealtimeStatus(status) {
    const key = REALTIME_VIEW[status] ? status : "connecting";
    state.realtimeStatus = key;
    const view = REALTIME_VIEW[key];
    els.realtimePill.dataset.state = key;
    els.realtimePill.title = view.title;
    setText(els.realtimeText, view.pill);
    setText(els.realtimeState, view.ribbon);
  }

  function showError(message) {
    setText(els.errorMessage, message);
    els.errorBanner.hidden = false;
  }

  function clearError() {
    els.errorBanner.hidden = true;
  }

  function setRefreshLoading(loading) {
    els.refreshButton.disabled = loading;
    els.refreshButton.classList.toggle("is-loading", loading);
    els.refreshButton.setAttribute("aria-busy", loading ? "true" : "false");
  }

  async function refreshAll(manual = false) {
    if (!state.supabase) return;
    if (state.refreshInFlight) {
      state.refreshQueued = true;
      state.manualQueued = state.manualQueued || manual;
      return;
    }

    state.refreshInFlight = true;
    setRefreshLoading(manual);

    try {
      const cutoffIso = new Date(
        Date.now() - Number(config.historyHours) * 3600 * 1000,
      ).toISOString();
      const [latestResult, historyResult] = await Promise.all([
        state.supabase
          .from("latest_inverter_status")
          .select(LATEST_COLUMNS)
          .limit(1),
        state.supabase
          .from("inverter_telemetry")
          .select(TELEMETRY_COLUMNS)
          .gte("recorded_at", cutoffIso)
          .order("recorded_at", { ascending: false })
          .limit(Math.max(1, Number(config.maxHistoryRows) || 2000)),
      ]);

      if (latestResult.error) throw latestResult.error;
      if (historyResult.error) throw historyResult.error;

      const latestFromView = normalizeReading(latestResult.data?.[0]);
      const historyRows = (historyResult.data || [])
        .map(normalizeReading)
        .filter(Boolean);

      for (const row of historyRows) addReading(row);
      pruneReadings();

      if (
        latestFromView &&
        (!state.latest || latestFromView._time >= state.latest._time)
      ) {
        state.latest = latestFromView;
        const serverAge = toNumber(latestFromView.minutes_since_last_update);
        const computedAge = (Date.now() - latestFromView._time) / 60000;
        state.latestAge = {
          baseMinutes: serverAge === null ? computedAge : serverAge,
          at: Date.now(),
        };
      } else if (!state.latest && state.readings.length > 0) {
        state.latest = state.readings[state.readings.length - 1];
        state.latestAge = null;
      } else if (!latestFromView && state.readings.length === 0) {
        state.latest = null;
        state.latestAge = null;
      }

      clearError();
      renderAll();
    } catch (error) {
      console.error("Telemetry refresh failed:", error);
      showError(
        "Telemetry could not be refreshed from Supabase. Retrying automatically.",
      );
    } finally {
      state.refreshInFlight = false;
      setRefreshLoading(false);
      if (state.refreshQueued) {
        const nextManual = state.manualQueued;
        state.refreshQueued = false;
        state.manualQueued = false;
        refreshAll(nextManual);
      }
    }
  }

  function handleRealtimeInsert(payload) {
    const incoming = normalizeReading(payload?.new);
    if (!incoming) return;
    const added = addReading(incoming);
    if (!added) return;
    pruneReadings();

    if (!state.latest || incoming._time >= state.latest._time) {
      state.latest = incoming;
      state.latestAge = null;
    }

    state.highlightId = idKey(incoming);
    if (state.highlightTimer) window.clearTimeout(state.highlightTimer);
    state.highlightTimer = window.setTimeout(() => {
      state.highlightId = null;
      renderTable();
    }, 2900);

    renderAll();
  }

  function handleRealtimeStatus(status) {
    if (status === "SUBSCRIBED") {
      setRealtimeStatus("connected");
      refreshAll();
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

  function init() {
    setRealtimeStatus("connecting");
    renderAll();

    els.refreshButton.addEventListener("click", () => refreshAll(true));
    els.errorRetry.addEventListener("click", () => refreshAll(true));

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

    initCharts();
    refreshAll();
    subscribeRealtime();

    window.setInterval(renderFreshness, 15000);
    window.setInterval(
      () => refreshAll(),
      Math.max(15000, Number(config.refreshIntervalMs) || 45000),
    );

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshAll();
    });
    window.addEventListener("online", () => refreshAll());
  }

  init();
})();
