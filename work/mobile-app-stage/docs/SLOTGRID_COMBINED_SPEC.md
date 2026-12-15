# 《时隙协议 SLOTGRID》前后端对齐组合总纲（Single Source of Truth）

> 适用仓库：`work/mobile-app-stage/mobile`（Expo ~58.1.1 / RN 0.88.1 / TypeScript 6 / `expo-sqlite`）
> 产品标识：**《时隙协议》（`SLOTGRID`）** — 校园事件与行程统筹系统（保留底层 Android 包名 `com.jlu.campuserrands` 以延续真机升级与本机 SQLite 数据库）。
> 视觉真值参考：`e:\jimiwo\slotgrid-preview`（纯净 V4 基线：`tokens.css`, `v2.css`, `entry.css`, `icons.js`, `topology.js`, `views/*.js`）。**严禁参考 `_archived_codex_backend/`。**

---

## 一、核心架构定位与不可退化红线（Non-Negotiable Invariants）

1. **主运行时为 Mobile Local-First（离线 100% 独立自治）**：
   - 所有校园档案、2.5D/2D 建筑与路网、课表与单日覆盖、5 类事件与积木排程、自定义通行方式、L2/L3 记忆与进化提案，全部持久化在手机本机 `campus-planner.db`（SQLite）。
   - **严禁**新增联网阻断页（如 `#connection-gate`）、**严禁**强依赖桌面 Python 服务、**严禁**将任何已定稿的自定义功能降级为 `READ ONLY`。
2. **旧桌面局域网同步零破坏隔离**：
   - 保持 `database.ts` 原有 `entities` / `outbox` / `applied_changes` / `conflicts` / `inbox_notices` / `long_tasks` 表结构不变；
   - **严禁**改动 Python 端 `sync_protocol.py` 的 `ALLOWED_ENTITY_TYPES`（8 种旧实体），也**严禁**把新 V2 实体推入旧 `outbox`。
   - 新增持久化统一落在 4 张独立本机表（`events`, `scheduled_blocks`, `episodic_samples`, `custom_phrases`）+ `client_state` 的 `sg_v2_*` 命名键。
3. **单一强类型契约**：
   - 全部前后端、算法、仓储与智能体统一导入并遵守 `mobile/src/domain/contracts.ts`，禁止私自删减字段、放宽联合类型或发明平行 schema。
4. **确定性与防降智硬红线**：
   - 最短路（按 `allowStairs` 绕开 `stairs` 边、忽略 `blocked` 边）、日期安全转换（`normalizeIsoDate`）、空窗切分、离群值过滤（`> 2.5×` 或 `< 0.3×`）、`DDL LOCK` 与冲突检测 **100% 由本地确定性 TS 函数执行**。
   - **L1**（偷懒协商会话 `≤ 6` 轮）仅存内存退出即清；**L2**（`episodic_samples`）严禁直塞 Prompt；**L3** 硬锁 `≤ 15 条 / ≤ 350 字` 按角色隔离投喂；**`AUDITOR` 编译级强制 0 记忆注入**。
   - 突发插单（`isIncident: true`）样本必须隔离，不参与速度均值校准与 L3 提炼。
   - 公共校园分享 JSON 导出必须强制剔除 `kind === 'dorm'` 宿舍节点。
5. **终末地视觉与动效红线**：
   - 0 圆角、0 模糊霓虹外发光、**0 切 Tab 黑条纹遮罩**、单屏唯一实心黄主 CTA（`#FFFA00` 底 + `#141517` 纯黑字）、夜间主文字高对比 `#F0F0EB`。
   - 使用 `react-native-svg` + `expo-haptics` + `Reanimated 4.7.1` + `Gesture Handler 3.5.1`（不引入 Skia）。
   - 4 屏专属非阻塞入场动效（`01 行程 / 02 课表 / 03 规划 / 04 我的`）全面受 `motion: 'full' | 'calm' | 'off'` 与系统减少动态设置控制。

---

## 二、四大标签页与 7 项设置手风琴职责映射

