# SLOTGRID 项目说明（v2.10.7 / versionCode 40）

## 当前版本摘要

SLOTGRID 是双端离线优先校园多级智能体排程与治理系统。唯一课程交付报告位于 outputs/《从零到大模型》结课项目报告-SLOTGRID时隙协议-终版.md，Sprint 实测证据集中于 outputs/evidence/。

- v1 三层角色治理，提供结构化任务、plan/audit 白名单、有限返工、超时、主动取消和转人工。
- v2 手机 WebView / Expo 与桌面控制台支持离线排程和 revision 增量同步。
- 原生约束字段 earliestStartMin、latestEndMin、blockedWeekdays、avoidWindows、afterEventRef、splittable、minChunkMin。
- Top-8 校区上下文与零记忆硬审计；未知线下地点使用 UNKNOWN_NODE、OFFLINE_NODE_REQUIRED 阻断。
- delete_or_pause 预览确认、revision 校验和撤销；clarify 早退提供 2–3 项选项；重复习惯展开为实际实例。
- USB 严格配对，屏蔽 Wi-Fi LAN 配对。M4 验证双向同步。
- 自主进化含训练反馈、冻结 Holdout、隔离评估、晋级观察与退化回滚。

## 安全与测试实况

B1 activeBackend 为 windows_restricted_job。RestrictedToken、Low IL RID 4096、Job Object、ACL、Python audit hook、环境白名单和超时强杀有实测记录。测试 46/46 OK、0 failures、0 errors、0 skips。Docker 本次不可用且未配置摘要，不能称为已运行容器后端。

B4 固定集 18 例。离线脚本通过率 55.56%，多级智能体 100%，单智能体 unavailable。真实 API 下脚本 55.56%，单智能体 17/18 可用且通过率 41.18%，多级智能体 100%。多级臂 48 次模型调用、费用 $0.016024、平均耗时 2902.925 ms、4 次返工。费用是源码 Token 估算。离线多级臂 48 工具调用、128.088 ms、3 次返工。只代表该固定样例集。

M4 Android 14 隔离模拟器 11/11 PASS，10 张截图，四页 412/412 零溢出，验证 USB/LAN、revision、409 冲突、幂等、重配及清理。此为模拟器结果，不是实体机测试。

冻结 evolution.py SHA-256 为 ffb7cc12bacc502f81b9a35c168e714cb99458833f4f4b1573221d6eb663b884。

## 证据索引

- outputs/evidence/sprint-b1/：沙盒能力、边界阻断、超时资源 JSON。
- outputs/evidence/sprint-b2/agent-context-audit.json：Top-8 与零记忆审计。
- outputs/evidence/sprint-b3/：晋级、拒绝、观察回滚及进化报告。
- outputs/evidence/sprint-b4/：离线/真实 18 用例基准及清洁离线审计。
- outputs/evidence/m4-e2e/m4_report.json：M4 双端 E2E 完整断言。

## 环境、运行与复现

Python 依赖见 requirements-sync.txt，Android JS 依赖见 mobile/package-lock.json。离线模式不需要 Key。真实接口从 CAMPUS_LLM_API_KEY 读取，报告和日志只使用 <YOUR_KEY> 占位符。

```powershell
Set-Location work/mobile-app-stage
python slotgrid_server.py --host 127.0.0.1 --port 8766 --open-console
python -m unittest test_sandbox.py test_sandbox_v2.py test_slotgrid_server.py test_multi_agent_v2.py -v
python -m unittest test_multi_agent_v2.py test_agent_api_v2.py test_sync_v2.py -v
python -m unittest test_evolution_v2.py test_run_engine_v2.py -v
python benchmark_v2.py --mode offline --out ../../outputs/evidence/sprint-b4/reproduced-offline.json
python benchmark_v2.py --mode real --out ../../outputs/evidence/sprint-b4/reproduced-real.json
python scripts/e2e_m4_full_matrix.py --device emulator-5554 --port 8776 --out ../../outputs/reproduced-m4
adb reverse --remove tcp:8776
adb forward --remove tcp:<M4_CDP_PORT>
```

中文长路径下 Android release 构建应先同步到 ASCII 镜像 D:\sg，ABI 为 arm64-v8a,x86_64，安装用 adb install -r，不卸载应用。M4 脚本自动清理隔离服务、隧道与临时目录。沙盒维护入口为 sandbox_maintenance.py status、cleanup、rebuild。

## 主要里程碑

4adcfc3 Sprint B1；0781e17 Sprint B2；716d898、9660b55 Sprint B3；04f48f0 Sprint B4；5275caf PV 动效；75b1035 原生约束与受控交互；c9b160c、748d87f M4 E2E。

完整 Skills、提示词、Tools、架构、SOP、运行日志、Release APK 哈希和答辩提纲统一见终版报告。
