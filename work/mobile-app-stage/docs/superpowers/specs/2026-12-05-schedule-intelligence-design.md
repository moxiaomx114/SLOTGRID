# 《下课顺路办》智能课表解析与全周净空窗统筹系统设计规格（方案 C）

> **日期**：2026-12-05
> **架构师**：Antigravity
> **实现协作者**：Codex (`aic-gpt-6.2-sol`)
> **唯一演进主干**：`work/mobile-app-stage`

---

## 1. 目标与边界

在**完全向后兼容**现有 149 项自动化单元测试与三层四角色单次课间规划 SOP 的前提下，落地**方案 C + 全部 5 项核心实用扩展**：

1. **多源课表无感导入**：支持直接粘贴教务系统乱序中文文本、CSV、RFC 5545 `.ics` 日历与 JSON，内置高校作息模板（`jlu_standard` / `thu_standard` / `generic_cn`），支持 LLM 语义抽取与楼栋自动对齐，离线自动降级为确定性规则解析；始终坚持**“先草稿预检（冲突与未映射楼栋提示）→ 用户确认后原子落库”**。
2. **路网感知的“净可用空窗”四级画像**：结合 `routes` 最短路步行耗时与个人提前量 `buffer`，计算全周所有课间与整块空窗的**净余量 `net_minutes`**，并按 4 级分类：
   - `tight`（红灯·赶课紧绷窗）：`net_minutes < 8`
   - `quick`（黄灯·顺路快办窗）：`8 <= net_minutes < 25`
   - `golden`（绿灯·黄金顺路窗）：`25 <= net_minutes <= 90`
   - `deep`（蓝灯·整块深学窗）：`net_minutes > 90`
3. **跨日待办（`pending`）与学习微任务的最佳空窗自动配对**：对积压待办、学习微任务和校园事务，计算在全周每个候选空窗插入该事项的**真实绕行增量 `detour_minutes`**、开放窗口匹配度与错峰加成，给出带清晰中文理由的 Top 推荐槽位。
4. **LLM 全周课表体检与错峰生活建议**：基于确定性统计的硬事实指标（满课高压日、每日跨楼步程、错峰就餐窗口、主干课后趁热复习锚点），在配置 DeepSeek API 时生成严格 JSON 契约的全周诊断简报（不得修改分钟数或捏造课程），离线自动降级为确定性简报。
5. **“点空窗即排程”一键闭环**：在双模 Web 工作台和 Tkinter 桌面端新增「课表空窗」视图，点击任意空窗卡或推荐配对卡，直接预填日期、出发楼栋、出发时刻、目标教室、上课时刻与推荐待办，一键拉起现有四角色多级智能体规划。

### 非目标与安全红线
- 不破坏默认 `campus.json` 及 `campus_data.list_presets()` 既有预设集合 `{"default_demo", "real_thu"}`。
- 不在导入接口直接静默覆写磁盘，必须走草稿确认 + `campus_revision` 乐观锁 + `.bak` 原子备份。
- 不暴露任何 `CAMPUS_LLM_API_KEY`，所有 LLM 调用沿用 `intent.request_chat_json`（仅允许本机回环或 `https://api.deepseek.com/chat/completions`）与 `redact_secrets`。
- 前端零外部 CDN、零 emoji、零紫渐变，沿用既有冷调青灰车站时刻表设计语言（`#F2F6F8` / `#FFFFFF` / `#112B3A` / `#0C8F87` / `#B65338`）。

---

## 2. 数据模型扩展（向后兼容）

`schedule` 数组中每条记录在保留既有 6 个核心字段基础上，支持以下**可选字段**：

```json
{
  "weekdays": [1],
  "valid_from": "2026-09-01",
  "valid_to": "2027-01-15",
  "time": 600,
  "end_time": 700,
  "place": "敬信教学楼",
  "title": "思想道德与法治",
  "room": "敬信F2阶",
  "week_parity": "all",
  "source": "地探大一典型课表 · 周一第3-4节 思想道德与法治 10:00-11:40"
}
```

