#!/usr/bin/env python3
"""Remote thermostat: eWeLink temperature sensor -> Midea AC over the LAN.

Runs on the OpenWrt router. The Midea AC is driven over TCP/6444 with the
token/key captured once from the Meiju cloud; the eWeLink sensor has no local
API, so its temperature is polled from the eWeLink cloud.

Control model
-------------
The AC's own thermostat sits at the return-air grille, which is usually a few
degrees off from the far side of the room. Rather than switching the unit on
and off around a threshold (short-cycles the compressor), this steers the
AC *setpoint* so the remote sensor lands on target.

Three knobs, no hidden quotas:

  target_temperature   where the remote sensor should sit
  setpoint_min/max     the range the setpoint is allowed to move inside
  min_interval_seconds how often a command may be sent at all

Step size is proportional to the error and shrinks as the room approaches the
target, so the loop settles instead of walking the setpoint into its bounds on
every correction. The gain adapts: when the room crosses the target and keeps
going, the gain is cut, so the next swing is smaller.

Power policy: hands off
-----------------------
This daemon has no power authority at all. It never sends a power-on and never
sends a power-off; switching the unit is a human decision, full stop. Every
cycle starts by confirming the unit is running, and it aborts immediately if
the unit is off.

That check matters more than it looks. The Midea "set" frame carries the power
bit itself, so a setpoint command built from a stale cache (unit just switched
off by hand, status not yet reported) would switch the unit back on. So before
any command the daemon forces a status refresh and only proceeds if the unit
reports running.

Runtime files
-------------
  config.json            settings (hot-reloaded: edits apply within one cycle)
  logs/YYYY-MM-DD.jsonl  one record per cycle, the durable history
  state.json             adaptive gain, survives restarts
  PAUSE                  an empty file here freezes all output
  /tmp/climate_status.json   latest state, read by the LuCI page
  /tmp/climate_chart.json    24 h history downsampled for the chart
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path

BASE = Path(os.getenv("CLIMATE_BASE", "/opt/climate"))
HERE = Path(__file__).resolve().parent
CONFIG_PATH = BASE / "config.json"
STATE_PATH = BASE / "state.json"
LOG_DIR = BASE / "logs"
PAUSE_PATH = BASE / "PAUSE"
STATUS_PATH = Path(os.getenv("CLIMATE_STATUS", "/tmp/climate_status.json"))
CHART_PATH = Path(os.getenv("CLIMATE_CHART", "/tmp/climate_chart.json"))

# The vendored eWeLink client sits next to this file; BASE holds the config.
for _p in (str(HERE), str(BASE)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import aiohttp  # noqa: E402
from midealan.const import ProtocolVersion  # noqa: E402
from midealan.devices import device_selector  # noqa: E402

from ewelink_lite.cloud import XRegistryCloud  # noqa: E402

LOG = logging.getLogger("climate")

COOL = 1                   # operational_mode value for cooling on this firmware
SP_FLOOR, SP_CEILING = 16.0, 30.0   # what the hardware accepts at all
HISTORY_MAX = 1440         # one cycle per minute -> 24 h
CHART_EVERY = 5            # keep one point every 5 cycles in the chart file


class Journal:
    """Append-only daily JSONL history, pruned by age."""

    def __init__(self, directory: Path, retention_days: int = 30) -> None:
        self.dir = directory
        self.retention = max(1, int(retention_days))
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            LOG.warning("无法创建日志目录 %s: %s", self.dir, exc)
        self._last_prune = 0.0

    def _path(self, when: datetime | None = None) -> Path:
        return self.dir / f"{(when or datetime.now()):%Y-%m-%d}.jsonl"

    def append(self, record: dict) -> None:
        try:
            with self._path().open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError as exc:
            LOG.warning("写日志失败: %s", exc)
        if time.time() - self._last_prune > 3600:
            self._last_prune = time.time()
            self.prune()

    def prune(self) -> None:
        cutoff = datetime.now() - timedelta(days=self.retention)
        try:
            for path in self.dir.glob("*.jsonl"):
                try:
                    if datetime.strptime(path.stem, "%Y-%m-%d") < cutoff:
                        path.unlink()
                        LOG.info("清理过期日志 %s", path.name)
                except (ValueError, OSError):
                    continue
        except OSError:
            pass

    def tail(self, limit: int = HISTORY_MAX) -> list[dict]:
        """Recent records, oldest first, across the newest files."""
        try:
            files = sorted(self.dir.glob("*.jsonl"))[-2:]
        except OSError:
            return []
        records: list[dict] = []
        for path in files:
            try:
                with path.open("r", encoding="utf-8") as handle:
                    for line in handle:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            records.append(json.loads(line))
                        except ValueError:
                            continue
            except OSError:
                continue
        return records[-limit:]


class Sensor:
    """Temperature feed from the eWeLink cloud (poll, no LAN API exists)."""

    def __init__(self, session: aiohttp.ClientSession, cfg: dict) -> None:
        self.session = session
        self.phone: str = cfg["phone"]
        self.password: str = cfg["password"]
        self.device_id: str = cfg["deviceid"]
        self.cloud: XRegistryCloud | None = None
        self.last_ok: float = 0.0
        self.value: float | None = None
        self.humidity: float | None = None
        self.online: bool = False
        self.battery: int | None = None

    async def _login(self) -> None:
        self.cloud = XRegistryCloud(self.session)
        tries = 0
        while True:
            try:
                await self.cloud.login(self.phone, self.password, country_code="+86")
                LOG.info("eWeLink 登录成功 (region=%s)", self.cloud.region)
                return
            except Exception as exc:  # noqa: BLE001
                tries += 1
                LOG.warning("eWeLink 登录失败 (%s/5): %s", tries, exc)
                if tries >= 5:
                    raise
                await asyncio.sleep(10)

    async def refresh(self) -> bool:
        if self.cloud is None:
            await self._login()
        try:
            devices = await self.cloud.get_devices()
        except Exception as exc:  # noqa: BLE001
            LOG.warning("读取 eWeLink 设备失败，重新登录: %s", exc)
            self.cloud = None
            await self._login()
            devices = await self.cloud.get_devices()

        for dev in devices:
            if dev.get("deviceid") != self.device_id:
                continue
            params = dev.get("params", {})
            self.online = bool(dev.get("online"))
            if not self.online:
                LOG.warning("温度计离线")
                return False
            self.value = round(float(params["temperature"]) / 100.0, 2)
            self.humidity = round(float(params["humidity"]) / 100.0, 2)
            self.battery = params.get("battery")
            self.last_ok = time.time()
            return True

        LOG.error("账号里找不到设备 %s", self.device_id)
        return False

    @property
    def age(self) -> float:
        return time.time() - self.last_ok if self.last_ok else 1e9


class RuntimeState:
    """The little bit of learning that has to survive a restart."""

    DEFAULT_GAIN = 0.5

    def __init__(self, path: Path) -> None:
        self.path = path
        self.gain = self.DEFAULT_GAIN
        self.last_sign = 0
        self.last_learn = 0.0

    def load(self) -> None:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        gain = data.get("gain")
        if isinstance(gain, (int, float)) and gain > 0:
            self.gain = float(gain)
        self.last_sign = int(data.get("last_sign", 0))
        self.last_learn = float(data.get("last_learn", 0))

    def save(self) -> None:
        payload = {"gain": round(self.gain, 4), "last_sign": self.last_sign,
                   "last_learn": round(self.last_learn, 1)}
        try:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload), encoding="utf-8")
            tmp.replace(self.path)
        except OSError as exc:
            LOG.warning("状态文件写入失败: %s", exc)


class Controller:
    """Setpoint trimmer. Has no power authority by design."""

    LEARN_COOLDOWN = 1800      # seconds between gain adaptations

    def __init__(self, device, sensor: Sensor, cfg: dict,
                 state: RuntimeState, history: deque) -> None:
        self.device = device
        self.sensor = sensor
        self.state = state
        self.history = history
        self.last_cmd_ts = 0.0
        self.suspend_until = 0.0
        self.last_observed_target: float | None = None
        self.last_commanded_target: float | None = None
        self.baseline_temp: float | None = None
        self.diverged_since: float | None = None
        self.apply_control(cfg)

    def apply_control(self, cfg: dict) -> None:
        """(Re)load the tunables. Called on start and whenever config changes."""
        control = cfg["control"]
        self.cfg = control
        self.target = float(control["target_temperature"])
        self.hysteresis = float(control.get("hysteresis", 0.5))
        self.min_interval = max(0.0, float(control.get("min_interval_seconds", 300)))
        self.manual_minutes = float(control.get("manual_override_minutes", 30))
        self.sp_min = max(SP_FLOOR, float(control.get("setpoint_min", 18.0)))
        self.sp_max = min(SP_CEILING, float(control.get("setpoint_max", 30.0)))
        if self.sp_max < self.sp_min:
            self.sp_min, self.sp_max = self.sp_max, self.sp_min
        self.auto_step = bool(control.get("auto_step", True))
        self.step_max = float(control.get("step_max", 1.0))
        self.step_min = float(control.get("step_min", 0.5))
        # The unit only accepts setpoints on a grid (0.5°C on this firmware), so
        # every step has to land on that grid too.
        self.sp_step = float(control.get("setpoint_step", 0.5))
        self.swing_target = float(control.get("swing_target", 1.0))
        self.swing_window = float(control.get("swing_window_minutes", 180)) * 60
        # Plant-response anti-windup: once the unit's own return-air sensor sits
        # this far above the setpoint, the compressor is already at full effort
        # and lowering the number further buys nothing.
        self.windup_guard = bool(control.get("windup_guard", True))
        self.windup_margin = float(control.get("windup_margin", 1.5))
        # A room's air temperature cannot move this much in one cycle. Bigger
        # jumps mean the sensor was handled (battery swap, picking it up) or the
        # radio glitched; feeding that into the loop would move the setpoint for
        # a thermal artefact.
        self.sensor_max_step = float(control.get("sensor_max_step", 2.0))
        self.mode = COOL if control.get("mode", "cool") == "cool" else None

    @property
    def paused(self) -> bool:
        return bool(self.cfg.get("paused", False)) or PAUSE_PATH.exists()

    # ---------------------------------------------------------------- helpers
    def _interval_left(self) -> float:
        if self.min_interval <= 0:
            return 0.0
        return max(0.0, self.min_interval - (time.time() - self.last_cmd_ts))

    def _swing(self) -> float | None:
        """Peak-to-peak room temperature over the recent window."""
        if len(self.history) < 10:
            return None
        cutoff = time.time() - self.swing_window
        values = []
        for point in self.history:
            # Only samples taken while the unit was running describe how our
            # own setpoint changes swing the room. The overnight warm-up with
            # the AC off is weather, not control error.
            if point.get("p") is not True:
                continue
            ts = point.get("ts")
            temp = point.get("t")
            if not isinstance(temp, (int, float)):
                continue
            # A one-way cooldown ramp is response, not hunting. Only samples
            # near the target describe the settling behaviour we care about.
            if abs(temp - self.target) > 2.0:
                continue
            try:
                when = datetime.strptime(ts, "%Y-%m-%d %H:%M:%S").timestamp()
            except (TypeError, ValueError):
                continue
            if when >= cutoff:
                values.append(temp)
        if len(values) < 20:
            return None
        return round(max(values) - min(values), 2)

    def _quantize(self, value: float) -> float:
        step = self.sp_step if self.sp_step > 0 else 0.5
        return round(round(value / step) * step, 2)

    def _step_for(self, error: float) -> float:
        """Proportional step: big when far off, small when close."""
        raw = self.step_max if not self.auto_step else abs(error) * self.state.gain
        raw = max(self.step_min, min(self.step_max, raw))
        return max(self.sp_step, self._quantize(raw))

    def _learn(self, error: float, swing: float | None) -> None:
        """Shrink the gain when the room overshoots, so the next swing is smaller.

        Adapting on every cycle would collapse the gain within an hour, so a
        change is allowed at most once per LEARN_COOLDOWN.
        """
        sign = 1 if error > 0 else -1 if error < 0 else 0
        previous = self.state.last_sign
        if sign:
            self.state.last_sign = sign

        now = time.time()
        if now - self.state.last_learn < self.LEARN_COOLDOWN:
            return

        old = self.state.gain
        reason = None
        if sign and previous and sign != previous and abs(error) > self.hysteresis:
            self.state.gain = max(0.1, round(old * 0.6, 3))
            reason = f"过冲：偏差反号到 {error:+.2f}"
        elif swing is not None and swing > self.swing_target * 1.5:
            self.state.gain = max(0.1, round(old * 0.85, 3))
            reason = f"摆动 {swing:.2f}°C 超过目标 {self.swing_target:.1f}°C"

        if reason and self.state.gain != old:
            self.state.last_learn = now
            LOG.info("%s，步长系数 %.2f -> %.2f", reason, old, self.state.gain)
            self.state.save()

    async def _confirm_running(self) -> tuple[bool, float | None]:
        """Re-read the unit before touching it.

        The set frame carries its own power bit, so acting on a cached "on"
        while the unit is actually off would switch it back on. Force a status
        refresh, give the reply a moment to be parsed, and re-check.
        """
        try:
            await self.device.refresh_status()
        except Exception as exc:  # noqa: BLE001
            LOG.warning("刷新设备状态失败: %s", exc)
            return False, None
        await asyncio.sleep(1.0)
        power = bool(self.device.get_attribute("power"))
        target = self.device.get_attribute("target_temperature")
        return power, float(target) if target is not None else None

    async def _send(self, **attrs) -> None:
        # The buzzer is not a persisted device setting: every set frame carries
        # a prompt_tone bit in byte 0 (0x40 = beep, 0x00 = silent), which is why
        # muting it in the official app does not silence other apps' commands.
        self.device.set_attribute("prompt_tone", False)
        for name, value in attrs.items():
            LOG.info("  -> 下发 %s = %s", name, value)
            self.device.set_attribute(name, value)
        self.last_cmd_ts = time.time()
        await asyncio.sleep(3)

    def _check_manual_target(self, observed: float | None) -> bool:
        """True when a person changed the setpoint behind our back."""
        if observed is None:
            return False
        previous = self.last_observed_target
        self.last_observed_target = observed
        if previous is None or abs(observed - previous) <= 0.3:
            return False
        ours = (
            self.last_commanded_target is not None
            and abs(observed - self.last_commanded_target) <= 0.3
        )
        if ours:
            return False
        self.suspend_until = time.time() + self.manual_minutes * 60
        LOG.info("检测到人工改设定 -> %.1f，暂停 %.0f 分钟", observed, self.manual_minutes)
        return True

    # ------------------------------------------------------------------ cycle
    async def tick(self) -> dict:
        t = self.sensor.value
        ac_power = bool(self.device.get_attribute("power"))
        ac_target = self.device.get_attribute("target_temperature")
        swing = self._swing()

        status = {
            "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
            "sensor_c": t,
            "humidity": self.sensor.humidity,
            "battery": self.sensor.battery,
            "sensor_online": self.sensor.online,
            "sensor_age_s": round(self.sensor.age, 1),
            "target": self.target,
            "ac_power": ac_power,
            "ac_target": ac_target,
            "ac_mode": self.device.get_attribute("mode"),
            "ac_indoor": self.device.get_attribute("indoor_temperature"),
            "ac_available": bool(self.device.available),
            "prompt_tone": self.device.get_attribute("prompt_tone"),
            "enabled": self.cfg.get("enabled", False),
            "paused": self.paused,
            "sp_min": self.sp_min,
            "sp_max": self.sp_max,
            "gain": round(self.state.gain, 3),
            "swing": swing,
            "action": None,
        }

        # While we are not driving (disabled, paused, or the unit is off), forget
        # the setpoint baseline. Otherwise the first comparison after control
        # resumes sees a value that changed hours ago and calls it a fresh
        # manual edit, standing down for 30 minutes over nothing.
        # ---- sensor jump guard -------------------------------------------------
        # Compare against the last accepted reading. A sample further than
        # sensor_max_step away is held back until the reading returns to that
        # level, or until it has persisted long enough to be real.
        if t is not None:
            if self.baseline_temp is None:
                self.baseline_temp = t
            elif abs(t - self.baseline_temp) > self.sensor_max_step:
                if self.diverged_since is None:
                    self.diverged_since = time.time()
                if time.time() - self.diverged_since < 1800:
                    status["action"] = (
                        f"读数跳变 {t}°C，忽略本轮 (基准 {self.baseline_temp}°C)"
                    )
                    status["rejected"] = True
                    return status
                LOG.warning("读数与基准偏离超过 30 分钟，接受新水平 %.2f°C", t)
                self.baseline_temp = t
                self.diverged_since = None
            else:
                self.baseline_temp = t
                self.diverged_since = None

        if not self.cfg.get("enabled", False) or self.paused or not ac_power:
            self.last_observed_target = None

        if not self.cfg.get("enabled", False):
            status["action"] = "disabled(只观察)"
            return status
        if self.paused:
            status["action"] = "paused(已暂停)"
            return status
        if not self.device.available:
            status["action"] = "skip(空调离线)"
            return status
        if t is None or not self.sensor.online:
            status["action"] = "skip(温度计不可用)"
            return status
        if self.sensor.age > 1800:
            status["action"] = f"skip(数据过期 {int(self.sensor.age)}s)"
            return status

        # The one rule that matters: no power authority, no action while off.
        if not ac_power:
            status["action"] = f"空调关闭，不动作 (室温 {t}°C)"
            return status

        if self._check_manual_target(
            float(ac_target) if ac_target is not None else None
        ):
            status["action"] = "suspended(人工改设定)"
            return status
        if time.time() < self.suspend_until:
            status["action"] = f"suspended(还剩 {int((self.suspend_until-time.time())/60)} 分钟)"
            return status
        if self.mode is None:
            status["action"] = "未配置制冷逻辑"
            return status

        error = t - self.target
        self._learn(error, swing)
        status["gain"] = round(self.state.gain, 3)

        if abs(error) <= self.hysteresis:
            status["action"] = f"维持 (室温 {t}°C，偏差 {error:+.2f})"
            return status

        if ac_target is None:
            status["action"] = "skip(读不到当前设定)"
            return status

        left = self._interval_left()
        if left > 0:
            status["action"] = f"冷却中：距上次 {int(left)} 秒可再动作 (室温 {t}°C)"
            return status

        step = self._step_for(error)
        status["step"] = step
        warm = error > 0

        # Plant-response anti-windup: a lower setpoint cannot make an already
        # saturated compressor work harder, it only burns range.
        in_deg = self.device.get_attribute("indoor_temperature")
        if (
            self.windup_guard
            and warm
            and in_deg is not None
            and (float(in_deg) - float(ac_target)) > self.windup_margin
        ):
            status["action"] = (
                f"空调已满负荷 (回风 {float(in_deg):.1f}°C 比设定 {float(ac_target):.1f}°C "
                f"高 {float(in_deg) - float(ac_target):.1f})，暂不下调 (室温 {t}°C)"
            )
            return status

        new = ac_target - step if warm else ac_target + step
        new = self._quantize(min(self.sp_max, max(self.sp_min, new)))
        if abs(new - float(ac_target)) < 0.05:
            bound = "下限" if warm else "上限"
            status["action"] = (
                f"已到设定{bound} {self.sp_min if warm else self.sp_max:.1f}°C "
                f"(室温 {t}°C)"
            )
            return status

        running, fresh_target = await self._confirm_running()
        if not running:
            status["action"] = "确认时发现已关机，放弃本次调节"
            return status
        if fresh_target is not None:
            ac_target = fresh_target

        await self._send(target_temperature=new)
        self.last_commanded_target = new
        self.last_observed_target = new
        status["action"] = (
            f"{'下调' if warm else '上调'}设定 {ac_target}->{new} "
            f"(步长 {step}，室温 {t}°C 偏差 {error:+.2f})"
        )
        status["ac_target"] = new
        return status


def write_json(path: Path, payload) -> None:
    try:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass


class History:
    """In-memory ring of recent samples plus a downsampled chart file."""

    def __init__(self, journal: Journal) -> None:
        self.journal = journal
        self.points: deque = deque(maxlen=HISTORY_MAX)
        for record in journal.tail(HISTORY_MAX):
            self.points.append(record)

    def add(self, status: dict) -> None:
        record = {
            "ts": status["ts"],
            "t": status["sensor_c"],
            "rh": status["humidity"],
            "bat": status["battery"],
            "p": status["ac_power"],
            "sp": status["ac_target"],
            "tgt": status["target"],
            # the unit's own return-air sensor, for comparison with the remote probe
            "ind": status.get("ac_indoor"),
            "rej": bool(status.get("rejected", False)),
        }
        self.journal.append(record)
        self.points.append(record)

    def write_chart(self) -> None:
        sampled = list(self.points)[::CHART_EVERY]
        write_json(CHART_PATH, {
            "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
            "step_seconds": CHART_EVERY,
            "points": sampled,
        })


def load_config() -> dict:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


async def connect_device(m: dict):
    """Build the LAN device and keep retrying until it answers.

    At boot the router may open this service before the Wi-Fi link to the AC
    is up, so a failed connect must never be fatal.
    """
    while True:
        LOG.info("连接空调 %s:%s ...", m["ip"], m["port"])
        device = device_selector(
            name=m.get("name") or "midea_ac",
            device_id=int(m["device_id"]),
            device_type=int(m["device_type"]),
            ip_address=m["ip"],
            port=int(m["port"]),
            token=m["token"],
            key=m["key"],
            device_protocol=ProtocolVersion(int(m["protocol"])),
            model=m.get("model") or "",
            subtype=int(m.get("subtype") or 0),
            customize="",
            mac=m.get("mac"),
            serial_number=m.get("sn"),
            sn8=m.get("sn8"),
            cloud_name=m.get("cloud_name"),
        )
        await device.open()

        for _ in range(40):
            await asyncio.sleep(0.5)
            if device.available:
                break
        if device.available:
            # Silence the key beep for the whole session. This only mutates the
            # local attribute (no frame is sent); every later command frame then
            # leaves the buzzer bit clear.
            device.set_attribute("prompt_tone", False)
            LOG.info("空调已连接，当前 power=%s target=%s mode=%s 提示音=%s",
                     device.get_attribute("power"),
                     device.get_attribute("target_temperature"),
                     device.get_attribute("mode"),
                     device.get_attribute("prompt_tone"))
            return device

        LOG.warning("空调暂不可达，30 秒后重试")
        await device.close()
        await asyncio.sleep(30)


async def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        stream=sys.stdout,
    )
    cfg = load_config()
    m = cfg["midea"]

    logging.getLogger("midealan").setLevel(logging.WARNING)

    journal = Journal(LOG_DIR, int(cfg["control"].get("log_retention_days", 30)))
    history = History(journal)
    if history.points:
        LOG.info("从历史恢复 %s 个采样点", len(history.points))

    state = RuntimeState(STATE_PATH)
    state.load()
    LOG.info("步长系数 gain=%.2f", state.gain)

    config_mtime = CONFIG_PATH.stat().st_mtime

    async with aiohttp.ClientSession() as session:
        sensor = Sensor(session, cfg["ewelink"])
        device = await connect_device(m)
        controller = Controller(device, sensor, cfg, state, history.points)
        interval = float(cfg["control"].get("poll_seconds", 60))

        while True:
            try:
                # Settings are hot-reloaded so the web UI can save without a
                # service restart. Only the control block is live; changing
                # midea/ewelink credentials still needs a restart.
                try:
                    mtime = CONFIG_PATH.stat().st_mtime
                    if mtime != config_mtime:
                        config_mtime = mtime
                        controller.apply_control(load_config())
                        interval = float(controller.cfg.get("poll_seconds", 60))
                        LOG.info("配置已重新加载 (目标 %.1f°C, 区间 %.0f-%.0f°C, 间隔 %.0fs)",
                                 controller.target, controller.sp_min,
                                 controller.sp_max, controller.min_interval)
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("配置重载失败，沿用旧配置: %s", exc)

                await sensor.refresh()
                status = await controller.tick()
                write_json(STATUS_PATH, status)
                history.add(status)
                history.write_chart()
                LOG.info(
                    "T=%s°C RH=%s 空调(power=%s set=%s) -> %s",
                    status["sensor_c"], status["humidity"],
                    status["ac_power"], status["ac_target"], status["action"],
                )
            except Exception:  # noqa: BLE001
                LOG.exception("本轮循环出错，继续运行")
            await asyncio.sleep(interval)


if __name__ == "__main__":
    try:
        raise SystemExit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(0)
