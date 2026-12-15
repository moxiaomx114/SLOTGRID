# 《时隙协议 SLOTGRID》v2.6.0 双端协同后端架构与数据契约蓝图

> **设计原则**：保持**精炼克制、双端互补、零代码重复**。复用仓库已有硬核资产（`sync_runtime.py` TLS 指纹配对、`sandbox.py` Windows Job Object + ACL、`roles.py`/`workflow.py` 四角色审核返工、`evolution.py` 双轨防篡改门禁、`evaluate.py` 基线评测、`group_collab.py` 多人空窗），砍掉旧版重复表单，升级为 **V2.6 统一双端内核**。

---

## 一、双端职责边界与系统拓扑

```mermaid
flowchart LR
  subgraph Mobile["📱 Android 手机端（前线战术终端 · 离线优先）"]
    M1["日常执行：2.5D沙盘 / 全日动线 / 实况通知 / 两拍打卡"]
    M2["即时采集：L2情景样本 / 单日调课 / 突发插单 / 人工审批"]
    M3["SyncClient（HTTPS+证书指纹固定+Outbox）"]
  end

  subgraph Desktop["💻 桌面后端内核（战略推演 × 沙箱 × 影子进化中枢）"]
    API["统一应用层 FastAPI\n/api/v2/sync · /api/v2/runs · /api/v2/ingest"]
    STORE["统一版本化存储 SQLite\n9类V2实体 + 冲突表 + RunEvent黑匣子"]
    ENG1["7天前瞻推演 & 多级返工引擎\nworkflow.py + roles.py + schedule_intelligence.py"]
    ENG2["零信任沙箱 & 工具代理\nsandbox.py（JobObject/ACL + Docker）"]
    ENG3["影子隔离进化 & 基线实验室\nevolution.py + evaluate.py"]
    ENG4["隐私群体协作引擎\ngroup_collab.py（匿名忙闲投影）"]
    API --> STORE
    API --> ENG1 & ENG2 & ENG3 & ENG4
  end

  subgraph Clients["极简消费端（共用同一套 API）"]
    WEB["本地 Web 指挥台（4个克制视图 · 终末地工业风）"]
    CLI["CLI 干净环境验收与结课证据导出器"]
  end

  M3 <-->|"LAN 加密双向增量同步（/api/v2/sync）"| API
  M3 -.->|"可选：提交重型Run/局域网模型卸载"| API
  WEB <--> API
  CLI <--> API
```

---

## 二、统一双端数据契约（消除 V1/V2.5 割裂）

现状核心断点：桌面 `sync_protocol.py` 与手机 `sync-engine.ts` 目前只同步旧 V1 实体（单课表、旧 `trip`、5 类里程碑事件），手机 v2.5.0 的全部核心状态仍困在本机。

### 1. 统一信封协议（Python Pydantic ↔ TypeScript 同构）
所有同步变更共用统一信封：
```json
{
  "schemaVersion": 2,
  "changeId": "chg-uuid",
  "entityType": "campus_v2 | course_catalog | day_override | unified_event | scheduled_block | episodic_sample | l3_memory | policy_version | run_summary",
  "entityId": "stable-id",
  "campusId": "campus-jlu-south",
  "baseRevision": 12,
  "revision": 13,
  "deleted": false,
  "updatedAt": "2026-12-10T00:30:00+08:00",
  "payload": {}
}
```

### 2. 九类同步实体与权限边界（明确哪些能双向改、哪些只读/需审批）

| 实体 `entityType` | 主写端 | 同步方向 | 核心字段与安全边界 |
|---|---|---|---|
| `campus_v2` | 双端（桌面适合大屏建图） | 双向 | `CampusProfileV2`（多校区、节点、边、`queueBuckets`、逐节 `periods[]`、`winterOffsetMin`） |
| `course_catalog` | 双端（桌面适合沙箱导入） | 双向 | 按 `campusId` 隔离的整学期课程目录（带稳定课程 ID，不再退回单条课程） |
| `day_override` | 手机为主 / 桌面同步 | 双向 | `cancel / room_change / online`（绑定 `campusId + date + courseKey`） |
| `unified_event` | 手机录入 / 桌面确认小组预约 | 双向 | 5 类事件 + DDL/固定时段；**取件码等敏感凭据默认留手机本机，脱敏占位同步** |
| `scheduled_block` | 手机手动 / 桌面周推演采纳 | 双向 | 含 `date/startMin/endMin/partIndex/source/status`；跨日事务原子落盘 |
| `episodic_sample` | **手机只写（采集）→ 桌面只读消费** | 手机 → 桌面 | 真实 L2 样本（按 ID 去重、含 `isIncident`/`isOutlier`）；同步前可开关授权 |
| `l3_memory` | 双端人工管理（需显式授权） | 双向 | 按 `PLANNER/SUPERVISOR/MAPPER/ESTIMATOR` 隔离，**永远禁止进入 Tier 3 审计员** |
| `policy_version` | **桌面评测生成 → 手机只读拉取** | 桌面 → 手机 | `stable / candidate / rolled_back` 版本、防篡改哈希、评测分与参数包；**普通同步不可篡改激活态** |
| `run_summary` | **桌面/手机追加（黑匣子）** | 汇总至桌面 | `runId`、7 步 SOP 事件流、审核返工次数、预算消耗、终止/接管原因 |