- 校验规则（`memory.py` `_catalog()`）：
  - `end_time`（可选）：须为整数且 `course["time"] < end_time <= 1440`；若缺省，在分析阶段按默认课时（100 分钟，封顶 1440）推断。
  - `title`、`room`（可选）：须为非空或空字符串（`isinstance(..., str)`）。
  - `week_parity`（可选）：仅限 `"all"` / `"odd"` / `"even"`。

---

## 3. 核心模块与接口契约

### 3.1 新增 `schedule_intelligence.py`

1. `TIMETABLE_TEMPLATES`：
   - `jlu_standard`（吉林大学 11 节统一作息）
   - `thu_standard`（清华大学 6 大节作息）
   - `generic_cn`（高校通用 12 节作息）
   - 提供 `list_timetable_templates()`。
2. `SCHEDULE_IMPORT_PROMPT` 与 `SCHEDULE_DIAGNOSIS_PROMPT`（完整中文系统提示词，严格 JSON 契约）。
3. `parse_schedule_draft(content, *, fmt="auto", catalog, template_id="jlu_standard", valid_from=None, valid_to=None, use_llm=None) -> dict`
   - 自动识别或按 `fmt in {"auto", "text", "csv", "ics", "json"}` 解析；
   - 楼栋模糊对齐：先精确匹配路网节点名，再做前缀/关键词匹配（如 `"经信F1阶" -> "经信教学楼"`、`"李四光108" -> "李四光楼"`），未命中记入 `unmapped_places`；
   - 时间重叠检测：同星期（且单双周可共存）存在区间交叉记入 `conflicts`；
   - 返回：`{"draft_courses": [...], "conflicts": [...], "unmapped_places": [...], "warnings": [...], "detected_format": str, "mode": "llm"|"rules", "metadata": dict}`。
4. `analyze_free_windows(catalog, *, reference_date=None, buffer=None, day_start=480, day_end=1290) -> dict`
   - 复用 `routes` 最短路计算各课间 `commute_minutes` 与 `net_minutes = raw_minutes - commute_minutes - buffer`；
   - 识别课间空窗（`between_classes`）、末节后整块空窗（`after_last_class`）、首节前空窗（`before_first_class`）及全天无课（`full_day_free`）；
   - 按四级画像标注 `tier`（`tight`/`quick`/`golden`/`deep`）与 `tier_label`；
   - 判定每个空窗的 `feasible_task_ids` 并生成 `prefill_trip`（可直接用于创建行程：`date`, `start`, `now`, `goal`, `class_time`, `buffer`, `recommended_required`, `recommended_optional`）；
   - 同时输出每日负荷统计 `daily_stats`（课程节数、总上课分钟数、跨楼总步行分钟数、最大空窗、是否存在 `11:00–11:40` 错峰干饭窗）。
5. `recommend_task_slots(analysis, catalog, pending_items=()) -> list[dict]`
   - 对 `pending_items`（优先级最高）、`study_tasks`（个人学习微任务）与常规校园事务逐一评估全周候选空窗；
   - 计算真实绕行增量 `detour_minutes`、开放时段覆盖、余量充足度与避峰奖励；
   - 返回按优先级与顺路度排序的推荐槽位列表，每项含 `task_id`, `label`, `place`, `is_pending`, `window_id`, `weekday`, `time_range`, `detour_minutes`, `net_minutes_after`, `reason`, `prefill_trip`。
6. `generate_weekly_diagnosis(analysis, recommendations, *, use_llm=None) -> dict`
   - 确定性提取 `heavy_days`、`off_peak_tips`、`study_anchors`、`pending_strategy` 硬事实；
   - `use_llm=True`（或 `use_llm is None` 且配置了模型且显式请求深度诊断）时调用 `intent.request_chat_json` 产出严格 JSON 简报并校验字段；失败或离线时降级为确定性简报并标注 `mode: "rules"`。
7. `build_schedule_overview(store, *, reference_date=None, use_llm=False) -> dict`
   - 一站式聚合函数，供 `sync_api.py` 与 `desktop.py` 调用。

### 3.2 `campus_data.py` 扩展
- 新增 `apply_schedule_entries(store, courses: list[dict], *, expected_revision=None) -> dict`：
  - 读取当前 `store.campus_path` JSON，仅替换其 `schedule` 字段，复用 `apply_campus_data(store, updated, expected_revision=expected_revision)` 完成全量连通性校验、`.bak` 备份、SQLite `schedule` 与 `change_log` 同步、`campus_revision` 递增。

