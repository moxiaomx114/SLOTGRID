# 《下课顺路办》路线 3 全量旗舰升级架构规格（模块 1–5）

> **日期**：2026-12-06
> **总架构师与验收官**：Antigravity
> **实现工程师**：Codex (`aic-gpt-6.2-sol`)
> **唯一演进主干**：`work/mobile-app-stage`
> **前置基线**：165/165 自动化单元测试通过

---

## 0. 全局红线与兼容约束

1. **零回归**：原有 165 项单元测试必须 100% 继续通过；默认 `mobility_mode="walk"`、`blocked_edges=[]` 时，所有既有 `routes.plan`/`audit`、`memory.Store`、`schedule_intelligence` 结果与升级前完全一致。
2. **零新增第三方依赖**：仅使用 Python 标准库 + 既有项目依赖（FastAPI/Uvicorn/cryptography/qrcode/Pillow）。
3. **零安全降级**：所有写端点严格受 `protected(write=True)`（Cookie+CSRF+同源 / Bearer）保护；严禁打印或落盘 `CAMPUS_LLM_API_KEY`；所有模型调用沿用 `intent.request_chat_json` 并正确解包 `(result_dict, metadata_dict)` 二元组，经 `redact_secrets` 脱敏。
4. **前端视觉红线**：零外部 CDN、零 emoji、零紫渐变，延续冷调青灰车站时刻表配色（`#F2F6F8` / `#FFFFFF` / `#112B3A` / `#0C8F87` / `#B65338` / `#B87A1F` / `#1E5B88`）。

---

## Batch 1：单兵高频闭环（模块 1 + 模块 2 + 模块 3）

### 模块 1：通知 / 取件码一键入池 + `.ics` 撤离闹钟导出（`errand_inbox.py` + `memory.py`）

1. **SQLite 持久化表（`memory.py`）**：
   - `inbox_notices(id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, place TEXT NOT NULL, code TEXT NOT NULL, due_date TEXT NOT NULL, due_time INTEGER, service INTEGER NOT NULL, source_text TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)`
   - `Store` 方法：
     - `add_inbox_notice(kind, title, place, *, code="", due_date="", due_time=None, service=5, source_text="") -> dict`
     - `list_inbox_notices(status="open") -> list[dict]`
     - `complete_inbox_notice(notice_id) -> bool`
     - `delete_inbox_notice(notice_id) -> bool`
   - 在 `Store._catalog()` 中：将 `status='open'` 且 `place` 属于当前路网节点的记录并入 `data["tasks"]`：
     - `id = notice["id"]`（如 `notice_<hex>`）
     - `label = f"{notice['title']}（取件码 {notice['code']}）"`（无 `code` 时为 `notice["title"]`）
     - `kind = "notice"`, `notice_kind = notice["kind"]`, `code = notice["code"]`
     - `queue = 5 if notice["kind"] == "parcel" else 2`, `opens = 480`, `closes = notice["due_time"] if notice["due_time"] is not None else 1200`, `priority = 3`
   - 在 `Store.update(..., done=...)` 中：若 `done` 包含某 `inbox_notices.id`，自动将其 `status` 更新为 `'done'`。
2. **通知/短信双轨解析（`errand_inbox.py`）**：
   - `NOTICE_PARSE_PROMPT`（中文严格 JSON 契约，含 `known_places` 对齐提示）；
   - `parse_notice_draft(text, *, catalog, use_llm=None) -> dict`：
     - 离线正则能准确解析菜鸟/丰巢/顺丰/中通/京东快递短信（提取取件码如 `3-2-1452`、`A-12-308`、6位码，模糊对齐驿站节点如 `"南苑店" -> "南苑菜鸟驿站"`）及课程群通知（提取交材料/领书事项、截止时间与楼栋）；
     - 若配置模型且 `use_llm` 不为 `False`，走 `request_chat_json(NOTICE_PARSE_PROMPT, ...)` 并解包 `(val, meta)`，失败自动降级规则解析并在 `warnings` 标注；
     - 返回 `{"draft": {...}, "unmapped_place": str, "mode": "llm"|"rules", "warnings": [...], "metadata": dict}`，不直接写库。
