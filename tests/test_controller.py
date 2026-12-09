"""Offline tests for the setpoint controller.

Run:  python tests/test_controller.py   (no hardware, no network)
"""

import asyncio
import os
import shutil
import sys
import tempfile
import time
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
os.environ["CLIMATE_BASE"] = str(REPO)
sys.path.insert(0, str(REPO))

import climate_daemon as cd  # noqa: E402


class FakeDevice:
    def __init__(self, power=True, target=26.0, indoor=None):
        self.available = True
        self.attrs = {
            "power": power,
            "target_temperature": target,
            "mode": 1,
            "prompt_tone": True,
            "indoor_temperature": indoor,
        }
        self.commands = []
        self.refresh_calls = 0

    def get_attribute(self, name):
        return self.attrs.get(name)

    async def refresh_status(self, check_protocol=False):
        self.refresh_calls += 1

    def set_attribute(self, name, value):
        if name == "prompt_tone":
            self.attrs[name] = value
            return
        self.commands.append((name, value))
        self.attrs[name] = value


class FakeSensor:
    def __init__(self, value, online=True):
        self.value = value
        self.humidity = 45.0
        self.battery = 90
        self.online = online
        self.last_ok = time.time()

    @property
    def age(self):
        return time.time() - self.last_ok if self.last_ok else 1e9


def make_cfg(**over):
    control = {
        "enabled": True,
        "mode": "cool",
        "target_temperature": 26.0,
        "hysteresis": 0.5,
        "min_interval_seconds": 0,
        "setpoint_min": 18.0,
        "setpoint_max": 30.0,
        "auto_step": True,
        "step_max": 1.0,
        "step_min": 0.5,
        "setpoint_step": 0.5,
        "swing_target": 1.0,
        "swing_window_minutes": 180,
        "manual_override_minutes": 30,
        "windup_guard": False,
        "windup_margin": 1.5,
    }
    control.update(over)
    return {"control": control}


