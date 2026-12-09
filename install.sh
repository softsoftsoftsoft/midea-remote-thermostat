#!/bin/sh
# Install the daemon + LuCI page onto an OpenWrt box (run there, as root).
#
#   scp -r . root@router:/tmp/midea && ssh root@router sh /tmp/midea/install.sh
#
# Assumes python3 and the runtime deps are already installed:
#   apk add python3 python3-pip
#   pip3 install aiohttp pycryptodome aiofiles colorlog defusedxml ifaddr \
#        platformdirs typing_extensions
#   pip3 install <midea-lan wheel>
set -e

DEST=/opt/climate
SRC=$(cd "$(dirname "$0")" && pwd)

mkdir -p "$DEST/logs"
cp "$SRC/climate_daemon.py" "$DEST/"
cp -r "$SRC/ewelink_lite" "$DEST/"
cp "$SRC/scripts/target.sh" "$DEST/"
chmod +x "$DEST/target.sh"

if [ ! -f "$DEST/config.json" ]; then
	cp "$SRC/config.example.json" "$DEST/config.json"
	echo "!! 已放置配置模板 $DEST/config.json，请填入 token 和账号后再启动"
else
	echo "保留已有 $DEST/config.json"
fi
chmod 600 "$DEST/config.json"

cp "$SRC/init.d/climate" /etc/init.d/climate
chmod +x /etc/init.d/climate
/etc/init.d/climate enable

# ---- LuCI page ----
mkdir -p /www/luci-static/resources/view/climate
cp "$SRC/luci/www/luci-static/resources/view/climate/overview.js" \
   /www/luci-static/resources/view/climate/
# vendored chart library (uPlot) and its stylesheet
mkdir -p /www/luci-static/resources/climate
cp "$SRC/luci/www/luci-static/resources/climate/"* /www/luci-static/resources/climate/
cp "$SRC/luci/usr/share/luci/menu.d/luci-app-climate.json" /usr/share/luci/menu.d/
cp "$SRC/luci/usr/share/rpcd/acl.d/luci-app-climate.json" /usr/share/rpcd/acl.d/
# rpcd reads acl.d at startup; restarting it drops existing sessions, so the
# browser has to log in to LuCI again.
/etc/init.d/rpcd restart >/dev/null 2>&1 || true

echo
echo "安装完成。"
echo "  1) 编辑 $DEST/config.json 填入 token 与账号"
echo "  2) /etc/init.d/climate start"
echo "  3) 打开 LuCI -> 状态 -> 空调控温（需重新登录一次）"
echo "  4) cat /tmp/climate_status.json"
