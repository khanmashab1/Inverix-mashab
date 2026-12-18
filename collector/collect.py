from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import random
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

import requests
from dotenv import load_dotenv

TUMCAPP_BASE_URL = "https://www.tumcapp.com"
LOGIN_PATH = "/app/api/mobile/user/login"
DEVICE_LIST_PATH = "/app/api/mobile/deviceUser/getMyDevice"
PARAM_SET_PATH = "/app/api/mobile/paramSet/setParam"
TELEMETRY_PATH = "/app/api/mobile/workInfo/getOneHourList"
FORCE_TRAN_SYNC_DELAY_SECONDS = 5
TUMCAPP_USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 17; Pixel 7) "
    "AppleWebKit/537.36 uni-app Html5Plus/1.0"
)
PKT = timezone(timedelta(hours=5))
CLOUD_TIMEOUT_SECONDS = 20
INGEST_TIMEOUT_SECONDS = 10
INGEST_MAX_RETRIES = 2
INGEST_ATTEMPTS = INGEST_MAX_RETRIES + 1
RETRYABLE_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}

logger = logging.getLogger("inverter-collector")


class CollectorError(RuntimeError):
    pass


def configure_logging() -> None:
    logging.Formatter.converter = time.gmtime
    level_name = (os.getenv("LOG_LEVEL") or "INFO").strip().upper()
    level = getattr(logging, level_name, logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%SZ",
    )


def load_env() -> None:
    root = Path(__file__).resolve().parent.parent
    candidates = (root / ".env", Path(__file__).resolve().parent / ".env")
    for candidate in candidates:
        if candidate.is_file():
            load_dotenv(candidate, override=False)


def require_env(name: str) -> str:
    value = (os.getenv(name) or "").strip()
    if not value:
        raise CollectorError(f"Missing required environment variable: {name}")
    return value


def resolve_password_md5() -> str:
    md5_value = (os.getenv("TUMCAPP_PASSWORD_MD5") or "").strip()
    if md5_value:
        return md5_value.lower()
    plain_password = os.getenv("TUMCAPP_PASSWORD") or ""
    if plain_password:
        return hashlib.md5(plain_password.encode("utf-8")).hexdigest()
    raise CollectorError(
        "Missing Tumcapp credentials: set TUMCAPP_PASSWORD_MD5 "
        "(preferred) or TUMCAPP_PASSWORD"
    )


def is_success_code(code: Any) -> bool:
    return not isinstance(code, bool) and str(code) == "0"


def payload_message(payload: dict[str, Any]) -> str:
    return str(payload.get("message") or "no message").strip()


def looks_like_auth_error(code: Any, message: str) -> bool:
    if str(code) in {"401", "403", "450", "45099"}:
        return True
    lowered = message.lower()
    markers = ("token", "login", "unauthorized", "expired", "auth", "登录", "过期")
    return any(marker in lowered for marker in markers)


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalize_vrt_form_value(value: Any) -> str:
    if isinstance(value, (list, tuple)):
        value = ",".join(str(item) for item in value)
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def compute_vrt(vrt_key: str, form: dict[str, Any]) -> str:
    canonical = "&".join(
        f"{key}={normalize_vrt_form_value(value)}" for key, value in form.items()
    )
    checksum = sum(ord(char) for char in canonical)
    digest = sha256_hex(str(checksum))
    return sha256_hex(f"{vrt_key}{digest[-8:]}{digest[:8]}")


def response_snippet(response: requests.Response) -> str:
    text = (response.text or "").strip().replace("\n", " ")
    return text[:300] if text else "empty response body"


