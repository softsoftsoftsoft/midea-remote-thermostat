"""Backfill the JSONL journal from the syslog buffer.

The daemon only started writing records today, but the router's syslog still
holds the whole day. Rebuild the journal from those one-line summaries so the
LuCI chart has history immediately.
"""

import json
import re
import subprocess
import time
from pathlib import Path

TS = re.compile(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) INFO T=([\d.]+)")
RH = re.compile(r"RH=([\d.]+)")
AC = re.compile(r"power=(True|False) set=([\d.]+)")

out = subprocess.run(["logread"], capture_output=True, text=True, errors="replace").stdout

records = {}
for line in out.splitlines():
    if "python3[" not in line:
        continue
    m = TS.search(line)
    if not m:
        continue
    ts, temp = m.group(1), float(m.group(2))
    a = AC.search(line)
    h = RH.search(line)
    records[ts] = {
        "ts": ts,
        "t": temp,
        "rh": float(h.group(1)) if h else None,
        "bat": None,
        "p": (a.group(1) == "True") if a else None,
        "sp": float(a.group(2)) if a else None,
        "tgt": None,
    }

today = Path("/opt/climate/logs") / (time.strftime("%Y-%m-%d") + ".jsonl")
existing = {}
if today.exists():
    for line in today.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        existing[rec.get("ts")] = rec

merged = dict(existing)
merged.update(records)          # syslog wins for overlapping timestamps
ordered = [merged[k] for k in sorted(merged)]

today.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in ordered),
                 encoding="utf-8")
print(f"syslog={len(records)} existing={len(existing)} total={len(ordered)}")
print(f"range: {ordered[0]['ts']} .. {ordered[-1]['ts']}")
