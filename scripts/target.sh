#!/bin/sh
# Change the target temperature and restart the service.
#   ./target.sh 25.5
[ -z "$1" ] && { echo "用法: $0 <温度>   例如: $0 25.5"; exit 1; }
python3 - "$1" <<'EOF'
import json, sys
path = "/opt/climate/config.json"
cfg = json.load(open(path, encoding="utf-8"))
cfg["control"]["target_temperature"] = float(sys.argv[1])
json.dump(cfg, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print("目标温度 ->", cfg["control"]["target_temperature"], "°C")
EOF
/etc/init.d/climate restart >/dev/null 2>&1
echo "已重启，10 秒后查看: cat /tmp/climate_status.json"