class TumcappClient:
    def __init__(
        self,
        *,
        username: str,
        password_md5: str,
        login_vrt: str,
        base_url: str = TUMCAPP_BASE_URL,
        session: requests.Session | None = None,
    ) -> None:
        self.username = username
        self.password_md5 = password_md5
        self.login_vrt = login_vrt
        self.base_url = base_url.rstrip("/")
        self.session = session or requests.Session()
        self.token = ""
        self.vrt_key = ""
        self.login_count = 0

    def _absorb_token_header(self, response: requests.Response) -> None:
        header_token = (response.headers.get("token") or "").strip()
        if header_token and header_token != self.token:
            had_token = bool(self.token)
            self.token = header_token
            if had_token:
                logger.info("Applied refreshed Tumcapp token from response header")

    def _parse_json(
        self, response: requests.Response, label: str
    ) -> dict[str, Any]:
        try:
            payload = response.json()
        except ValueError as exc:
            raise CollectorError(
                f"Tumcapp {label} returned non-JSON content "
                f"(HTTP {response.status_code}). Response: {response_snippet(response)}"
            ) from exc
        if not isinstance(payload, dict):
            raise CollectorError(
                f"Tumcapp {label} returned an unexpected JSON structure"
            )
        return payload

    def login(self) -> None:
        body = urlencode(
            {"username": self.username, "password": self.password_md5},
            quote_via=quote,
        )
        headers = {
            "User-Agent": TUMCAPP_USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
            "vrt": self.login_vrt,
            "token": "",
        }
        try:
            response = self.session.post(
                f"{self.base_url}{LOGIN_PATH}",
                data=body,
                headers=headers,
                timeout=CLOUD_TIMEOUT_SECONDS,
            )
        except requests.RequestException as exc:
            raise CollectorError(f"Tumcapp login request failed: {exc}") from exc

        self._absorb_token_header(response)

        if response.status_code in (401, 403):
            raise CollectorError(
                f"Tumcapp login failed with HTTP {response.status_code}. Check "
                "TUMCAPP_USERNAME, TUMCAPP_PASSWORD_MD5 (or TUMCAPP_PASSWORD) "
                "and TUMCAPP_LOGIN_VRT"
            )
        if not 200 <= response.status_code < 300:
            raise CollectorError(
                f"Tumcapp login failed with HTTP {response.status_code}. "
                f"Response: {response_snippet(response)}"
            )

        payload = self._parse_json(response, "login")
        code = payload.get("code")
        message = payload_message(payload).rstrip(". ") or "no message"
        if not is_success_code(code):
            hint = (
                " Check TUMCAPP_USERNAME, TUMCAPP_PASSWORD_MD5 (or "
                "TUMCAPP_PASSWORD) and TUMCAPP_LOGIN_VRT."
                if looks_like_auth_error(code, message)
                else ""
            )
            raise CollectorError(
                f"Tumcapp login failed (code={code}): {message}.{hint}"
            )

        data = payload.get("data")
        body_token = data.get("token") if isinstance(data, dict) else None
        if isinstance(body_token, str) and body_token.strip():
            self.token = body_token.strip()
        if not self.token:
            raise CollectorError(
                "Tumcapp login succeeded but no session token was returned"
            )

        vrt_key = data.get("vrtKey") if isinstance(data, dict) else None
        if isinstance(vrt_key, str) and vrt_key.strip():
            self.vrt_key = vrt_key.strip()
        if not self.vrt_key:
            raise CollectorError(
                "Tumcapp login succeeded but no VRT signing key was returned"
            )

        self.login_count += 1
        logger.info(
            "Tumcapp login successful (session %d); session token and VRT signing key acquired",
            self.login_count,
        )

    def _auth_headers(self, form: dict[str, Any]) -> dict[str, str]:
        return {
            "User-Agent": TUMCAPP_USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
            "token": self.token,
            "vrt": compute_vrt(self.vrt_key, form),
        }

    def _authed_post(
        self,
        path: str,
        form: dict[str, Any],
        *,
        label: str,
    ) -> dict[str, Any]:
        body = urlencode(form, quote_via=quote)
        reauthenticated = False

        while True:
            try:
                response = self.session.post(
                    f"{self.base_url}{path}",
                    data=body,
                    headers=self._auth_headers(form),
                    timeout=CLOUD_TIMEOUT_SECONDS,
                )
            except requests.RequestException as exc:
                raise CollectorError(
                    f"Tumcapp {label} request failed: {exc}"
                ) from exc

            self._absorb_token_header(response)

            if response.status_code in (401, 403):
                if reauthenticated:
                    raise CollectorError(
                        f"Tumcapp {label} still returned HTTP {response.status_code} "
                        "after re-login. Check TUMCAPP_LOGIN_VRT and account access"
                    )
                logger.warning(
                    "Tumcapp %s returned HTTP %d; re-authenticating once and retrying",
                    label,
                    response.status_code,
                )
                self.login()
                reauthenticated = True
                continue

            if not 200 <= response.status_code < 300:
                raise CollectorError(
                    f"Tumcapp {label} returned HTTP {response.status_code}. "
                    f"Response: {response_snippet(response)}"
                )

            payload = self._parse_json(response, label)
            code = payload.get("code")
            if is_success_code(code):
                return payload

            message = payload_message(payload).rstrip(". ") or "no message"
            if not reauthenticated:
                logger.warning(
                    "Tumcapp %s returned code=%s (%s); re-authenticating once and retrying",
                    label,
                    code,
                    message,
                )
                self.login()
                reauthenticated = True
                continue

            hint = (
                " Check TUMCAPP_USERNAME, TUMCAPP_PASSWORD_MD5 and TUMCAPP_LOGIN_VRT."
                if looks_like_auth_error(code, message)
                else ""
            )
            raise CollectorError(
                f"Tumcapp {label} error (code={code}): {message}.{hint}"
            )

    def discover_device_sn(self) -> str:
        payload = self._authed_post(
            DEVICE_LIST_PATH,
            {"openPage": 1, "pageNum": 1, "pageSize": 20, "groupId": 0},
            label="device discovery",
        )
        data = payload.get("data")
        items = data.get("list") if isinstance(data, dict) else None
        if not isinstance(items, list) or not items:
            raise CollectorError(
                "Tumcapp device discovery returned no devices for this account"
            )
        for item in items:
            if not isinstance(item, dict):
                continue
            device_sn = item.get("deviceSn")
            if isinstance(device_sn, str) and device_sn.strip():
                device_sn = device_sn.strip()
                logger.info(
                    "Discovered inverter deviceSn=%s nickName=%r onlineStatus=%s",
                    device_sn,
                    item.get("nickName"),
                    item.get("onlineStatus"),
                )
                return device_sn
        raise CollectorError(
            "Tumcapp device discovery returned devices without a deviceSn"
        )

    def force_transfer(self, device_sn: str) -> None:
        payload = self._authed_post(
            PARAM_SET_PATH,
            {
                "deviceSn": device_sn,
                "commands": json.dumps({"FORCE_TRAN": ""}),
            },
            label="setParam FORCE_TRAN",
        )
        logger.info(
            "Tumcapp setParam FORCE_TRAN succeeded (code=%s, message=%s); "
            "waiting %ds for fresh snapshot upload",
            payload.get("code"),
            payload_message(payload),
            FORCE_TRAN_SYNC_DELAY_SECONDS,
        )
        time.sleep(FORCE_TRAN_SYNC_DELAY_SECONDS)

    def fetch_latest_snapshot(
        self, device_sn: str
    ) -> tuple[dict[str, Any], datetime]:
        payload = self._authed_post(
            TELEMETRY_PATH,
            {"deviceSn": device_sn},
            label="getOneHourList",
        )
        data = payload.get("data")
        if not isinstance(data, list) or not data:
            raise CollectorError(
                "Tumcapp getOneHourList returned no telemetry snapshots (data is empty)"
            )
        raw, recorded_at = pick_latest_reading(data)
        logger.info(
            "Tumcapp getOneHourList returned %d snapshot(s); selected currentTime=%s",
            len(data),
            raw.get("currentTime"),
        )
        return raw, recorded_at