3. **标准 RFC 5545 `.ics` 导出（`errand_inbox.py`）**：
   - `export_trip_ics(snapshot, result, *, alarm_minutes=3) -> str`：
     - 为每个已规划站点生成 `VEVENT`（含地点、`SUMMARY`、起止时间、`DESCRIPTION` 含取件码与原始建议），并附加 `BEGIN:VALARM`（`TRIGGER:-PT{alarm_minutes}M`）；
     - 若 `result["advice"]` 中包含决策时刻（如 `最晚 12:51 离开`），额外生成一个专属撤离提醒 `VEVENT` + `VALARM`；
   - `export_blocks_ics(blocks, *, calendar_name="下课顺路办学习日程", alarm_minutes=5) -> str`：
     - 供空窗或模块 5 学习分块一键导出标准 `.ics`。

### 模块 2：通行方式与天气路况动态折算（`mobility.py` + `memory.py`）

1. `MOBILITY_PROFILES`：
   - `walk`：`{"id": "walk", "name": "常规步行", "factor": 1.0, "min_minutes": 1, "queue_delta": 0}`
   - `bike`：`{"id": "bike", "name": "骑行跨区", "factor": 0.45, "min_minutes": 2, "short_threshold": 3, "queue_delta": 0}`（`<= 3` 分钟短边保持原值，长边按 `max(2, round(m * 0.45))`）
   - `snow`：`{"id": "snow", "name": "雨雪慢行", "factor": 1.35, "min_minutes": 1, "queue_delta": 3}`（边权 `ceil(m * 1.35)`）
2. `effective_edges(edges, *, mode="walk", blocked_edges=()) -> list[list]`：
   - 过滤被临时封闭的双向边并按 `mode` 折算边权；
   - `mode == "walk"` 且 `blocked_edges == ()` 时返回与原边完全一致的拷贝。
3. `Store` 持久化（存于 `sync_metadata`）：
   - `get_mobility_settings() -> {"mode": str, "blocked_edges": list[list[str]]}`
   - `set_mobility_settings(mode, blocked_edges=()) -> dict`（校验 `mode` 合法及 `blocked_edges` 为现有路网边；若封路会导致全部边被封则拒绝）
   - `Store.prepare_trip()` 与 `schedule_intelligence.analyze_free_windows()` 在计算时采用当前 `effective_edges(...)`（雨雪模式对食堂/驿站可选附加排队提示，不破坏既有单测默认 `walk` 模式）。

### 模块 3：纯本地交互式校园拓扑路网图 SVG（`mobility.py` + `web_workbench`）

1. `compute_campus_topology(catalog, *, active_trip=None, mobility=None) -> dict`：
   - 确定性计算每个校园节点的规范化二维坐标 `(x, y)`（`0..640 × 0..360` 视口，按节点类别分区排布避免文字重叠）；
   - 输出 `nodes`（`id`, `x`, `y`, `kind`, `is_start`, `is_goal`, `stop_order`）、`edges`（`from`, `to`, `base_minutes`, `effective_minutes`, `blocked`, `highlighted`）与 `route_path`（当前已规划行程的逐跳高亮路径）。
2. Web 工作台（`index.html` / `styles.css` / `app.js`）：
   - 在「校园路网」与「手机课间 / 课表空窗」视图渲染纯原生内联 `<svg>` 拓扑图（零外部 CDN/库）：
     - 展示节点名称、有效分钟数、当前高亮路线与站序徽章、红虚线封闭边；
     - 提供通行方式切换控件（常规步行 / 骑行跨区 / 雨雪慢行）与点击边一键切换「临时封闭 / 恢复通行」；
   - 在「课表空窗」或「手机课间」新增「取件码/通知快捷入池」卡片（粘贴短信 → 解析草稿 → 确认入池）和「导出 `.ics` 闹钟」下载按钮。
3. Web API（`sync_api.py`）：
   - `GET /web/api/state` 附带 `mobility`、`topology`、`inbox_notices`；
   - `POST /web/api/mobility`（受 `protected(write=True)` 保护）：切换通行模式与封闭边，返回最新 `mobility`、`topology`、`schedule_overview`；
   - `POST /web/api/inbox/parse`、`POST /web/api/inbox/apply`、`DELETE /web/api/inbox/{notice_id}`（受 `protected(write=True)` 保护）；
   - `GET /web/api/trips/{trip_id}/export.ics`（受 `protected()` 保护，返回 `text/calendar`）；
   - `POST /web/api/calendar/export.ics`（受 `protected(write=True)` 保护，导出指定时间块为 `text/calendar`）。

---

## Batch 2：社交时空协同与长任务拆块（模块 4 + 模块 5 + 桌面端联动）

### 模块 4：室友/小组“时空双交集”与顺路代取协同（`group_collab.py` + `memory.py`）