| 页面 | 职责与核心能力 | 对应文件 |
| :--- | :--- | :--- |
| **`01 行程 TRIP`** | 三态自动流转（待机简报+起点 `ND-01` 纠偏+空库 3 步引导 ↔ 两拍执行仪 ↔ 上课安静态）；通用凭据面单（取件码/取餐码/预约号/普通任务+按需条码）；`>2m` 偏差复审 + `+10/+15/+20` + `CLEARED` 撤回；在途 `⚡ 突发插单`（自定义短语 + 3 选 1 审计救场）；可折叠 `2.5D 沙盘 \| 2D 节点` 互动地图 + 动态通行快切。 | `mobile/app/(tabs)/index.tsx` |
| **`02 课表 SLOTS`** | 纯时间全景（**0 导入表单**）：顶部 `今日安排 \| 本周空窗 \| 整周课表` + `[积木排程]`；点击单节课做单日覆盖（仅今日停课/临时换教室/转线上/恢复）；`≥ 25m`（可配）可点空窗；严格 **68% / 32% 物理硬分屏零遮盖积木排程**（避指拖拽 + 点选单手兜底 + 偏短自动拆 `(1/2)+(2/2)`）。 | `mobile/app/(tabs)/schedule.tsx` |
| **`03 规划 PLAN`** | 顶部双子模式：`事件与AI排程`（默认）\| `课间顺路出发`（由 `01`/`02` 带参切入）；5 类统一事件池（`cycle/ddl/fixed/habit/errand`）+ `02C ESTIMATOR` 一句话拆条语义芯片 + 折叠手填；手动默认关 AI 复核（省流零等待）；3 档防卷（`50%/65%/85%`）AI 排程 + `01→02→03→04` 协议传导灯；L1 多轮偷懒协商终端 + Diff + `DDL LOCK` + 突发撞块弹回待重排。 | `mobile/app/(tabs)/arrange.tsx` |
| **`04 我的 SETUP`** | 严格 **7 项默认全收起一级手风琴**（砍掉旧版冗余「下一节课」表单）：<br>`01` 外观/动效 3 档/触觉/通知与本地定时提醒；<br>`02` 课表文件直选（`File.pickFileAsync`：`.csv/.ics/.txt/.json` + 阶段2 `.xlsx`）、冬夏节次与手动加课、最小空窗阈值；<br>`03` 多高校档案（短代号/起点）、AI 生成、`2.5D/2D` 建筑新建（5 构型+尺寸预览）/拖拽改位/手动连断路与封路台阶；<br>`04` 自定义通行方式 + 去极值速度校准；<br>`05` 防卷默认档与午休/夜间免打扰；<br>`06` OpenAI-compatible 配置 + L1/L2/L3 记忆观测台 + 4 环红点进化提案审核；<br>`07` 脱敏校园分享 JSON + 个人全量快照备份/恢复 + 旧局域网同步。 | `mobile/app/(tabs)/profile.tsx` |

---

## 三、三阶段 10 张防跑偏微工单与验收门禁

每张微工单严格区分 **纯数据/领域单（禁止改 `.tsx`）** 与 **纯 UI 接线单（禁止改 Schema / 降级功能）**，提交前必须通过：
1. `npm.cmd run typecheck`（`tsc --noEmit` 0 错误）
2. `npm.cmd test`（全部原有测试 + 本单新增 `*.test.mjs` 全绿）
3. 人工/总控 Diff 审计（零越界文件、零红线违背）

- **Stage 1（荣耀 Magic 8 第一轮实机）**：`WO-1A`（契约/新表/路网+通行领域）→ `WO-1B`（SVG/Haptics/Theme/4屏动效/04手风琴+选文件导课表）→ `WO-1C`（2.5D/2D 交互地图与编辑器）→ `WO-1D`（01 行程三态两拍+凭据面单+在途突发）
- **Stage 2（荣耀 Magic 8 第二轮实机）**：`WO-2A`（`.xlsx`+单日覆盖+事件/积木仓储+防卷排程+ESTIMATOR+0记忆AUDITOR）→ `WO-2B`（02 课表三视角+68/32 积木排程）→ `WO-2C`（03 规划双模式+多轮偷懒协商+突发重排）
- **Stage 3（荣耀 Magic 8 终验）**：`WO-3A`（自定义通行全链+L2离群校准+L3治理+4环提案引擎）→ `WO-3B`（04→04/05/06/07 面板收口+双备份恢复）→ `WO-3C`（Android 本机离线定时提醒+全链回归）
