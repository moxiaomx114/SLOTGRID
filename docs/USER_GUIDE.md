[← 返回 README](../README.md)　·　[打开交互式使用指南](./guide.html)

# SLOTGRID 使用指南

> 版本 `v2.10.14`，Android `versionCode 47`。课表、校园通勤和待办任务默认在本机排程，AI 与电脑同步按需启用。

## 选路表

| 目标 | 准备 | 第一动作 | 章节 |
| --- | --- | --- | --- |
| 单手机离线排程 | 兼容双 ABI 的 Android 设备 | 从 GitHub 项目页打开 Releases 并选择 APK | [场景一](#场景一新手机零门槛上手) |
| 接入 AI | OpenAI 兼容端点和个人 Key | 在 06/07 保存模型配置 | [场景三](#场景三ai-多级智能体实战指南) |
| 手机与电脑同步 | Python 3.10+、ADB、USB 数据线 | 电脑启动 8766，再执行 adb reverse | [场景五](#场景五手机-电脑-usb-严格同步) |
| 开发复现 | Python 虚拟环境、Node、Android SDK | 先运行单测 | [场景六](#场景六开发者验证18-用例基准复现沙盒维护与-windows-ascii-镜像编译-apk) |

## 场景一：新手机零门槛上手

当前发布版本为 `v2.10.14`（Android `versionCode 47`），发行包提供 `arm64-v8a` + `x86_64` 双 ABI 通用 APK。前往 **GitHub 项目页 → Releases** 下载安装即可；如暂未发布发行包，可按场景六自行编译。

内置校区与通行模板可直接作为起点，课程按需要导入或录入。手机端默认保留“冷启动 + 热启动（后台切回）”和“完整动画模式”。进入工作台后可在 04 SETUP → 01/07 调整片头频率。

1. 打开 01 TRIP，确认当前校区、出发点和下一节课。
2. 进入 02 SLOTS，导入 CSV、ICS、TXT、JSON 或 XLSX。
3. 进入 03 PLAN，输入一句小任务。审计通过后确认落盘，再回到 02 SLOTS 检查时隙积木。

![01 TRIP 启动片头](./screenshots/01-shutter-intro.jpg)

## 场景二：四大核心页面与七段式设置

四个入口分别承担执行链上的一段工作。

- 01 TRIP / 行程：查看下一站、实测通勤和日计划。
- 02 SLOTS / 课表：查看周视图、日视图和待排积木，空窗统一以分钟呈现。
- 03 PLAN / 规划：输入自然语言，查看 Router、Struct、Plan、Audit 阶段。
- 04 SETUP / 设置：管理外观、课表、校园、通行、休息排程、AI 和同步。

04 SETUP 的七段设置如下。

1. 01/07 外观、动效与通知。管理日间/夜间、动效模式、片头频率、触觉、音效、课程提醒、Live Updates 和悬浮胶囊。
2. 02/07 课表导入与作息节次。支持本地解析与 02B AI 解析，导入前确认课程数量，可合并或替换。夏令时、冬令时、节次偏移和最小可用空窗参与排程。
3. 03/07 校园地图与路网配置。切换校区，增删建筑，拖拽节点，手动连路或断路。未知上课楼宇会提示补图。
4. 04/07 通行方式与速度校准。在 WALK、BIKE、SNOW 间切换，路段标注使用通勤耗时“分”。
5. 05/07 休息防卷保护与排程风格。松弛 50%、均衡 65%、冲刺 85%，再配置午休、夜间静默和专注上限。
6. 06/07 AI 多级智能体、分层记忆与进化中心。L1 会话退出即清，L2 SQLite 样本严禁直注，L3 原子事实由零记忆审计器保护。
7. 07/07 数据备份与 USB 直连同步。导出脱敏校园路网、导出完整个人数据 JSON、选择 JSON 恢复，查看同步状态和冲突。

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

桌面端是 FastAPI HTTPS 服务和静态控制台。CLI 默认端口是 8765，本指南用 8766 供 USB 隧道使用。

### 安装依赖（推荐先建独立虚拟环境）

~~~powershell
cd work/mobile-app-stage
python -m venv .venv
.\.venv\Scripts\Activate.ps1   # macOS / Linux 用: source .venv/bin/activate
python -m pip install -r requirements-sync.txt
~~~

### 启动 HTTPS 服务

~~~powershell
python slotgrid_server.py --host 127.0.0.1 --port 8766 --open-console
~~~

第一次打开自签名 HTTPS 页面时，只对 127.0.0.1 放行本机例外。控制台入口为 /console/，L5 保留“USB 数据线直连（推荐 · 免 Wi-Fi）”。

校区可在 L3 切换或创建。需要桌面端模型时设置 CAMPUS_LLM_API_KEY=<YOUR_API_KEY>，同时可设置 CAMPUS_LLM_URL 与 CAMPUS_LLM_MODEL。不要把 Key 写进命令历史或仓库。

## 场景五：手机 ↔ 电脑 USB 严格同步

Wi-Fi 局域网配对保持关闭。手机端只接受 127.0.0.1 或 localhost，服务通过 ADB 反向隧道抵达。

1. 打开手机开发者选项和 USB 调试，用数据线连接电脑。
2. 确认服务监听 8766。
3. 建立隧道。

~~~powershell
adb reverse tcp:8766 tcp:8766
adb devices
~~~

4. 在 L5 生成配对二维码或配对串，核对一次性代码与 HTTPS 证书指纹。
5. 手机扫描或粘贴配对串，电脑端点击“批准配对”，状态变为已连接后再同步。

配对串中的地址应为 https://127.0.0.1:8766。出现 409 时，比较双方 revision，选择保留桌面端、采用手机端或提交合并 JSON。吊销设备后重新生成配对串，客户端会轮换 change_id，避免旧 outbox 重放。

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
.\gradlew.bat assembleRelease --no-daemon -PslotgridAssetsDir=<ASCII_MIRROR_DIR>\android\app\src\main\assets\slotgrid -PslotgridCxxDir=<ASCII_CXX_DIR> -PreactNativeArchitectures=arm64-v8a,x86_64
~~~

真机覆盖安装使用 adb install -r，不卸载应用，以保留本机 SQLite。M4 是 Android 14 隔离模拟器 11/11 E2E，不是实体机 E2E。

## 场景七：FAQ 排错与已知边界

### 端口占用

确认只有一个实例监听 8766。若临时换端口，服务端和 adb reverse 两侧必须使用同一个数字。

### HTTPS 提示

只对 127.0.0.1 的本机自签名证书放行例外，不要扩展到局域网地址。

### 热启动没有片头

热启动要求后台停留达到冷却阈值、动效开启且没有打开对话框。可在 01/07 重放片头。

### JSON 备份恢复

完整个人数据备份用于恢复日程和设置。脱敏校园路网导出不包含宿舍等私人节点，恢复前先保留当前备份。

### Docker 和 M4 的边界

B1 的 Docker 后端没有实测。M4 的 11/11 结果来自 Android 14 隔离模拟器。七张真机截图用于页面和交互展示，已完成隐私脱敏。

### 当前连接边界

双端同步严格使用 USB adb reverse 与回环地址，Wi-Fi 局域网配对保持关闭。在线模型请求会把相关输入发送给所选服务，离线模式不发送。

[返回 README](../README.md)　·　[打开交互式使用指南](./guide.html)
