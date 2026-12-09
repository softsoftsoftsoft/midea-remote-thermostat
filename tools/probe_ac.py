#!/usr/bin/env python3
"""Read an AC's live state over the LAN using a saved device_<id>.json.

    python probe_ac.py [device_123.json]

Read-only: it never sends a command. Use it to confirm the token works and to
see what the unit reports before wiring up the daemon.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

from midealan.const import ProtocolVersion
from midealan.devices import device_selector

FIELDS = ("power", "mode", "target_temperature", "fan_speed",
          "indoor_temperature", "outdoor_temperature", "indoor_humidity",
          "prompt_tone")


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


async def main() -> int:
    if len(sys.argv) > 1:
        path = Path(sys.argv[1])
    else:
        matches = sorted(Path.cwd().glob("device_*.json"))
        if not matches:
            print("找不到 device_*.json，请先运行 tools/get_token.py")
            return 1
        path = matches[0]

    cfg = load(path)
    print(f"{cfg.get('name')} {cfg.get('model')} @ {cfg['ip']}:{cfg['port']}")

    device = device_selector(
        name=cfg.get("name") or "midea_ac",
        device_id=int(cfg["device_id"]),
        device_type=int(cfg["device_type"]),
        ip_address=cfg["ip"],
        port=int(cfg["port"]),
        token=cfg["token"],
        key=cfg["key"],
        device_protocol=ProtocolVersion(int(cfg["protocol"])),
        model=cfg.get("model") or "",
        subtype=int(cfg.get("subtype") or 0),
        customize="",
        mac=cfg.get("mac"),
        serial_number=cfg.get("sn"),
        sn8=cfg.get("sn8"),
        cloud_name=cfg.get("cloud_name"),
    )

    await device.open()
    for _ in range(40):
        await asyncio.sleep(0.5)
        if device.available:
            break
    if not device.available:
        print("!! 连接或认证失败")
        await device.close()
        return 1

    for field in FIELDS:
        print(f"  {field:20} = {device.get_attribute(field)}")
    await device.close()
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(asyncio.run(main()))
