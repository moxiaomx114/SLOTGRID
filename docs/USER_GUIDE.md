[← 返回 README](../README.md)　·　[打开交互式使用指南](./guide.html)

# SLOTGRID 使用指南

> 版本 `v2.12.0`，Android `versionCode 49`。课表、校园通勤和待办任务默认在本机排程，AI 与双端实时同步（默认 USB + 可选局域网 HTTPS）按需启用。

## 选路表

| 目标 | 准备 | 第一动作 | 章节 |
| --- | --- | --- | --- |
| 单手机离线排程 | 兼容 64 位 Android 设备（`arm64-v8a`） | 从 GitHub Releases 下载 `SLOTGRID-Android-v2.12.0-arm64.apk`（`18.96 MB`） | [场景一](#场景一新手机零门槛上手) |
| 接入 AI | OpenAI 兼容端点和个人 Key | 在 06/07 保存模型配置 | [场景三](#场景三ai-多级智能体实战指南) |
| 双端实时同步 | Windows 便携包或 Python 3.10+、ADB（USB 线或同局域网） | 电脑启动 8766（默认 USB 回环，可选 `--allow-lan`） | [场景五](#场景五双端-usb-与局域网实时同步) |
| 开发复现 | Python 虚拟环境、Node、Android SDK | 先运行单测 | [场景六](#场景六开发者验证18-用例基准复现沙盒维护与-windows-ascii-镜像编译-apk) |

## 场景一：新手机零门槛上手

当前发布版本为 `v2.12.0`（Android `versionCode 49`），提供单 ABI `arm64-v8a` 安装包 `SLOTGRID-Android-v2.12.0-arm64.apk`（**`18.96 MB`**），已启用 R8 混淆与 `shrinkResources` 资源裁剪——**适用主流 64 位安卓设备（较 v2.10.14 瘦身 74%）**。前往 **GitHub 项目页 → Releases** 下载安装包及 `SHA256SUMS-v2.12.0.txt` 校验文件即可；如暂未发布发行包，可按场景六自行编译。

内置校区与通行模板可直接作为起点，课程按需要导入或录入。手机端默认保留“冷启动 + 热启动（后台切回）”和“完整动画模式”。v2.11.0–v2.12.0 将实况胶囊与通知服务隔离进 `:live` 独立进程（仅约 `~8.6 MB PSS`），并在切入后台时自动休眠定时轮询，最小化后零后台同步耗电。进入工作台后可在 `04 SETUP → 01/07` 调整片头频率。

1. 打开 01 TRIP，确认当前校区、出发点和下一节课。
2. 进入 02 SLOTS，导入 CSV、ICS、TXT、JSON 或 XLSX。
3. 进入 03 PLAN，输入一句小任务。审计通过后确认落盘，再回到 02 SLOTS 检查时隙积木。

![01 TRIP 启动片头](./screenshots/01-shutter-intro.jpg)

## 场景二：四大核心页面与七段式设置

四个入口经过 `v2.11.0–v2.12.0` 减法界面打磨（保留 `01/02/03/04` 工业编码与信号黄交互高亮），分别承担执行链上的一段工作。

- `01 TRIP / 行程`：查看下一站、实测通勤、倒角工位牌与日计划。
- `02 SLOTS / 课表`：查看周视图、日视图与待排积木（优化夜间模式选择框对比度），空窗统一以分钟呈现。
- `03 PLAN / 规划`：输入自然语言，信号黄高亮追踪 Router、Struct、Plan、Audit 阶段。
- `04 SETUP / 设置`：管理外观、课表、校园（含撤回历史）、通行、休息排程、AI 和双端实时同步。

04 SETUP 的七段设置如下。

1. 01/07 外观、动效与通知。管理日间/夜间、动效模式、片头频率、触觉、音效、课程提醒、Live Updates（隔离于 `:live` 独立进程，约 `~8.6 MB PSS`）和悬浮胶囊。
2. 02/07 课表导入与作息节次。支持本地解析与 02B AI 解析，导入前确认课程数量，可合并或替换。夏令时、冬令时、节次偏移和最小可用空窗参与排程。
3. 03/07 校园地图与路网配置。切换校区，增删建筑，拖拽节点，手动连路或断路，并与桌面端 L3 1:1 正北朝上沙盘对齐。页内支持「撤回上一步 / 最近跨端历史回退」，未知上课楼宇会提示补图。
4. 04/07 通行方式与速度校准。在 WALK、BIKE、SNOW 间切换，路段标注使用通勤耗时“分”。
5. 05/07 休息防卷保护与排程风格。松弛 50%、均衡 65%、冲刺 85%，再配置午休、夜间静默和专注上限。
6. 06/07 AI 多级智能体、分层记忆与进化中心。L1 会话退出即清，L2 SQLite 样本严禁直注，L3 原子事实由零记忆审计器保护。
7. 07/07 数据备份与双端实时同步。导出脱敏校园路网、导出完整个人数据 JSON、选择 JSON 恢复；支持 `<0.5s` 前台实时自动同步、LWW 自动合并（后台零轮询）、Opt-in 局域网 HTTPS 开关（默认关闭，仅走 `127.0.0.1` USB 隧道）、最近 20 步跨端历史回退与解除配对。

![02 SLOTS 整周课表](./screenshots/02-slots-week.jpg)

![04 SETUP 2.5D 校园沙盘](./screenshots/04-campus-25d-sandbox.jpg)

![02 SLOTS 90 分钟空窗](./screenshots/07-slots-gap-window.jpg)

## 场景三：AI 多级智能体实战指南

AI 只负责理解和候选排程，最终写入前必须通过硬审计并由用户确认。离线模式不需要 Key。

### 配置接口

1. 打开 04 SETUP → 06/07。
2. 填入 OpenAI-compatible 端点。默认模型为 deepseek-flash。
3. 填入 API Key。示例统一使用 <YOUR_API_KEY>，Key 只写入 Android 系统密钥库。
4. 保存配置并测试连接。更换账号前先清除旧 Key。

### 六维原生约束例句

| 字段 | 可复制例句 |
| --- | --- |
| earliestStartMin | 明天最早 18:30 开始 |
| latestEndMin | 最晚 21:30 结束 |
| blockedWeekdays | 周一和周三不要安排 |
| avoidWindows | 避开 19:00–19:40 的晚饭窗口 |
| afterEventRef | 写完实验报告后，再去取快递 |
| splittable / minChunkMin | 可拆成两段，每段至少 25 分钟 |

删除或暂停会先列出待办、习惯规则和排程积木的数量，确认后提交 revision，并支持跨日一键撤回。新建活跃习惯规则（如「每天背单词 30 分钟」）会自动按星期与偏好时段在未来 7 天展开为课表积木，且与「打卡 / 今天跳过 / 暂停 / 删除」同步联动。信息不足时，clarify 提供 2–3 个选项；地点不在校园拓扑中时，以 `UNKNOWN_NODE` 和 `OFFLINE_NODE_REQUIRED` 阻断，提示先补录建筑。

![03 PLAN 四级智能体流水线](./screenshots/03-agent-pipeline.jpg)

![零记忆审计审批卡](./screenshots/05-agent-audit-review.jpg)

![课表积木落盘](./screenshots/06-slots-blocks-placed.jpg)

## 场景四：新电脑启动 PC 桌面控制台

桌面端是 FastAPI HTTPS 服务和静态控制台。CLI 默认端口是 8765，本指南使用 8766 供同步隧道使用。你可以直接下载 Releases 中的 Windows 便携包 `SLOTGRID-Windows-v2.12.0-x64-portable.zip`（配套 `SHA256SUMS-v2.12.0.txt`），也可以从源码运行。

### 方式 A：Windows 64 位便携包（免安装 Python）

解压 `SLOTGRID-Windows-v2.12.0-x64-portable.zip` 后，可直接使用根目录脚本：

- `启动SLOTGRID控制台.bat`：默认安全模式，仅绑定 `127.0.0.1:8766`（配合 USB `adb reverse`）。
- `启动SLOTGRID控制台(含局域网直连).bat`：以 `--allow-lan --port 8766` 启动 `SLOTGRID-Desktop.exe`，支持同局域网设备通过 HTTPS 证书指纹直连。

### 方式 B：从源码安装依赖（推荐先建独立虚拟环境）

~~~powershell
cd work/mobile-app-stage
python -m venv .venv
.\.venv\Scripts\Activate.ps1   # macOS / Linux 用: source .venv/bin/activate
python -m pip install -r requirements-sync.txt
~~~

### 启动 HTTPS 服务（默认安全回环 / 可选局域网）

~~~powershell
# 默认安全回环（推荐 · USB 隧道）
python slotgrid_server.py --host 127.0.0.1 --port 8766 --open-console
# 可选：开启局域网 HTTPS 直连（--allow-lan）
python slotgrid_server.py --allow-lan --port 8766 --open-console
~~~

第一次打开自签名 HTTPS 页面时，仅在确认本机或受信局域网地址后放行例外。控制台入口为 `/console/`。

L3 校园拓扑已升级为与手机端沙盘对齐的 **1:1 正北朝上（North-Up）2.5D 校园地图**，支持 **800ms 防抖自动保存**、`↶ 撤回` / `Ctrl+Z` 快捷键与最近 20 步历史版本抽屉；L3 与 L5 同步工坊均支持查看最近 20 步跨端变更并一键回退。需要桌面端模型时设置 `CAMPUS_LLM_API_KEY=<YOUR_API_KEY>`，同时可设置 `CAMPUS_LLM_URL` 与 `CAMPUS_LLM_MODEL`。不要把 Key 写进命令历史或仓库。

## 场景五：双端 USB 与局域网实时同步

v2.12.0 默认保持 `127.0.0.1` + USB `adb reverse` 安全回环，同时提供 **Opt-in 局域网 HTTPS 直连**、**双端 `<0.5s` 前台长轮询实时自动同步**、**LWW 时间戳自动合并**与**跨端 20 步前向修正回退**。

### 通道一：USB 反向隧道（默认推荐）

1. 打开手机开发者选项和 USB 调试，用数据线连接电脑。
2. 电脑端确认服务监听 `127.0.0.1:8766`。
3. 建立隧道：

~~~powershell
adb reverse tcp:8766 tcp:8766
adb devices
~~~

4. 在电脑端 L5 生成配对二维码或配对串（地址为 `https://127.0.0.1:8766`），核对一次性代码与 HTTPS 证书指纹。
5. 手机在 `04 SETUP → 07/07` 扫描或粘贴配对串，电脑端点击“批准配对”，状态变为已连接后即开启自动同步。

### 通道二：Opt-in 局域网 HTTPS（免数据线）

1. 电脑端运行 `启动SLOTGRID控制台(含局域网直连).bat` 或 `slotgrid_server.py --allow-lan --port 8766`，控制台会打印局域网 IP 与证书 SHA-256 指纹。
2. 手机端在 `04 SETUP → 07/07` 或配对页手动打开「允许局域网同步（Opt-in）」，扫码/输入配对串并核对指纹一致后批准配对。

### 前台实时同步、LWW 合并与跨端 20 步回退

- **<0.5s 前台长轮询 + 后台零轮询**：桌面端页面可见且已连接、手机端处于前台激活状态时，双方通过 `/api/v2/sync/wait` 实现亚秒级自动更新；切入后台或最小化立即中止轮询，不产生后台电量消耗。
- **LWW 自动合并（无陈旧冲突死锁）**：推送自动携带 `conflictStrategy: "lww"`，按时间戳自动收敛并归档被覆盖版本，告别旧版 409 冲突阻断。
- **跨端 20 步前向修正回退**：桌面端 L3/L5 与手机端 `04 SETUP → 03/07 & 07/07` 均可查看最近 20 步变更并一键回退，服务端通过 Forward Compensating Revision（`live_revision + 1`）还原并即时同步到另一端。

## 场景六：开发者验证、18 用例基准复现、沙盒维护与 Windows ASCII 镜像编译 APK

### 轻量验证

在 `work/mobile-app-stage` 下（已激活虚拟环境）运行：

~~~powershell
python -m unittest test_web_console_v2.py -v
python -m unittest test_sync_v2.py test_sandbox.py test_sandbox_v2.py
python -m unittest test_web_workbench.py
~~~

### B4 固定 18 用例

~~~powershell
python benchmark_v2.py --mode offline --out <LOCAL_EVIDENCE_DIR>/b4-offline.json
python benchmark_v2.py --mode real --out <LOCAL_EVIDENCE_DIR>/b4-real.json
~~~

B4 只代表固定样例集。离线脚本通过率 55.56%，多级智能体 100%。真实 API 下脚本为 55.56%，单智能体 17/18 可用且通过率 41.18%，多级智能体 100%。真实多级臂 48 次模型调用、平均 2902.925 ms、源码 Token 估算费用 `$0.016024`、4 次返工。离线多级臂为 48 次工具调用、128.088 ms、3 次返工。

### 沙盒维护

~~~powershell
python sandbox_maintenance.py status
python sandbox_maintenance.py cleanup
python sandbox_maintenance.py rebuild
~~~

B1 实测后端为 `windows_restricted_job`。Docker 当时不可用，没有容器实测。

### Windows ASCII 镜像构建

中文长路径可能触发 Gradle/CMake 路径限制。把 `work/mobile-app-stage/mobile` 复制到纯 ASCII 的 `<ASCII_MIRROR_DIR>`，配置 JDK 21 和 Android SDK 环境后执行：

~~~powershell
Set-Location <ASCII_MIRROR_DIR>\android
.\gradlew.bat assembleRelease --no-daemon -PslotgridAssetsDir=<ASCII_MIRROR_DIR>\android\app\src\main\assets\slotgrid -PslotgridCxxDir=<ASCII_CXX_DIR> -PreactNativeArchitectures=arm64-v8a
~~~

真机覆盖安装使用 adb install -r，不卸载应用，以保留本机 SQLite。M4 是 Android 14 隔离模拟器 11/11 E2E，不是实体机 E2E。

## 场景七：FAQ 排错与已知边界

### 端口占用

确认只有一个实例监听 8766。若临时换端口，服务端和 adb reverse 两侧必须使用同一个数字。

### HTTPS 提示

默认 USB 模式下仅对 127.0.0.1 的本机自签名证书放行例外；若开启 `--allow-lan`，请核对手机端与控制台显示的 SHA-256 证书指纹一致后再放行。

### 误改校园地图或日程如何回退

桌面端 L3 支持 800ms 防抖自动保存与 `Ctrl+Z` / `↶ 撤回`；桌面端 L3/L5 与手机端 `04 SETUP → 03/07、07/07` 均提供最近 20 步跨端前向修正回退，并会通过 LWW 实时同步到另一端。

### 热启动没有片头

热启动要求后台停留达到冷却阈值、动效开启且没有打开对话框。可在 01/07 重放片头。

### JSON 备份恢复

完整个人数据备份用于恢复日程和设置。脱敏校园路网导出不包含宿舍等私人节点，恢复前先保留当前备份。

### Docker 和 M4 的边界

B1 的 Docker 后端没有实测。M4 的 11/11 结果来自 Android 14 隔离模拟器。七张真机截图用于页面和交互展示，已完成隐私脱敏。

### 当前连接边界

双端同步默认采用 `127.0.0.1` 与 USB `adb reverse` 回环；仅在桌面端显式开启 `--allow-lan` 且手机端手动打开局域网开关后，才启用带 SHA-256 证书指纹校验的局域网 HTTPS 直连。在线模型请求会把相关输入发送给所选服务，离线模式不发送。

[返回 README](../README.md)　·　[打开交互式使用指南](./guide.html)
