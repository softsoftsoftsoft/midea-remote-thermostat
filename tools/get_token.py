#!/usr/bin/env python3
"""Fetch a Midea appliance's local-control token/key from the 美的美居 cloud.

Midea's V3 LAN protocol needs a per-device token and key. They are issued by
Midea Cloud and -- for a device already added to an account -- never expire.
This script logs in with *your own* account, asks for the token, and then
immediately proves it works by authenticating against the unit on the LAN.

Usage:
    python get_token.py --account 13800000000 [--host 192.168.1.50]

The password is prompted for and never written anywhere. Requires:
    pip install "midea-lan @ git+https://github.com/wuwentao/midea-lan.git@main"

Written next to the current directory: device_<id>.json -- treat it as a
credential, back it up, and never commit it.
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import os
import sys
from pathlib import Path

import aiohttp
from midealan.cloud import get_midea_cloud
from midealan.const import ProtocolVersion
from midealan.discover import discover
from midealan.devices import device_selector

DEFAULT_CLOUD = "美的美居"


def say(*args: object) -> None:
    print(*args, flush=True)


def mask(value: str | None, keep: int = 6) -> str:
    if not value:
        return "-"
    value = str(value)
    return value[:keep] + "..." if len(value) > keep else "***"


def local_discover(host: str | None) -> dict | None:
    broadcast = None
    if host:
        broadcast = ".".join(host.split(".")[:3]) + ".255"
    say(f"[1/4] 局域网发现{' ' + host if host else ''} (广播 {broadcast or 'all'}) ...")
    try:
        found = discover(ip_address=broadcast)
    except Exception as exc:  # noqa: BLE001
        say(f"  ! 发现失败: {exc}")
        return None
    for device_id, info in found.items():
        say(
            f"  -> id={device_id} type=0x{info.get('type', 0):02X} "
            f"proto={info.get('protocol')} port={info.get('port')} "
            f"name={info.get('name')} model={info.get('model')} "
            f"sn={mask(info.get('sn'))}"
        )
        return {"device_id": device_id, **info}
    say("  ! 没有收到发现应答（设备是否和本机在同一网段？）")
    return None


async def cloud_lookup(session: aiohttp.ClientSession, cloud_name: str,
                       account: str, password: str):
    say(f"[2/4] 登录 {cloud_name} 云端 ...")
    cloud = get_midea_cloud(cloud_name, session, account, password)
    if not await cloud.login():
        say("  ! 登录失败：账号或密码不正确，或触发了风控（先在官方 App 正常登录一次再试）")
        return None, None
    say("  登录成功")

    homes = await cloud.list_home() or {}
    say(f"[3/4] 家庭组: {len(homes)} 个")
    appliances: dict[int, dict] = {}
    for home_id in homes:
        try:
            appliances.update(await cloud.list_appliances(str(home_id)) or {})
        except Exception as exc:  # noqa: BLE001
            say(f"  ! 读取家庭 {home_id} 失败: {exc}")
    if not appliances:
        say("  ! 该账号下没有设备")
        return cloud, None

    for appliance_id, info in appliances.items():
        say(
            f"  -> appliance={appliance_id} type=0x{info.get('type', 0):02X} "
            f"name={info.get('name')} model={info.get('model')} "
            f"online={info.get('online')}"
        )
    return cloud, appliances


async def try_local(local: dict, token: str, key: str, cloud_name: str) -> bool:
    proto = local.get("protocol")
    device = device_selector(
        name=local.get("name") or "midea_ac",
        device_id=int(local["device_id"]),
        device_type=int(local["type"]),
        ip_address=local.get("ip") or "127.0.0.1",
        port=int(local.get("port") or 6444),
        token=token,
        key=key,
        device_protocol=proto if isinstance(proto, ProtocolVersion) else ProtocolVersion(int(proto)),
        model=local.get("model") or "",
        subtype=int(local.get("subtype") or 0),
        customize="",
        mac=local.get("mac"),
        serial_number=local.get("sn"),
        sn8=local.get("sn8"),
        cloud_name=cloud_name,
    )
    try:
        await device.open()
    except Exception as exc:  # noqa: BLE001
        say(f"  ! 启动连接失败: {exc}")
        return False

    for _ in range(40):
        await asyncio.sleep(0.5)
        if device.available:
            break
    if not device.available:
        say("  ! 已连接但设备未上报状态（token 不匹配）")
        await device.close()
        return False

    say("  ✓ 本地认证通过，设备状态：")
    for attr in ("power", "mode", "target_temperature", "indoor_temperature",
                 "outdoor_temperature", "indoor_humidity"):
        say(f"      {attr} = {device.get_attribute(attr)}")
    await device.close()
    return True


async def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--account", "-a", default=os.getenv("MIDEA_ACCOUNT"))
    parser.add_argument("--password", "-p", default=os.getenv("MIDEA_PASSWORD"))
    parser.add_argument("--cloud", default=DEFAULT_CLOUD,
                        help=f"美的美居 | SmartHome | NetHome Plus | Midea Air (默认 {DEFAULT_CLOUD})")
    parser.add_argument("--host", default=None, help="设备 IP；不填则全网段广播发现")
    args = parser.parse_args()

    account = args.account or input("美的账号（手机号/邮箱）: ").strip()
    password = args.password or getpass.getpass("密码（输入不回显）: ")

    local = local_discover(args.host)
    if not local:
        return 1

    async with aiohttp.ClientSession() as session:
        cloud, appliances = await cloud_lookup(session, args.cloud, account, password)
        if cloud is None:
            return 2
        if not appliances:
            return 3

        target = appliances.get(int(local["device_id"]))
        if target is None:
            acs = {k: v for k, v in appliances.items() if int(v.get("type", 0)) == 0xAC}
            if len(acs) != 1:
                say(f"  ! 找不到匹配的空调（账号下空调 {len(acs)} 台），请用 --host 指定设备")
                return 4
            target = next(iter(acs.values()))

        appliance_id = next(k for k, v in appliances.items() if v is target)
        say(f"[4/4] 申请 token (appliance={appliance_id}) ...")
        keys = await cloud.get_cloud_keys(appliance_id)
        if not keys:
            say("  ! 云端没有返回 token（美的可能已关停该接口，或设备未绑定在该账号）")
            return 5
        for method, item in keys.items():
            say(f"  method {method}: token={mask(item.get('token'))} key={mask(item.get('key'))}")

    for method, item in keys.items():
        say(f"  -> 用 method {method} 的 token 尝试本地连接 ...")
        if await try_local(local, item["token"], item["key"], args.cloud):
            out = {
                "device_id": local["device_id"],
                "name": local.get("name"),
                "device_type": local["type"],
                "ip": local.get("ip") or args.host,
                "port": local.get("port"),
                "protocol": int(local.get("protocol", 3)),
                "model": local.get("model"),
                "subtype": local.get("subtype"),
                "mac": local.get("mac"),
                "sn": local.get("sn"),
                "sn8": local.get("sn8"),
                "cloud_name": args.cloud,
                "appliance_id": appliance_id,
                "token_method": method,
                "token": item["token"],
                "key": item["key"],
            }
            path = Path.cwd() / f"device_{local['device_id']}.json"
            path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
            say(f"\n✓ 成功，已保存 {path}")
            say("  这是永久凭据，请立刻备份；不要提交到任何仓库。")
            return 0

    say("\n✗ 云端给了 token，但本地认证没过。检查端口/协议，或 token 已失效。")
    return 6


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(asyncio.run(main()))