def point(minutes_ago, temp):
    ts = (datetime.now() - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%d %H:%M:%S")
    return {"ts": ts, "t": temp}


async def run_case(device, sensor, cfg, hist=None, state_gain=None):
    state = cd.RuntimeState(Path(SANDBOX) / "state.json")
    state.load()
    if state_gain is not None:
        state.gain = state_gain
    ctrl = cd.Controller(device, sensor, cfg, state, hist or deque())
    ctrl.last_cmd_ts = 0.0
    return await ctrl.tick(), ctrl, state


SANDBOX = tempfile.mkdtemp(dir=tempfile.gettempdir(), prefix="climate-test-")


async def main():
    results = []

    def check(name, ok, detail=""):
        results.append(ok)
        print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")

    # 1. far from target -> a full step, on the 0.5 grid
    dev = FakeDevice(target=26.0)
    status, ctrl, _ = await run_case(dev, FakeSensor(29.0), make_cfg(), state_gain=0.5)
    check("远距离大步长", dev.commands == [("target_temperature", 25.0)], status["action"])

    # 2. close to target -> a smaller step
    dev = FakeDevice(target=26.0)
    status, ctrl, _ = await run_case(dev, FakeSensor(26.6), make_cfg(), state_gain=0.5)
    check("近距离小步长", dev.commands == [("target_temperature", 25.5)], status["action"])

    # 3. minimum interval is in seconds
    dev = FakeDevice(target=26.0)
    status, ctrl, _ = await run_case(dev, FakeSensor(29.0), make_cfg(min_interval_seconds=300))
    ctrl.last_cmd_ts = time.time() - 30
    dev.commands.clear()
    status = await ctrl.tick()
    check("秒级间隔生效", dev.commands == [] and "冷却中" in status["action"], status["action"])

    # 4. the user range bounds the setpoint, not a derived offset
    dev = FakeDevice(target=18.0)
    status, ctrl, _ = await run_case(dev, FakeSensor(29.0),
                                     make_cfg(setpoint_min=18.0), state_gain=0.5)
    check("到达用户下限即停", dev.commands == [] and "下限" in status["action"], status["action"])

    # 5. an overshoot shrinks the gain
    dev = FakeDevice(target=25.0)
    hist = deque([point(m, 26.0) for m in range(10, 0, -1)])
    state = cd.RuntimeState(Path(SANDBOX) / "state2.json")
    state.gain = 0.8
    state.last_sign = 1
    ctrl = cd.Controller(dev, FakeSensor(25.2), make_cfg(), state, hist)
    ctrl.last_cmd_ts = 0
    await ctrl.tick()
    check("过冲后降低增益", state.gain < 0.8, f"gain={state.gain}")

    # 6. saturated compressor -> stop chasing
    dev = FakeDevice(target=20.0, indoor=25.3)
    status, ctrl, _ = await run_case(dev, FakeSensor(27.5),
                                     make_cfg(windup_guard=True), state_gain=0.5)
    check("满负荷时不再下调", dev.commands == [] and "满负荷" in status["action"], status["action"])

    # 7. never sends a power command
    dev = FakeDevice(target=26.0)
    await run_case(dev, FakeSensor(30.0), make_cfg(), state_gain=0.5)
    check("从不发送电源指令", [c for c in dev.commands if c[0] == "power"] == [], str(dev.commands))

    # 8. unit off -> nothing at all
    dev = FakeDevice(power=False, target=26.0)
    status, ctrl, _ = await run_case(dev, FakeSensor(32.0), make_cfg(), state_gain=0.5)
    check("关机不动作", dev.commands == [] and "不动作" in status["action"], status["action"])

    # 9. the buzzer bit stays cleared
    dev = FakeDevice(target=26.0)
    await run_case(dev, FakeSensor(28.0), make_cfg(), state_gain=0.5)
    check("指令静音位", dev.get_attribute("prompt_tone") is False)

    # 10. a fresh status read precedes every command
    dev = FakeDevice(target=26.0)
    await run_case(dev, FakeSensor(28.0), make_cfg(), state_gain=0.5)
    check("动作前强制刷新状态", dev.refresh_calls >= 1, f"refresh_calls={dev.refresh_calls}")

    # 11. re-enabling must not treat a stale baseline as a fresh manual edit
    dev = FakeDevice(target=23.0)
    sen = FakeSensor(25.0)
    state = cd.RuntimeState(Path(SANDBOX) / "state3.json")
    ctrl = cd.Controller(dev, sen, make_cfg(enabled=False), state, deque())
    ctrl.last_observed_target = 20.0      # left over from an earlier session
    await ctrl.tick()                      # observe-only: must not judge
    ctrl.apply_control(make_cfg(enabled=True))
    ctrl.last_cmd_ts = 0
    status = await ctrl.tick()
    check("重新启用不误判人工改动", "suspended" not in status["action"], status["action"])

    # 12. a sensor held in a hand must not move the setpoint
    dev = FakeDevice(target=26.0)
    sen = FakeSensor(26.0)
    state = cd.RuntimeState(Path(SANDBOX) / "state4.json")
    ctrl = cd.Controller(dev, sen, make_cfg(), state, deque())
    ctrl.last_cmd_ts = 0
    await ctrl.tick()                       # establishes the baseline at 26.0
    dev.commands.clear()
    sen.value = 32.5                        # grabbed by a warm hand
    ctrl.last_cmd_ts = 0
    status = await ctrl.tick()
    check("读数跳变时不动设定",
          dev.commands == [] and status.get("rejected") is True, status["action"])
    sen.value = 26.2                        # back in the room
    ctrl.last_cmd_ts = 0
    status = await ctrl.tick()
    check("读数恢复后照常工作",
          "读数跳变" not in (status["action"] or ""), status["action"])

    print(f"\n{sum(results)}/{len(results)} 通过")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        raise SystemExit(asyncio.run(main()))
    finally:
        shutil.rmtree(SANDBOX, ignore_errors=True)