> **冲突处理升级**：`PATCH /api/v2/conflicts/{id}` 强制携带 `expectedRevision`，防止桌面/手机并发修改后用旧冲突快照覆盖新修订；旧 V1 同步路由降级为兼容适配层，不破坏现有单测。

---

## 三、统一「Run」执行引擎与 7 步 SOP 黑匣子

将现有分散的行程规划、7 天推演、沙箱导入、小组协作、影子进化与基线评测，**全部收敛为统一的持久化 `Run` 模型**：

```mermaid
sequenceDiagram
  participant User as 手机 / 桌面指挥台
  participant T1 as Tier 1 总控（预算守卫）
  participant T2 as Tier 2 执行层（经 Tool Proxy 沙箱）
  participant T3 as Tier 3 零记忆审计员（只读·0记忆）

  User->>T1: POST /api/v2/runs（分配 runId + 预算上限）
  Note over T1: SOP 01 受理 → 02 规划（锁定校区修订号）
  T1->>T2: 委派子任务（ACL白名单工具，无API Key）
  Note over T2: SOP 03 执行（Attempt 1）
  T2-->>T3: 提交候选草案
  Note over T3: SOP 04 独立审核（硬DDL / 保护窗 / 通行 / 重叠）
  alt 发现可修复冲突且未超返工上限
    T3-->>T2: REJECT + 结构化违规坐标（SOP 05 异常与返工）
    T2-->>T3: Attempt 2 重排草案
    T3-->>T1: 二审 PASS
    Note over T1: SOP 06 交付（待人工确认写入） → 07 关闭
  else 超返工上限 / 超预算 / 沙箱拦截 / 用户主动停止
    T1-->>User: HUMAN_HANDOFF / STOPPED（给备选折中方案，写入黑匣子）
  end
```

### 4 类 `Run` 类型（严格克制，零膨胀）
1. **`weekly_whatif`（7 天前瞻推演与突发重排）**：基于当前 `campus_v2 + course_catalog + day_override + unified_event` 扫描未来 7 天压力热力；支持反事实开关（雪天 / 排队飙升 / 临时组会 / 耗时 +30%）；触发 `审核 → 返工 → 二审`，确认后通过业务事务生成 `scheduled_block` 同步回手机；
2. **`sandbox_ingest`（冷启动不可信文件安全解析）**：将 `.xlsx / .ics / .csv / .txt` 课表或官网作息表送入 `sandbox.py` 隔离解析与校验，产出结构化预览草案，确认后写入 `course_catalog` / `campus_v2`；
3. **`group_collab`（零隐私小组共同空窗与顺路匹配）**：仅接收匿名忙闲区间与楼宇节点 ID（姓名/课名/教室/取件码留在各自端），计算最优会议窗口与顺路代取；确认后幂等生成 `UnifiedEvent(category="fixed")` + 关联 `ScheduledBlock` 推回手机；
4. **`shadow_evolution` & `benchmark`（影子隔离进化与结课基准）**：
   - `shadow_evolution`：读取手机同步的真实 L2 样本 → 生成 `candidate` 策略包（排程参数 + 耗时/排队权重 + Prompt 约束片段）→ 在 **固定集 + 冻结 Holdout 保留集（`_integrity_hash` 校验）** 上离线 PK → 过四维门禁才晋级，未过线自动拒绝，观察期退化一键/自动回滚，并将活跃 `stable` `PolicyVersion` 同步给手机；
   - `benchmark`：一键运行 4 大固定测试（正常 / 边界无效 / 故障返工+主动停止与接管 / 沙箱 3 项拦截）+ 纯脚本 vs 单智能体 vs 多级对比，输出全套脱敏 JSON/Markdown 结课证据。

---

## 四、精炼 8 组 REST/JSON 后端契约（三端共用）