def parse_cloud_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=PKT)
    return parsed


def pick_latest_reading(data: list[Any]) -> tuple[dict[str, Any], datetime]:
    candidates: list[tuple[datetime, int, dict[str, Any]]] = []
    for index, item in enumerate(data):
        if not isinstance(item, dict):
            continue
        parsed = parse_cloud_timestamp(item.get("currentTime"))
        if parsed is None:
            logger.warning(
                "Skipping cloud snapshot with invalid currentTime: %r",
                item.get("currentTime"),
            )
            continue
        candidates.append((parsed, index, item))
    if not candidates:
        raise CollectorError(
            "Tumcapp response contained no snapshots with a valid currentTime"
        )
    parsed, _, item = max(
        candidates, key=lambda candidate: (candidate[0], candidate[1])
    )
    return item, parsed


def to_float(value: Any, default: float = 0.0) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


def to_optional_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def to_int(value: Any) -> int:
    return int(to_float(value))


def map_reading(raw: dict[str, Any], recorded_at: datetime) -> dict[str, Any]:
    battery_current = to_float(raw.get("chargingCurrent")) - to_float(
        raw.get("dischargingCurrent")
    )

    fault_raw = raw.get("fault1")
    if fault_raw is None:
        fault_code = None
    else:
        fault_text = str(fault_raw).strip()
        fault_code = None if fault_text in ("", "0") else fault_text

    mode_raw = raw.get("workMode")
    mode_text = "" if mode_raw is None else str(mode_raw).strip()
    temperature = to_optional_float(raw.get("innerTemperature"))

    return {
        "recorded_at": recorded_at.isoformat(timespec="seconds"),
        "source": "tumcapp_cloud",
        "pv_power_w": to_int(raw.get("pvInputPower1")),
        "pv_voltage_v": round(to_float(raw.get("pvInputVoltage1")), 2),
        "grid_power_w": to_int(raw.get("gridPowerInputActiveTotal")),
        "grid_voltage_v": round(to_float(raw.get("gridVoltageR")), 2),
        "grid_frequency_hz": round(to_float(raw.get("gridFrequency")), 2),
        "load_power_w": to_int(raw.get("acOutputActivePowerTotal")),
        "load_percent": round(to_float(raw.get("acOutputLoadTotal")), 2),
        "battery_voltage_v": round(to_float(raw.get("batteryVoltage")), 2),
        "battery_soc_pct": round(to_float(raw.get("batteryCapacity")), 2),
        "battery_current_a": round(battery_current, 2),
        "inverter_temp_c": None if temperature is None else round(temperature, 2),
        "inverter_mode": mode_text or None,
        "fault_code": fault_code,
        "raw_payload": raw,
    }


