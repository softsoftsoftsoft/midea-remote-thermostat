#!/usr/bin/env python3
"""Show the buzzer bit that every Midea "set" frame carries.

The AC's key beep is not a device setting: byte 0 of each command frame has a
0x40 "prompt_tone" bit. Muting the beep in the official app only stops that
app's own frames -- any other client (another app, a DIY script) still beeps.
Clearing the local attribute makes every frame this library builds go out
silent.

This probe builds frames locally and never talks to the unit.

    python beep_probe.py [device_123.json]
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from midealan.const import ProtocolVersion
from midealan.devices import device_selector


async def main() -> int:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else sorted(Path.cwd().glob("device_*.json"))[0]
    cfg = json.loads(path.read_text(encoding="utf-8"))

    device = device_selector(
        name="probe",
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

    def show(label: str) -> bool:
        body = bytes(device.make_message_uniq_set()._body)
        beep = bool(body[0] & 0x40)
        print(f"{label:24} byte0=0x{body[0]:02X}  beep={beep}")
        return beep

    before = show("默认")
    device.set_attribute("prompt_tone", False)
    after = show("prompt_tone=False")
    device.set_attribute("prompt_tone", True)
    again = show("prompt_tone=True")

    ok = before and not after and again
    print("\n结论:", "该位随帧变化，可控" if ok else "不符合预期")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(__import__("asyncio").run(main()))