| 端点 | 调用方 | 职责 |
|---|---|---|
| `GET /health` | 手机 / Web / CLI | 返回服务版本、`protocolVersion: 2`、沙箱状态（Windows Job / Docker）、可选本地模型网关状态 |
| `POST /pair/request`、`GET /pair/status/{id}` | 手机 | 复用现有 TLS 证书固定 + 一次性配对码 + 桌面人工批准（不改安全底线） |
| `POST /web/session/bootstrap` | 本地 Web 指挥台 | 复用本机一次性票据 + HttpOnly Cookie + CSRF 校验 |
| `GET /api/v2/sync` | 手机 / Web / CLI | 无游标返回授权全量 V2 快照；带 `cursor` 返回增量 + `nextCursor` + `hasMore` |
| `POST /api/v2/sync` | 手机 / Web / CLI | 提交类型化 V2 变更信封；幂等去重、逐条回执、预约/策略走业务校验 |
| `PATCH /api/v2/conflicts/{id}` | 手机 / Web | 携带 `expectedRevision` 解决同步冲突，防止旧快照覆盖新修订 |
| `GET/POST /api/v2/runs` | Web / CLI / 手机(授权) | 查询或发起 4 类任务运行（返回 `202` + `runId`） |
| `GET/PATCH /api/v2/runs/{id}` | Web / CLI / 手机 | 分页拉取 `RunEvent` 7 步 SOP 黑匣子日志（`afterSeq`）；写入 `cancel`（主动停止）、`handoff_resolve`（人工接管）、`confirm`（确认落盘）或 `rollback`（策略回滚） |

*(注：若启用局域网隐私模型卸载，可按需挂载 1 条内部受权代理端点 `POST /api/v2/llm/proxy`，仅对已配对设备开放且强制脱敏与预算计量。)*

---

## 五、现有 Python 模块「复用 / 升级 / 归档」清单

| 策略 | 模块 | 具体动作 |
|---|---|---|
| **直接复用并升级** | `sync_runtime.py`、`sync_protocol.py`、`sync_api.py`、`memory.py` | 保留 TLS、配对、事务、游标、冲突机制；新增 V2 实体注册表、`/api/v2/sync` 与 `/api/v2/runs`；旧 V1 路由保留作兼容层 |
| **直接复用并补强** | `sandbox.py`、`roles.py`、`workflow.py` | 保留 Windows Job Object + `icacls` ACL + audit hook；补齐 **Dockerfile + docker-compose（`--network=none --read-only --memory=256m`）** 与一键清理重建脚本、统一端到端预算账本与 `RunEvent` 7 步 SOP 落盘 |
| **接通真实双端数据** | `schedule_intelligence.py`、`campus_data.py`、`group_collab.py` | 从单活动校园改为按 `campusId + revision` 取快照、接入 `periods[]` 与 `DayOverride`、`group_collab.py` 改匿名忙闲投影并幂等回写 `fixed` |
| **从离线演示升格为真闭环** | `evolution.py`、`evaluate.py`、`validate.py` | 接入手机同步来的真实 L2 样本生成候选版本、真实注入排程求解器跑固定集+Holdout 门禁并回推 `PolicyVersion`；`evaluate.py` 补齐主动停止/跨校区往返/沙箱 3 项拦截全矩阵 |
| **解耦与归档** | `desktop.py`（1759 行旧 Tkinter 表单） | 剥离无界面服务入口 `slotgrid_server.py`（一键起 FastAPI + 自动打开本地 Web 指挥台）；旧 `desktop.py` 不再叠新功能，迁完后归档以保持代码库精炼 |

---

## 六、实施顺序（先后端纵切，再匹配双端 UI 与美术）

1. **后端阶段 1（双端数据底座）**：落地 V2.6 统一 Schema、`/api/v2/sync` 双向无损同步（手机 `sync-engine.ts` + 桌面 `sync_api.py`/`memory.py`），跑通 **首个纵切闭环**（手机离线改课表与调课 → 桌面同步同版快照 → 确认 `fixed` 预约回传手机零重复）；
2. **后端阶段 2（沙箱 + 统一 Run + 推演/协作/进化/基线）**：落地 `/api/v2/runs` 4 类引擎、7 步 SOP 黑匣子、Docker + Windows 双沙箱清理重建脚本、真实 L2 驱动的影子进化与一键基线验收；
3. **前端匹配阶段（双端 UI 与终末地工业美术）**：在后端 API 100% 稳定并全绿后，匹配设计并实现 **桌面 4 视图本地 Web 指挥台** + **手机端轻量协同入口**（同步状态、查看/采纳桌面周推演与进化回滚、精简 SOP 任务轨迹）。


---

## 七、经验时空校准与进化引擎 v2 契约（联合定稿增补）

> **核心范式**：沙盘地图仅承担**连通性、禁行、台阶约束与可视化**，彻底停止用画布像素坐标重算路程耗时；通行与事件块耗时由随真实使用不断收敛的 **「分层残差经验真值引擎」** 驱动，并通过 **「单一权威 `PolicyVersion` + 本机派生后验」** 统一手机日常自适应与桌面影子进化。

