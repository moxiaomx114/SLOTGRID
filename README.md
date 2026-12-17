<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-banner-light.svg">
  <img src="docs/assets/hero-banner-light.svg" alt="SLOTGRID 时隙协议 v2.12.0">
</picture>

# SLOTGRID · 时隙协议

[![版本 v2.12.0](https://img.shields.io/badge/version-2.12.0-151618?style=flat-square)](#实测范围)
[![Android versionCode 49](https://img.shields.io/badge/android-49-fffa00?style=flat-square&labelColor=151618&color=fffa00)](#双端能力)
[![MIT](https://img.shields.io/badge/license-MIT-00a77d?style=flat-square)](LICENSE)

> 课表、校园通勤、休息边界和待办任务，在本机排成可以检查、可以撤回的日程。

[完整使用指南（Markdown）](docs/USER_GUIDE.md)　·　[终末地交互式官网（GitHub Pages `/docs`）](docs/index.html)　·　[交互式网页指南（`docs/guide.html`）](docs/guide.html)　·　[MIT 协议](LICENSE)

## 解决什么问题

校园日程的难点不在于列出任务，而在于判断一段空窗是否真的可用。SLOTGRID 同时考虑课程、跨楼通勤、午休、静默时段、硬截止、任务依赖和最小连续时长。

- Android 端使用 SQLite 和 WebView 工作台，离线即可导入课表、建图和排程。
- 可选 OpenAI-compatible 接口，把自然语言拆成 Router、Struct、Plan、Audit 四级流水线。
- 电脑端 FastAPI HTTPS 控制台负责配对审批、LWW 冲突自动合并、20 步跨端前向回退与 L1–L5 工具视图。
- 双端默认走 `adb reverse` 与 `127.0.0.1` 安全回环并支持 `<0.5s` 前台长轮询自动同步（后台零轮询）；在桌面端开启 `--allow-lan` 且手机端手动授权后，也可选用局域网 HTTPS 证书指纹直连。

## 真机实测

| 01 快门片头 | 02 整周课表 | 03 四级智能体流水线 | 04 2.5D 校园沙盘 |
| :---: | :---: | :---: | :---: |
| <img src="docs/screenshots/01-shutter-intro.jpg" width="200" alt="01 快门片头"> | <img src="docs/screenshots/02-slots-week.jpg" width="200" alt="02 整周课表"> | <img src="docs/screenshots/03-agent-pipeline.jpg" width="200" alt="03 四级智能体流水线"> | <img src="docs/screenshots/04-campus-25d-sandbox.jpg" width="200" alt="04 2.5D 校园沙盘"> |

| 05 零记忆审计审批卡 | 06 任务积木落盘 | 07 90 分钟课间空窗 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/05-agent-audit-review.jpg" width="220" alt="05 零记忆审计审批卡"> | <img src="docs/screenshots/06-slots-blocks-placed.jpg" width="220" alt="06 任务积木落盘"> | <img src="docs/screenshots/07-slots-gap-window.jpg" width="220" alt="07 90 分钟课间空窗"> |

图片来自 `v2.10.x` Android 实体机实测，已做隐私脱敏。画面中的吉林大学·前卫南区只作为样例校区名称，不包含个人课表或教师信息。

## 双端能力

### 手机端

- 四标签页减法界面打磨（`01 TRIP / 02 SLOTS / 03 PLAN / 04 SETUP`），信息层级更紧凑清晰：
  - `01 TRIP` 查看下一站、实测通勤、当前日计划与工位牌进度。
  - `02 SLOTS` 支持 CSV、ICS、TXT、JSON、XLSX 导入，提供周视图、日视图与待排积木（适配夜间高对比度选择态）。
  - `03 PLAN` 支持自然语言预览、clarify 多选、活跃习惯 7 天自动展开进课表积木、受控删除、审计与跨日一键撤回。
  - `04 SETUP` 的 01/07–07/07 分别管理外观动效、课表、校园、通行、休息排程、AI 与双端同步；其中 `03/07` 校园地图与 `07/07` 同步页内置**跨端 20 步前向修正回退**，`07/07` 提供 **Opt-in 局域网 HTTPS 开关**。
- **安装包与后台极简瘦身**：单 ABI `arm64-v8a` 结合 R8 与 `shrinkResources`，安装包瘦身为 `18.96 MB`；实时胶囊通知拆入 `:live` 独立进程（`~8.6 MB PSS`），切入后台自动休眠定时轮询，最小化后零后台同步耗电。
- **前台实时自动同步**：应用处于前台且已配对时，通过 `<0.5s` 长轮询与 LWW 时间戳自动合并实时拉取桌面端变更，无陈旧冲突死锁。
- 默认保留冷启动和热启动完整片头。离线模式无需 Key。

### 电脑端

`web_console/` 按 L1–L5 分为智能体总控台、周视图与习惯、校园拓扑、黑匣与基准、同步工坊。

- **L3 1:1 正北朝上（North-Up）2.5D 校园地图**：与手机端沙盘保持 1:1 坐标与建筑样式对齐，支持 **800ms 防抖自动保存**、`↶ 撤回` / `Ctrl+Z` 快捷键与最近 20 步历史版本抽屉。
- **L3 / L5 跨端 20 步前向修正回退**：支持查看近期跨端变更历史并一键发起前向补偿 revision 回退，双端实时同步收敛。
- **安全回环与可选局域网直连**：默认绑定 `127.0.0.1:8766` 配合 USB 隧道；如需局域网无线直连，可显式传入 `--allow-lan` 启用（或使用便携包内的 `启动SLOTGRID控制台(含局域网直连).bat`）。

```powershell
cd work/mobile-app-stage
python -m pip install -r requirements-sync.txt
python slotgrid_server.py --host 127.0.0.1 --port 8766 --open-console
# 可选：开启局域网 HTTPS 直连（仍受一次性配对码与证书指纹校验保护）
python slotgrid_server.py --allow-lan --port 8766 --open-console
```

CLI 默认端口是 8765。上面的 USB 工作流命令把端口覆盖为 8766；Windows 用户也可直接使用 Releases 提供的免配置便携包 `SLOTGRID-Windows-v2.12.0-x64-portable.zip`。

## 发行包下载与 v2.11.0–v2.12.0 升级亮点

前往 GitHub 项目页 **Releases** 获取最新 `v2.12.0` 安装包，并用校验文件核对摘要：

| 平台 / 文件 | 文件名 | 大小 / 说明 |
| --- | --- | --- |
| Android 客户端 | `SLOTGRID-Android-v2.12.0-arm64.apk` | `18.96 MB`（`versionCode 49`，单 ABI `arm64-v8a` + R8/`shrinkResources`），**适用主流 64 位安卓设备（较 v2.10.14 瘦身 74%）** |
| Windows 桌面端 | `SLOTGRID-Windows-v2.12.0-x64-portable.zip` | 64 位免安装便携包，内置 `SLOTGRID-Desktop.exe`、USB 默认回环脚本与局域网直连启动脚本 |
| SHA-256 校验 | `SHA256SUMS-v2.12.0.txt` | 覆盖上述 Android APK 与 Windows 便携压缩包的 SHA-256 摘要 |

- **APK 深度瘦身与 `:live` 隔离进程**：精简冗余原生依赖并开启 R8 + `shrinkResources`，主包体积压至 `18.96 MB`；实况胶囊隔离至 `:live` 进程（`~8.6 MB PSS`），后台定时轮询自动休眠。
- **双端 `<0.5s` 前台实时自动同步 + LWW 自动合并**：基于 `/api/v2/sync/wait` 前台长轮询与 LWW 策略自动收敛，告别旧版冲突卡死，切到后台立即取消轮询。
- **L3 1:1 North-Up 2.5D 地图与跨端 20 步前向回退**：桌面端 L3 与手机沙盘 1:1 对齐并支持 800ms 防抖保存与 `Ctrl+Z`，桌面 L3/L5 与手机 `04 SETUP -> 03/07 & 07/07` 共享 20 步历史回退。
- **安全回环默认 + Opt-in 局域网 HTTPS**：默认保持 `127.0.0.1` + USB `adb reverse`，按需通过 `--allow-lan` 与手机端开关开启带证书指纹校验的局域网直连。

## 原生约束与审计

多级智能体会把自然语言映射到六组原生约束。

| 约束 | 例句 |
| --- | --- |
| `earliestStartMin` | 明天最早 18:30 开始 |
| `latestEndMin` | 最晚 21:30 结束 |
| `blockedWeekdays` | 周一和周三不安排 |
| `avoidWindows` | 避开 19:00–19:40 晚饭 |
| `afterEventRef` | 写完实验报告后再取快递 |
| `splittable` 与 `minChunkMin` | 可拆成两段，每段至少 25 分钟 |

审计检查真实空窗、课程、通勤、静默时段、午休和依赖顺序。用户确认后才写入 revision，批量删除或暂停先预览，完成后可一键撤回。未知地点会以 `UNKNOWN_NODE` 和 `OFFLINE_NODE_REQUIRED` 阻断，要求先补录校园节点。

## 系统结构

```mermaid
flowchart LR
  A[Android WebView 工作台] --> B[SQLite 本机数据]
  B --> C[四级多智能体]
  C --> D[零记忆硬审计]
  D --> E[确认后 revision]
  P[PC FastAPI HTTPS] -->|USB adb reverse| A
  P --> F[L1-L5 桌面控制台]
  G[校园拓扑与通勤样本] --> C
```

四个工程护栏贯穿两端。

1. Windows `windows_restricted_job` 沙盒限制进程权限、环境和时长。
2. 零记忆审计器独立检查硬约束，长期记忆不会改写本次输入事实。
3. 受控删除保留预览、revision 和撤回动作。
4. 实测样本经过突发隔离、离群过滤和用户审批后，才形成进化提案。

## 实测范围

| 项目 | 结果 | 边界 |
| --- | --- | --- |
| B1 沙盒 | 46 / 46 | activeBackend 是 `windows_restricted_job`。Docker 当时不可用，没有容器实测。 |
| B4 固定样例 | 离线脚本 55.56%，多级智能体 100% | 只代表固定 18 用例。真实 API 下单智能体 17/18 可用且通过率 41.18%，多级智能体 100%。 |
| M4 E2E | Android 14 隔离模拟器 11 / 11 | 不是实体机 E2E。 |
| 真机图片 | 7 张 | 用于界面和交互展示，已做隐私脱敏。 |

B4 真实多级臂记录 48 次模型调用、平均耗时 2902.925 ms、源码 Token 估算费用 `$0.016024`、4 次返工。离线多级臂为 48 次工具调用、128.088 ms、3 次返工。

## 快速上手

- **只用手机**：从 GitHub 项目页打开 Releases 下载 `SLOTGRID-Android-v2.12.0-arm64.apk`（`18.96 MB`，适用主流 64 位安卓设备（较 v2.10.14 瘦身 74%））并按 `SHA256SUMS-v2.12.0.txt` 校验，按 [手机场景](docs/USER_GUIDE.md#场景一新手机零门槛上手) 导入课表。
- **接入 AI**：在 Android 设置中填写端点、模型和 `<YOUR_API_KEY>`，按 [AI 场景](docs/USER_GUIDE.md#场景三ai-多级智能体实战指南) 测试连接。
- **双端同步**：在电脑端解压 `SLOTGRID-Windows-v2.12.0-x64-portable.zip` 或运行源码服务端，执行 `adb reverse tcp:8766 tcp:8766`（或按需开启 `--allow-lan` 局域网 HTTPS），按 [同步场景](docs/USER_GUIDE.md#场景五双端-usb-与局域网实时同步) 完成配对与 `<0.5s` 前台实时同步。
- **开发复现**：按 [验证场景](docs/USER_GUIDE.md#场景六开发者验证18-用例基准复现沙盒维护与-windows-ascii-镜像编译-apk) 跑单测和基准。

## 仓库地图

- `docs/`　官网、指南、SVG 头图和脱敏截图。
- `work/mobile-app-stage/mobile/`　Expo / React Native 壳、SQLite、WebView 和桥接。
- `work/mobile-app-stage/web_workbench/slotgrid/`　手机端静态工作台。
- `work/mobile-app-stage/web_console/`　电脑端 L1–L5 控制台。
- `work/mobile-app-stage/slotgrid_server.py`　FastAPI HTTPS 服务入口。
- `work/mobile-app-stage/sync_v2_protocol.py`、`sync_api.py`　V2 同步协议。
- `work/mobile-app-stage/multi_agent_v2.py`、`benchmark_v2.py`、`sandbox_v2.py`　智能体、基准和沙盒。

## 隐私与安全

课表、日程和本机数据库默认留在设备上。配置在线模型时，相关输入和上下文会发送给所选服务。Key、配对串和 JSON 备份不要提交到仓库，文档示例统一使用 `<YOUR_API_KEY>`。同步默认仅绑定 `127.0.0.1` 与 USB 回环隧道；仅当桌面端显式传入 `--allow-lan` 且手机端手动开启局域网开关后，才启用带 SHA-256 证书指纹校验的局域网 HTTPS 直连。L3 记忆和 L2 情景样本受授权开关控制。

[阅读交互式官网](docs/index.html)　·　[阅读原生使用指南](docs/USER_GUIDE.md)　·　[MIT License](LICENSE)