### 3.3 `sync_api.py` 扩展
- `GET /web/api/state` 增加 `schedule_overview`（`use_llm=False` 离线瞬时计算）与 `timetable_templates`；
- `GET /web/api/schedule/analysis`（查询参数 `date: str | None = None`, `use_llm: bool = False`）：返回完整 `build_schedule_overview(...)`；
- `POST /web/api/schedule/parse`（受 `protected(write=True)` 保护）：接收 `{"content", "fmt", "template_id", "valid_from", "valid_to", "use_llm"}`，返回草稿、冲突与未对齐地点；
- `POST /web/api/schedule/apply`（受 `protected(write=True)` 保护）：接收 `{"courses", "expected_revision"}`，冲突返回 `409`，校验失败返回 `422`，成功返回更新后的 `catalog`, `campus_revision`, `schedule_overview`。
- 顺手修复 `sync_api.py` L375 的 `"?????????"` 为 `"尚未运行进化评测"`。

### 3.4 前端与桌面端闭环
- **Web 工作台（`web_workbench/{index.html,styles.css,app.js}`）**：
  - 顶部增加 `课表空窗` tab（`data-view="schedule"`）；
  - 包含 4 个分区：
    1. 多源课表导入区（作息模板下拉 + 格式选择 + 文件上传 `.txt/.csv/.ics/.json` + 文本框粘贴 + 「解析课表草稿」按钮 + 可编辑/可核对草稿预览表 + 「确认导入课表」按钮）；
    2. 全周课表体检与错峰建议区（默认显示确定性诊断，提供「用大模型深度诊断」按钮）；
    3. 积压待办与学习微任务「最佳空窗智能配对」卡片区（每张卡带「按此建议排程」按钮）；
    4. 按星期筛选的「净可用空窗」四级卡片列表（红/黄/绿/蓝四色左边框 + 起止时刻 + 跨楼步行 + 净余量 + 「此空窗排程」按钮）；
  - `#trip-dialog` 增加日期字段 `#trip-date`（默认今天），支持「此空窗排程」一键预填日期/起止地点/起止时间/推荐必办与可选复选框！
  - 修复 `app.js` L124–128 与 L149 的乱码中文标签。
- **桌面端（`desktop.py`）**：
  - 新增第 4 个标签页 `课表空窗`：展示本周净空窗列表、待办智能推荐、多源文本粘贴解析与确认导入，并提供「用选中空窗安排课间」按钮，一键切换至「安排课间」标签并预填日期、出发地、当前时间、下一节教室、上课时间与推荐待办。

---

## 4. 验收标准

1. 新增 `test_schedule_intelligence.py` 全面覆盖：
   - 向后兼容旧 `schedule`（无 `end_time`/`title`）；
   - 多源解析（教务文本、CSV、ICS、JSON）与楼栋模糊对齐、冲突检测、未映射地点阻断；
   - 四级净空窗计算精度（含多跳最短路步行扣减与 `buffer` 扣减）；
   - `pending` 积压待办与 `study_tasks` 的绕行增量计算与最优槽位推荐；
   - LLM 解析与诊断的 mock 正常/失败降级与密钥脱敏；
   - `/web/api/schedule/parse`、`/apply`（含 409 版本冲突与 CSRF 校验）、`/analysis` 接口测试；
   - 桌面端「课表空窗」标签与一键预填「安排课间」测试。
2. 原有 149 项单测 + 新增单测 **100% 全部通过**。
3. 使用**吉林大学前卫南区（地探学院大一）真实教务原始文本 + 真实 DeepSeek API (`deepseek-chat`)** 跑通端到端验证：
   - LLM 解析非结构化吉大前卫南区课表文本并自动对齐楼栋；
   - 自动列出全周四级净空窗；
   - 模拟周一积压快递 `pending` + 鼎新图书馆复习任务，自动推荐最佳空窗；
   - LLM 生成全周课表体检与错峰生活建议；
   - 一键从推荐空窗发起真实 DeepSeek 四角色规划并审核通过（0 错），全量扫描 0 密钥泄露。