### 1. 去图距化与分层残差通行模型
- **环境与方式解耦**：雨雪、季节等环境条件拆为独立特征，不再作为独立的“出行方式”（不再混同 `snow` 与 `rain` 乘数）；
- **冷启动零伪精确**：`0` 样本时返回带低置信标注与来源层级的保守基线（同校区匿名先验 → 人工校时边基线 → 通用低置信先验并提示校准），不可达边保持不可达，绝不用坐标直距掩盖断边；
- **分层残差收缩公式**（不按 `OD × 方式 × 时段 × 天气` 孤立分桶，防止稀疏与抖动）：
  $$\hat{T} = h_{u,m} + B_c(\text{path}) \cdot \exp\big(\beta_m + \gamma_{\text{weather,time,season}} + u_{u,m} + v_{\text{path},m}\big)$$
  其中 $B_c(\text{path})$ 为路段基线之和，$h_{u,m}$ 为模式固定开销（取放车/穿戴等），方向残差与交互项按收缩权重 $\alpha = n_{\text{eff}} / (n_{\text{eff}} + \kappa)$ 从父层估计平滑偏向本地真实观测（$n_{\text{eff}}$ 按独立行程与采样质量计权，同一趟出行不重复充数）。

### 2. 事件块原型与测量质量防御
- **受控任务原型建桶**：使用脱敏的受控任务原型 `taskPrototypeKey` + 个人/地点/时段残差，禁止用原始事件标题作为稳定统计键，**禁止将时长倍率或统计参数编码进 `l3_memory` 自然语言记忆**；
- **`EpisodicSample` 向后兼容扩展字段**：补充 `schemaVersion`、`sessionId`、`scheduledBlockId`、`partIndex`、`startedAtIso`、`endedAtIso`、`completionState`（`complete | partial | abandoned | timeout | interrupted | unknown`）、`measurementSource`、`activeMin`、`pausedMin`、`expectedP50Min`、`expectedP80Min`、`modelVersion`、`taskPrototypeKey`、`routeSignature`；
- **测量有效性 vs 预测偏差分离**：
  - 挂机超时（`timeout`）、被打断（`interrupted`）、未知状态（`unknown`）或 `isIncident` 隔离不入校准，**绝不猜测挂机为真实完工时长**；
  - **提前完成保留为有效样本**，不再因 `<0.3×` 被硬阈值误杀；系统性低估/偏高交由稳健估计学习，而非被 `>2.5×` 截断丢弃。

### 3. 多级智能体双端同构确定性估时契约
- TypeScript（手机）与 Python（桌面）共享同一确定性纯函数契约与共享测试向量，LLM 仅负责意图解析与 `taskPrototypeKey` 归类，不直接决定数值耗时；
- 统一查询返回结构：
  `{ p50Min, p80Min, p90Min, rawCount, effectiveCount, uncertainty, sourceLevel, fallbackReason, modelVersion }`
- **各层消费边界**：
  - **`Estimator`**：读取经验契约输出与实测样本来源，向用户清晰展示校准层级与置信度；
  - **`Tier 2 Planner`**：柔性事项参考 `p50Min`，常规准时事项参考 `p80Min`，**硬 DDL / 课前硬卡点强制使用 `p90Min`**（低置信时抬宽安全余量）；
  - **`Tier 3 Auditor`**：严守零 L1/L2/L3 记忆硬审计红线，仅读取版本固定的只读数值 `PolicyVersion`（或签名估时回执）独立复算边界，绝不直接信任 Planner 传入的完工时间。

### 4. 单一权威 `PolicyVersion` + 本机派生后验闭环
1. **手机只追加原始 `episodic_sample`**：不在端侧直接修改 `stable` 策略指针或写入相互冲突的速度覆盖；
2. **手机日常越用越准（本机派生后验）**：查询时由同构纯函数合并 `当前 stable PolicyVersion` 与 `按游标切分的本地未同步新样本`，实时产出个性化后验估计，**不修改 `stable` 指针、不重复计入已含样本**；
3. **桌面权威影子进化**：收到同步样本后，使用同一纯函数在 **按时间与行程隔离的留出集 + 冻结 Holdout（`_integrity_hash` 校验）** 上生成并评测候选 `PolicyVersion`；
4. **四维门禁与发布/回滚**：通过「硬约束与数据质量 0 违规」「预测分位数覆盖率达标」「真实迟到/DDL 效果未恶化」「时延与资源成本不超限」后，仅由桌面发布 `stable` 或触发 `rollback`，手机同步只读拉取并推进样本游标。
