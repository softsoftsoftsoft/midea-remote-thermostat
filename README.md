# 美的空调远端控温 · Midea Remote Thermostat

> 用一个几十块的易微联温湿度计，接管美的空调的设定温度 —— 全局域网、无 "滴" 声、
> 不碰开关机。装在一台 OpenWrt 路由器上，带 LuCI 界面和历史曲线。

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-OpenWrt-00A3E0.svg)](#环境要求)
[![Python](https://img.shields.io/badge/python-3.12%2B-3776AB.svg)](#环境要求)
[![LuCI](https://img.shields.io/badge/LuCI-24.10%2B-8C4FFF.svg)](#luci-界面)

![曲线预览](docs/preview.png)

---

## 为什么做这个

空调的温感在**回风口**，也就是机器自己身上。房间大一点、有西晒、出风口对着天花板，
结果就是"机器觉得到温度了，人坐的地方还热"——这是所有只靠空调自带温感的方案的通病。

这个项目把**远端测点**变成控制输入：放在你身边的温湿度计读数喂给守护进程，
由它去微调空调的**设定温度**，让你所在位置的温度落到目标值。

```
┌──────────────┐   eWeLink 云   ┌─────────────────┐   TCP 6444 局域网   ┌──────────┐
│ 温湿度计      │ ───HTTPS────► │ 守护进程         │ ─────token 直连───► │ 美的空调  │
│ (无本地接口)  │   (只能走云)    │ /opt/climate    │                    │          │
└──────────────┘               └─────────────────┘                    └──────────┘
```

空调这条链路是**纯本地**的：token/key 从美的云取一次（不过期），之后指令直接打 6444，
不经过美的云，断网也能控。只有温度计依赖云端。

## 特性

- **不响铃** —— 美的的"关闭声音"其实是每条指令帧里的一个位，这里每条都带静音位
- **不碰电源** —— 守护进程没有任何开关机权限，只在确认空调正在运行时调设定温度
- **自适应步长** —— 按偏差大小决定走多远，并在检测到过冲后自动收小，让室温稳定在小幅摆动内
- **满负荷保护** —— 回风温度远高于设定时不再空转下调
- **不跟人抢** —— 检测到有人改了设定，暂停 30 分钟
- **失效安全** —— 温度计离线、数据过期、空调离线，一律不动作
- **LuCI 界面** —— 状态卡片、历史曲线、参数调整，改完 60 秒内生效，不用重启服务
- **历史落盘** —— 按天写 JSONL，默认保留 30 天，可回看任意区间
- **专业图表** —— 用 [uPlot](https://github.com/leeoniya/uPlot) 渲染，悬停出数、拖动缩放

## 环境要求

| 项 | 要求 |
|---|---|
| 主机 | 任意 7×24 开机的 Linux；本项目按 **OpenWrt + procd** 写，其它发行版改 `init.d/climate` 即可 |
| Python | 3.12+（aarch64 / x86 都有 musllinux wheel，不需要编译） |
| 空调 | 美的或关联品牌，绑定在**美的美居**（或 SmartHome / NetHome Plus）账号下，与主机同一网段 |
| 传感器 | 易微联温湿度计，绑定在易微联账号下；**不需要**它支持局域网控制 |
| LuCI | 可选。OpenWrt 24.10+ 的现代 LuCI（JS 版） |

MIPS 路由器不建议——Python 依赖在 musl/mips 上很难装，换台机器跑守护进程即可。

## 快速开始

### 1. 取 token（在能访问空调局域网段的机器上）

```bash
pip install "midea-lan @ git+https://github.com/wuwentao/midea-lan.git@main"
python tools/get_token.py --account 你的美的账号 --host 192.168.1.50
```

脚本会：登录美的云 → 列出设备 → 申请 token/key → **当场用这个 token 连接空调验证** →
写出 `device_<id>.json`。看到 `✓ 本地认证通过` 才算成功。

> 这个文件是**永久凭据**。美的正在陆续关停云端取 token 的接口，拿到之后务必备份。
> 一旦丢失，新设备可能再也加不进来。

### 2. 组装配置

把 `device_<id>.json` 的内容整段放进 `midea` 字段，填上易微联账号，另存为 `config.json`：

```bash
cp config.example.json config.json
chmod 600 config.json
```

易微联手机号要写成 **E.164**（`+8613800000000`），否则会被 API 的格式校验拒掉。

### 3. 装依赖（OpenWrt）

```sh
apk add python3 python3-pip
pip3 install aiohttp pycryptodome aiofiles colorlog defusedxml ifaddr platformdirs typing_extensions
pip3 install "midea-lan @ git+https://github.com/wuwentao/midea-lan.git@main"
```

### 4. 部署

```sh
sh install.sh
```

脚本会装守护进程、procd 服务、LuCI 页面，并保留已有的 `config.json`。

### 5. 先观察，再启用

```sh
/etc/init.d/climate start
sleep 60 && cat /tmp/climate_status.json
```

先保持 `control.enabled = false`，看几轮日志确认读数正常，再在界面上打开。

## 配置参考

```jsonc
"control": {
  "enabled": true,               // 总开关；false 只记录不动作
  "paused": false,               // 暂停（也可用 touch PAUSE 文件）
  "mode": "cool",                // 目前只实现了制冷
  "target_temperature": 26.0,    // 你希望温度计所在位置达到的温度
  "hysteresis": 0.5,             // 死区，偏差在 ±0.5°C 内不动
  "min_interval_seconds": 300,   // 两次动作的最短秒数；0 = 不限制
  "setpoint_min": 18.0,          // 设定温度能调到的最低值
  "setpoint_max": 30.0,          // 设定温度能调到的最高值
  "auto_step": true,             // 按偏差自适应步长
  "step_max": 1.0,               // 单次最大步长
  "step_min": 0.5,               // 单次最小步长（等于设备步进时最细）
  "setpoint_step": 0.5,          // 设备接受的设定温度步进
  "swing_target": 1.0,           // 期望的房间摆动幅度
  "swing_window_minutes": 180,   // 用多长的窗口评估摆动
  "manual_override_minutes": 30, // 检测到人工改设定后暂停多久
  "poll_seconds": 60,            // 温度计轮询周期
  "windup_guard": true,          // 满负荷时不再空转下调
  "windup_margin": 1.5,          // 回风温度比设定高多少算满负荷
  "sensor_max_step": 2.0,      // 单轮读数跳变超过这个值则忽略（手持传感器等）
  "log_retention_days": 30       // 历史保留天数
}
```

**关于最小间隔。** 这是唯一的节流手段，没有"每小时额度"之类的隐藏配额。
设成 300 秒意味着最多每小时 12 次，设成 0 则是每轮采样最多一次。
低于 300 秒时界面会提示：压缩机在短时间内被反复加载，启动电流冲击变大、
润滑油回流不足，长期会缩短寿命。

## LuCI 界面

装好后在 **LuCI → 状态 → 空调控温**（装完需重新登录一次 LuCI）。

- **状态卡片**：远端室温、湿度、回风温度、空调开关与设定、目标温度、温度计电量
- **历史曲线**：可选近 24 小时 / 3 天 / 7 天 / 本周，也可自定义起止时间。
  数据直接从按天分文件的日志里读，窗口内任意区间都能看。
  - 橙色：远端室温；紫色：空调回风温度
  - 蓝色虚线：空调设定温度（关机期间断开）
  - 绿色虚线：目标温度（阶梯线，能看出什么时候改过）
  - 灰色遮罩：关机时段，遮罩在最上层，里面的曲线会一起变淡
  - 绿色/红色竖线：开机/关机，时刻直接标在 X 轴上
  - 鼠标移到图上会出十字准星，图例实时显示该时刻的室温、回风、目标、设定
  - 在图上横向拖动可放大时间轴，双击恢复
- **设置**：启用、暂停、目标温度、死区、最小间隔、设定温度上下限、自适应步长

保存后约 60 秒生效——守护进程每轮检查 `config.json` 的修改时间，
只热加载控制参数；改 `midea`/`ewelink` 凭据仍需重启服务。

## 运行期文件

| 路径 | 内容 |
|---|---|
| `/opt/climate/config.json` | 设置与凭据（600） |
| `/opt/climate/logs/YYYY-MM-DD.jsonl` | 每分钟一条采样，按天分文件 |
| `/opt/climate/state.json` | 自适应增益，跨重启保留 |
| `/opt/climate/PAUSE` | 存在即暂停（命令行急停用） |
| `/tmp/climate_status.json` | 最新状态，界面读它 |
| `/tmp/climate_chart.json` | 24 小时降采样曲线 |

## 工作原理（摘要）

完整的协议细节见 [docs/原理.md](docs/原理.md)，部署记录见 [docs/部署.md](docs/部署.md)。

**每轮做什么**

1. 读温度计、读空调状态
2. 空调关着 → 什么都不做
3. 偏差在死区内 → 不动
4. 没到最小间隔 → 等
5. 否则按 `|偏差| × 系数` 算步长（限制在 `step_min`～`step_max`，对齐 0.5°C），
   在 `setpoint_min`～`setpoint_max` 内移动设定温度

**为什么是调设定温度而不是开关机**

定频压缩机启停有最小间隔要求，按阈值开关机会导致频繁启停。
微调设定温度不仅避免了这一点，还顺带学出了测点与回风口之间的固定偏差。

**两个反直觉的坑**

- 美的 `set` 帧**自带 power 位**。基于"以为还开着"的旧缓存构建一条调温指令，
  帧里的 `power=1` 会把已经关掉的空调重新打开。所以每次动作前都要强制刷新状态复查。
- 静音不是设备设置，而是帧里的 `0x40` 位。所以在官方 App 里关掉声音，
  换个 App 联动照样会响。

## 常见问题

**为什么图表只有今天的数据？**
历史从日志文件开始写的那一刻才有。路由器默认的 syslog 是环形缓冲，只保留十来小时；
这个项目会把日志写到 `/opt/climate/logs/`，所以从现在起不会再丢。

**suspended(还剩 N 分钟) 是什么？**
检测到有人用遥控器或 App 改了设定温度，控制器主动让路 `manual_override_minutes`（默认 30 分钟），期间不发任何指令，只记录。
倒计时结束自动恢复。这是"不跟人抢"的实现。

**各状态含义一览**

| action | 含义 |
|---|---|
| disabled(只观察) | 总开关关着，只记录 |
| paused(已暂停) | 手动暂停中 |
| 空调关闭，不动作 | 空调关着——系统没有开关机权限 |
| 冷却中：距上次 N 秒 | 没到最小间隔 |
| suspended(人工改设定) | 刚检测到人工改动，开始让路 |
| suspended(还剩 N 分钟) | 让路倒计时中 |
| 空调已满负荷…暂不下调 | 回风温度远高于设定，压缩机已满载 |
| 维持 | 偏差在死区内 |
| 已到设定下限/上限 | 撞到用户配置的区间边界 |

**为什么设定温度不动了？**
看 `climate_status.json` 里的 `action`。常见的三种：
`空调关闭，不动作`（没有电源权限）、`冷却中：距上次 N 秒`（没到最小间隔）、
`空调已满负荷…暂不下调`（压缩机已经在满载，再降也没用）。

**会不会自己把空调打开？**
不会。代码里没有任何一处发送 power 指令，连关机指令都没有。

**空调还会响吗？**
本系统发的指令不会。其它 App（智慧生活等）仍会——它们带自己的提示音位。

**支持暖气吗？**
只实现了制冷。暖气需要改 `Controller` 里的 `mode` 判断，改动不大。

**token 丢了怎么办？**
先翻备份。没有备份的话，唯一的办法是在改过 token 之前的 App 缓存里找，
或者重新把设备加到一个新账号里（美的正在关闭这条路）。

## 目录结构

```
.
├── climate_daemon.py         主程序（守护进程）
├── config.example.json       配置模板
├── install.sh                一键部署
├── init.d/climate            procd 服务
├── scripts/target.sh         命令行改目标温度
├── ewelink_lite/             eWeLink 云客户端（vendored，见 NOTICE.md）
├── luci/                     LuCI 页面：菜单、ACL、视图、图表库
├── tools/
│   ├── get_token.py          从美的云取本地控制 token
│   ├── probe_ac.py           只读探测空调状态
│   ├── beep_probe.py         验证指令帧里的静音位
│   └── backfill.py           用 syslog 回填历史
├── tests/test_controller.py  控制器离线测试（假设备，不连空调）
└── docs/
    ├── 原理.md               协议与设计细节
    ├── 部署.md               一步步的部署记录
    └── preview.png           README 顶部截图
```

## 安全说明

- `config.json` 含美的 token/key 和易微联密码，**等价于这台空调的长期控制权**。
  权限设为 `600`，且已在 `.gitignore` 里。提交前请自己再 `git status` 看一眼。
- `device_*.json` 同样是凭据，不要提交、不要贴到论坛。
- LuCI 页面走的是 rpcd 的文件接口，权限由
  `luci/usr/share/rpcd/acl.d/luci-app-climate.json` 限定到具体路径，没有另开 HTTP 端口。
- 共享空间（办公室、合租）慎用：自动改设定会影响别人。建议先开观察模式跑两天。

## 兼容性

- **空调**：V3 与 V2 协议的美的空调（以及部分关联品牌）。V3 需要 token，V2 不需要。
- **传感器**：任何能在易微联云里读到温度和湿度的 WiFi 设备；不需要支持局域网控制。
- **路由器**：aarch64 / x86 的 OpenWrt 24.10+；其它 Linux 发行版也能跑，换个 init 脚本。

## 已知限制

- 只实现制冷逻辑。
- 温度计走云端轮询，不是推送。60 秒延迟对温度这种慢变量够用，但不适合需要秒级响应的场合。
- 依赖 eWeLink 的非官方云端接口（SonoffLAN 那套）。易微联改协议时需要跟着改。
- 历史曲线是 5 分钟降采样的，原始数据在 JSONL 里。

## 致谢

- [midea-lan](https://github.com/wuwentao/midea-lan) —— 美的局域网协议实现，本项目的地基
- [midea_ac_lan](https://github.com/wuwentao/midea_ac_lan) —— Home Assistant 集成，取 token 的思路来源
- [SonoffLAN](https://github.com/AlexxIT/SonoffLAN) —— `ewelink_lite/` 来自这里（MIT，见 [NOTICE](ewelink_lite/NOTICE.md)）
- [uPlot](https://github.com/leeoniya/uPlot) —— 时序图表库（MIT），vendored 在 `luci/www/luci-static/resources/climate/`

## License

[MIT](LICENSE)