def build_demo_payload() -> dict[str, Any]:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    local_now = now.astimezone(PKT)
    local_hour = local_now.hour + local_now.minute / 60.0
    rng = random.Random(int(now.timestamp()) // 60)

    solar_factor = (
        max(0.0, math.sin(math.pi * (local_hour - 6.0) / 12.0))
        if 6.0 <= local_hour <= 18.0
        else 0.0
    )
    pv_power = (
        int(round(2850.0 * solar_factor * rng.uniform(0.88, 1.04)))
        if solar_factor > 0.02
        else 0
    )
    load_power = rng.randint(620, 1450)
    grid_power = (
        0
        if pv_power >= load_power
        else int(round((load_power - pv_power) * rng.uniform(0.55, 0.85)))
    )
    battery_soc = round(rng.uniform(64.0, 94.0), 1)
    battery_voltage = round(24.9 + (battery_soc - 50.0) * 0.022, 2)
    battery_current = round(
        (pv_power + grid_power - load_power) / battery_voltage, 2
    )
    if grid_power > 0 and pv_power < 50:
        mode = "L"
    elif battery_current < -0.2:
        mode = "B"
    else:
        mode = "S"

    return {
        "recorded_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "source": "demo",
        "pv_power_w": pv_power,
        "pv_voltage_v": round(rng.uniform(38.0, 92.0), 1) if pv_power > 0 else 0.0,
        "grid_power_w": grid_power,
        "grid_voltage_v": round(rng.uniform(217.0, 224.0), 1),
        "grid_frequency_hz": round(rng.uniform(49.8, 50.2), 1),
        "load_power_w": load_power,
        "load_percent": round(load_power / 4000.0 * 100.0, 2),
        "battery_voltage_v": battery_voltage,
        "battery_soc_pct": battery_soc,
        "battery_current_a": battery_current,
        "inverter_temp_c": round(
            rng.uniform(31.0, 39.0) + (pv_power / 1000.0) * 1.5, 1
        ),
        "inverter_mode": mode,
        "fault_code": None,
        "raw_payload": {"generator": "demo", "note": "synthetic telemetry"},
    }


def describe_ingest_error(body: Any, fallback_text: str) -> str:
    if isinstance(body, dict):
        parts: list[str] = []
        if body.get("error"):
            parts.append(str(body["error"]))
        if body.get("message"):
            parts.append(str(body["message"]))
        details = body.get("details")
        if isinstance(details, list) and details:
            parts.append("; ".join(str(item) for item in details))
        if parts:
            return " - ".join(parts)
    text = (fallback_text or "").strip().replace("\n", " ")
    return text[:300] if text else "empty response body"


def post_telemetry(
    ingest_url: str, ingest_api_key: str, telemetry: dict[str, Any]
) -> None:
    headers = {
        "Content-Type": "application/json",
        "x-api-key": ingest_api_key,
    }
    last_error = "no attempt made"

    for attempt in range(1, INGEST_ATTEMPTS + 1):
        try:
            response = requests.post(
                ingest_url,
                json=telemetry,
                headers=headers,
                timeout=INGEST_TIMEOUT_SECONDS,
            )
        except requests.RequestException as exc:
            last_error = f"request failed: {exc}"
            logger.warning(
                "Ingest attempt %d/%d failed: %s",
                attempt,
                INGEST_ATTEMPTS,
                last_error,
            )
        else:
            body: Any = None
            try:
                body = response.json()
            except ValueError:
                body = None

            if 200 <= response.status_code < 300:
                if isinstance(body, dict) and body.get("ok") is True:
                    logger.info(
                        "Telemetry ingested: id=%s recorded_at=%s source=%s duplicate=%s",
                        body.get("id"),
                        body.get("recorded_at"),
                        body.get("source"),
                        bool(body.get("duplicate")),
                    )
                    return
                last_error = (
                    f"HTTP {response.status_code} with unexpected body: "
                    f"{describe_ingest_error(body, response.text)}"
                )
                logger.warning(
                    "Ingest attempt %d/%d returned an unexpected response: %s",
                    attempt,
                    INGEST_ATTEMPTS,
                    last_error,
                )
            elif response.status_code in RETRYABLE_STATUS_CODES:
                last_error = (
                    f"HTTP {response.status_code}: "
                    f"{describe_ingest_error(body, response.text)}"
                )
                logger.warning(
                    "Ingest attempt %d/%d got a retryable error: %s",
                    attempt,
                    INGEST_ATTEMPTS,
                    last_error,
                )
            else:
                detail = describe_ingest_error(body, response.text)
                if response.status_code in (401, 403):
                    raise CollectorError(
                        f"Telemetry ingest rejected with HTTP {response.status_code}: "
                        f"{detail}. INGEST_API_KEY does not match the Edge Function secret"
                    )
                raise CollectorError(
                    f"Telemetry ingest rejected with HTTP {response.status_code}: {detail}"
                )

        if attempt < INGEST_ATTEMPTS:
            time.sleep(2 ** (attempt - 1))

    raise CollectorError(
        f"Telemetry ingest failed after {INGEST_ATTEMPTS} attempts: {last_error}"
    )


def run() -> int:
    load_env()

    mode = (os.getenv("COLLECTOR_MODE") or "live_tumcapp").strip().lower()
    if mode not in {"live_tumcapp", "demo"}:
        raise CollectorError(
            f"Unsupported COLLECTOR_MODE '{mode}'. Use 'live_tumcapp' or 'demo'."
        )

    ingest_url = require_env("SUPABASE_INGEST_URL")
    ingest_api_key = require_env("INGEST_API_KEY")

    if mode == "live_tumcapp":
        username = require_env("TUMCAPP_USERNAME")
        password_md5 = resolve_password_md5()
        login_vrt = require_env("TUMCAPP_LOGIN_VRT")
        configured_device_sn = (os.getenv("DEVICE_SN") or "").strip()

        logger.info("Collector starting in live_tumcapp mode; signing in to Tumcapp")
        client = TumcappClient(
            username=username,
            password_md5=password_md5,
            login_vrt=login_vrt,
        )
        client.login()
        device_sn = configured_device_sn or client.discover_device_sn()
        logger.info("Using inverter deviceSn=%s", device_sn)
        client.force_transfer(device_sn)
        raw, recorded_at = client.fetch_latest_snapshot(device_sn)
        telemetry = map_reading(raw, recorded_at)
        logger.info(
            "Mapped snapshot recorded_at=%s mode=%s fault_code=%s pv=%sW grid=%sW "
            "load=%sW battery=%sV/%s%%",
            telemetry["recorded_at"],
            telemetry["inverter_mode"],
            telemetry["fault_code"],
            telemetry["pv_power_w"],
            telemetry["grid_power_w"],
            telemetry["load_power_w"],
            telemetry["battery_voltage_v"],
            telemetry["battery_soc_pct"],
        )
    else:
        logger.info("Collector starting in demo mode")
        telemetry = build_demo_payload()
        logger.info(
            "Generated demo snapshot recorded_at=%s mode=%s pv=%sW grid=%sW load=%sW",
            telemetry["recorded_at"],
            telemetry["inverter_mode"],
            telemetry["pv_power_w"],
            telemetry["grid_power_w"],
            telemetry["load_power_w"],
        )

    post_telemetry(ingest_url, ingest_api_key, telemetry)
    logger.info("Collector run completed successfully")
    return 0


def main() -> int:
    configure_logging()
    try:
        return run()
    except CollectorError as exc:
        logger.error("%s", exc)
        return 1
    except Exception:
        logger.exception("Unexpected collector failure")
        return 1


if __name__ == "__main__":
    sys.exit(main())