1. SQLite 持久化表（`memory.py`）：
   - `peer_schedules(peer_id TEXT PRIMARY KEY, name TEXT NOT NULL, courses_json TEXT NOT NULL, updated_at TEXT NOT NULL)`
   - `Store` 方法：`upsert_peer_schedule(name, courses, *, peer_id=None)`、`list_peer_schedules()`、`delete_peer_schedule(peer_id)`。
2. 核心算法（`group_collab.py`）：
   - `find_group_windows(store, peer_ids=None, *, reference_date=None, min_minutes=30, purpose="any") -> dict`：
     - 将本人课表与所选室友课表统一按星期切片，求全员共同空闲区间；
     - 对每个共同区间，针对每个候选汇合地点 `meeting_place`（按 `purpose` 可优先食堂/图书馆/全部）计算每位成员从上一节课楼栋走到 `meeting_place` 再到下一节课楼栋所需的步行时间，得出该地点的**全员共同净可聚会分钟数 `group_net_minutes`**、`max_member_walk`（最远成员步行分钟）与 `total_member_walk`；
     - 按 `group_net_minutes >= min_minutes` 过滤，优先 `max_member_walk` 最小（公平中心点）再按 `total_member_walk` 最小选出最佳汇合点，返回详细成员到离方案！
   - `find_errand_helpers(store, peer_ids=None, *, task_place, weekday=None, reference_date=None) -> list[dict]`：
     - 扫描所有室友的课间轨迹 `from_place -> to_place`，计算经过 `task_place` 的真实绕行增量 `detour_minutes` 与净余量，找出最顺路（如绕行 `0–5` 分钟）的互助室友与时段。

### 模块 5：长时学业任务自动拆块（Auto-Chunking）（`study_planner.py` + `memory.py`）

1. SQLite 持久化表（`memory.py`）：
   - `long_tasks(id TEXT PRIMARY KEY, title TEXT NOT NULL, place TEXT NOT NULL, total_minutes INTEGER NOT NULL, chunk_min INTEGER NOT NULL, chunk_max INTEGER NOT NULL, due_date TEXT NOT NULL, priority INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)`
   - `Store` 方法：`add_long_task(title, place, total_minutes, due_date, *, chunk_min=30, chunk_max=60, priority=2)`（支持 `total_minutes` 20–600）、`list_long_tasks(status="open")`、`complete_long_task(task_id)`、`delete_long_task(task_id)`。
2. 核心算法（`study_planner.py`）：
   - `plan_long_task_chunks(store, *, reference_date=None) -> dict`：
     - 获取当前全周净空窗（自动受模块 2 动态通行模式与封路影响！）；
     - 按截止日升序、优先级降序（EDF + Priority）为每个 `open` 长任务分配时段：优先使用 `deep` 蓝灯深学窗，其次高余量 `golden` 绿灯窗，扣除往返 `task.place` 的步行耗时，不重叠切分每个空窗的剩余可用区间，生成带 `date`, `weekday`, `start`, `end`, `start_time`, `end_time`, `minutes`, `place`, `task_id`, `title`, `chunk_index`, `chunk_total`, `prefill_trip` 的分块学习计划；
     - 若截至 `due_date` 仍无法排满全部时长，诚实返回 `unscheduled_minutes` 与预警提示；
     - 支持通过 `export_blocks_ics` 一键导出全部拆块为 `.ics` 学习日历！

### Batch 2 Web API + 前端 + 桌面端闭环
- `sync_api.py`：
  - `GET /web/api/state` 增加 `peers`、`long_tasks`、`long_task_plan`；
  - `POST /web/api/peers`、`DELETE /web/api/peers/{peer_id}`、`POST /web/api/group/analyze`（时空双交集 + 顺路代取）；
  - `POST /web/api/long-tasks`、`DELETE /web/api/long-tasks/{task_id}`、`GET /web/api/long-tasks/plan`；
- `web_workbench`：
  - 在「课表空窗」视图下方增加「长任务自动拆块」与「室友时空协同与代取」分区（支持直接粘贴室友课表、一键查全员最优集合点、一键查顺路代取室友、一键导出学习分块 `.ics`、点击分块一键排程）；
- `desktop.py`：
  - 在「课表空窗」标签页同步接入通行模式切换（步行/骑行/雨雪）、快递取件码快速入池、长任务自动拆块摘要与 `.ics` 导出按钮，保持既有 4 个标签页与全部测试稳定兼容；
- `下课顺路办-局域网同步.spec`：将 `errand_inbox`、`mobility`、`group_collab`、`study_planner` 加入 `hiddenimports`。
