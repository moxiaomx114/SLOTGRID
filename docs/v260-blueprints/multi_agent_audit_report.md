> # 历史快照说明横幅（Historical Audit Snapshot）
>
> **本报告下方的原始审计正文是历史版本快照，保留其当时判断与措辞，不代表当前实现状态。** 报告形成时指出的问题，已由后续代码、测试与实测证据分批闭环。后续更正映射以仓库 Git 历史和当前源文件为依据。
>
> ## 已修复问题对照表
>
> | 原审计关注点 | 后续闭环与当前核验 |
> |---|---|
> | 总控与执行链路未形成双端统一编排，任务状态回传和交付约束不足 | Sprint B1 OS 沙盒 4adcfc3 固化受限工具执行边界；后续多级派发、审计与双端工作台持续接入。当前实现可从 multi_agent_v2.py、mobile/src/domain/mobile-multi-agent.ts 与 M4 11 用例报告核验。 |
> | 校园地点上下文过宽，审计输入可能依赖历史记忆或误用未知节点 | Sprint B2 0781e17 收敛为 Top-8 紧凑校区上下文，零记忆硬审计未知地点、闭馆时间和线下地点要求。证据为 outputs/evidence/sprint-b2/agent-context-audit.json。 |
> | 进化提案未隔离独立评测，晋级或回滚不反映到真实排程 | Sprint B3 716d898 建立训练反馈提案、冻结 Holdout、独立门槛、晋级观察和自动回滚，9660b55 修复版本覆盖并发检查。证据为 outputs/evidence/sprint-b3/全部四份 JSON。 |
> | 缺少公平、覆盖故障与隔离的固定评测和真实模型比较 | Sprint B4 04f48f0 新增吉林大学前卫南区 18 用例三臂评测、在线沙盒探针与离线可复现检查。离线模式的单智能体臂被明确标作 unavailable，真实模式单智能体 17/18 可用，比较结果需结合该限制阅读。 |
> | 移动端视觉反馈、动效和窄屏完整性不足 | 5275caf 落地终末地×莱茵生命 PV 动效编排；M4 报告四页各 412/412 零横向溢出，并验证动效控制钩子。 |
> | 排程约束、删除保护、澄清、重复习惯处理未闭环 | 75b1035 增加六维原生约束（时间窗、禁排星期、避让时段、前置依赖、可拆分及最小分段）、受控删除预览与撤销、clarify 早退及 2–3 个选项、手动重复习惯规则。M4 也验证重复习惯入池和删除保护。 |
> | 尚未进行隔离 Android 双端全链路真测 | c9b160c 建立 M4 11 用例双端 E2E，748d87f 修复重配负载回退后达到 11/11 PASS。报告记录 USB 配对、双向同步、revision 冲突、幂等回放和撤销重配；测试设备标识只用模拟器通用值。 |
>
> **快照范围**：以下正文原样保留为审计发生时的历史记录。请结合本横幅和对应 Sprint 证据理解现状。

# 《时隙协议 SLOTGRID》多级智能体系统双视角全面审查报告

> 审查方式：**主 Agent（Antigravity）独立源码审查** + **Codex CLI（`aic-gpt-6.2-sol`, `reasoning=xhigh`, `--sandbox read-only`）独立架构审计**交叉核验。所有结论均已对应具体源码文件路径与行号。

## 一、核心结论

手机端已具备真实的模型调用（Tier 2A 建图、Tier 2B 课表/作息、Tier 2C 事件估算、协商润色）和原生确定性排程，但**尚未形成一条“统一、硬约束不可绕过、记忆与进化真正反哺求解”的多级智能体闭环**。当前最严重的问题集中在四个层面：
1. **写入边界失守**：Tier 3 审计可报 `blocked / DDL LOCK`，但排程与协商提交仍可绕过落盘；
2. **核心协商与专注结算存在确定性功能故障**：`把任务挪到明天`、`少排一半 / 下午不想动`、`专注完成结算`在真机路径存在必现缺陷；
3. **L2 / L3 记忆与进化中心存在“落盘但不生效”断点**：速度校准容差失败、排队基线不入求解、L3 `[PLANNER]` 记忆完全未被排程器读取、`focus` 样本被无条件跳过；
4. **LLM 调用层对推理模型、相对日期与凭证边界存在真机踩坑点**。

---

## 二、各链路真实度盘点（真执行 vs 演示/断裂）

| 链路 | 真实状态 | 关键源码证据与问题 |
|---|---|---|
| **Tier 1 总控 + 顺路编排** | **主壳未接入** | 真实的 `orchestrateMultiAgentDispatch` 仅挂载在旧版 Expo React 页 [arrange.tsx](mobile/app/(tabs)/arrange.tsx#L452)；Android 主壳直接渲染 [SlotgridWebApp](mobile/app/(tabs)/_layout.tsx#L90)，顺路计算走前端本地 `G.route()` / `G.shortest()`。 |
| **Tier 2A 校园建图** | **真实完整（标杆）** | [slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1078-L1128) 已实现严格白名单 + 原生暂存预览 + `campusId`/`requestSeq`/`baseUpdatedAt` 乐观锁校验，是全系统最规范的提交模式。 |
| **Tier 2B 课表与作息** | **真实调用，完整性缺校验** | [mobile-llm.ts](mobile/src/data/mobile-llm.ts#L176-L225) 真实调用 LLM + 本地日期/冲突归一化；但 `sourceCourseCount` 仅靠模型自报且畸形条目会被静默跳过。 |
| **Tier 2C 排程与多轮协商** | **半真半假（核心断链）** | 独立浏览器预览退回 `plan.js` 定时假动画与固定模板；真机原生虽接管了 `autoSchedule`/`reviewSchedule`/`negotiateLazy`，但**协议灯强制 `pipeline = 4`**（会点亮未执行的“建图”节点），且协商 LLM 被 Prompt 禁止修改排程，仅做中文润色（[mobile-llm.ts](mobile/src/data/mobile-llm.ts#L343-L347)）。 |
| **Tier 3 零记忆审计** | **局部隔离，写入门禁缺失** | `AuditorInput` 确实不含 L1/L2/L3 字段，但 `DDL LOCK` / `auditErrors` **不会阻断最终写入**，且审计对象与最终拆块不一致。 |

---

## 三、分级问题清单（双视角合并去重）

### P0｜架构硬伤、写入失守与必现功能故障

1. **P0-1 · `completeFocusSession` 日期正则双反斜杠，真机专注结算必报错**
   - 位置：[slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1038)
   - 现象：`!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)` 在正则字面量中误写双反斜杠，匹配字面 `\d`，导致所有真实 `YYYY-MM-DD` 日期均抛出 `专注结算缺少有效事件或日期。`

2. **P0-2 · Tier 3 审计 `DDL LOCK / blocked` 无法阻断提交，且草案未做版本绑定**
   - 位置：[plan.js](web_workbench/slotgrid/js/views/plan.js#L65-L73)、[slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1244-L1291)、[slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1447-L1482)
   - 现象：
     - `autoSchedule` 返回 `previewId` 与 `auditErrors`，但确认按钮仍可提交，且 `commitAutoSchedule` 不校验 `previewId`、不重审硬约束；
     - `commitNegotiation` 逐条写入前端回传的旧草案全集，遇到错误直接 `.catch(() => undefined)` 吞掉，仍返回 `committed: true` 并写入 L2 样本，存在旧草案覆盖并发修改与静默丢数风险。

3. **P0-3 · 拆块审计误判 + 多轮协商 3 处确定性故障**
   - **拆块误报 DDL LOCK**：[slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1193-L1198) 与 [planner-v2.ts](mobile/src/domain/planner-v2.ts#L270-L272) 对每一段拆块都加上**事件总时长** `hardDeadline.durationMin` 而非 `block.endMin`，合法拆块也会被误判超时。
   - **“挪到明天”永远失败**：[slotgrid-webview.tsx](mobile/src/ui/slotgrid-webview.tsx#L1415-L1435) 只算了今日空窗（且未按 `nowMin` 裁剪已过时段），导致 [planner-v2.ts](mobile/src/domain/planner-v2.ts#L348) 取明日空窗必为空；且 [commitNegotiation](mobile/src/ui/slotgrid-webview.tsx#L1460) 只保存今日积木，会直接丢弃跨日移动的积木。
   - **非 DDL 任务延期误触发 DDL LOCK**：[planner-v2.ts](mobile/src/domain/planner-v2.ts#L285-L297) 只要检测到延期词，就把池中**所有**未完成 DDL 都构造为“推迟到截止+1天”，导致池里只要有任何 DDL，推迟普通弹性任务也会触发 `DDL LOCK`。
   - **“少排一半 / 下午不想动”只增不减**：[planner-v2.ts](mobile/src/domain/planner-v2.ts#L374-L377) 只在原 `blocks` 后追加新块，不裁剪或移除已排好的下午/晚间积木。

4. **P0-4 · 推理模型 `<think>` 破坏 JSON 解析 + 凭证/隐私安全边界**
   - **JSON 解析**：[openai-compatible.ts](mobile/src/domain/openai-compatible.ts#L2-L23) 直接从首个 `{` 开始扫描，DeepSeek-R1 / QwQ 等输出 `<think>...{...}...</think>` 或内容数组时会解析错位；`mobile-llm.ts:58` 允许 `/responses` 地址却只按 Chat Completions 格式收发。
   - **凭证与脱敏**：[mobile-llm.ts](mobile/src/data/mobile-llm.ts#L34-L60) 允许明文 `http://` 端点，且修改 `baseUrl` 留空 Key 时会沿用旧 Key 发往新主机；事件估算把取件码原文直接发给外部模型，未在发送前本地脱敏。

---

### P1｜记忆进化闭环断点与智能体能力短板

1. **P1-1 · 进化中心 4 条闭环各有落地断点（落盘未真正反哺计算）**
   - **L3 `[PLANNER]` 记忆从未生效**：[planner-v2.ts](mobile/src/domain/planner-v2.ts#L153) 参数名为 `_l3PlannerMemories`，函数体全程未读，采纳“排程留白习惯”提案后下一次排程毫无变化。
   - **速度校准对自定义通行档易采纳失败**：[evolution-v2.ts](mobile/src/domain/evolution-v2.ts#L331-L341) 同时写入 3 位小数 `ratio` 与 1 位小数 `speedKmh`，与 `mobility-v2.ts:68-79` 的 `1e-9` 精度校验冲突。
   - **排队基线修正只展示不参算**：[evolution-v2.ts](mobile/src/domain/evolution-v2.ts#L343-L362) 写入 `node.queueBuckets`，但 [mobility-v2.ts](mobile/src/domain/mobility-v2.ts#L349) 行程预算仍只读 `task.queue`，未按到达时段消费 `queueBuckets`；且采样把 `queue` 与 `handle` 混池。
   - **`focus` 样本被无条件过滤**：[evolution-v2.ts](mobile/src/domain/evolution-v2.ts#L117) `if (sample.kind === 'focus') continue;`，导致用户勾选写入的专注样本永远无法驱动任务耗时估算校准。

2. **P1-2 · 时间基准与 UTC 偏移隐患**
   - `runEventEstimatorWithMobileLlm` 与 `runLazyNegotiationWithMobileLlm` 未向 LLM 传入本地 `todayIso`、`weekday`、`nowMin`，导致“今晚 / 明天 / 下周五”易幻觉日期；
   - [planner-v2.ts](mobile/src/domain/planner-v2.ts#L292) / [L346](mobile/src/domain/planner-v2.ts#L346) 使用 `toISOString().slice(0, 10)`（UTC 日期），在东八区 `00:00–08:00` 会偏移成前一天。

3. **P1-3 · 协商 LLM 权限与 L1 会话口径**
   - 协商 LLM 目前只能改文案、不能输出结构化意图（如指明目标任务/目标时段/减负比例供确定性引擎校验执行）；
   - L1 历史 `slice(-6)` 实际保留 6 条消息（约 3 轮），与界面文案“6 轮”不符，且未按校区/日期隔离；
   - 主 WebView 调用链缺少端到端 `AbortSignal` 取消与 429/5xx 轻量重试。

---

### P2｜体验透明度与省 Token 优化

1. **协议灯如实渲染**：按 `trace.steps` 真实状态点亮阶段，不再固定 `pipeline = 4`；独立浏览器标注“本地规则演示”。
2. **精简 Prompt 载荷**：事件估算只传校区地点候选名表、路线审计按需调用并只传约束摘要、按角色记录耗时/降级原因与 `usage`。
3. **统一 `openai-compatible.ts` 生产与测试入口**：消除生产 `mobile-llm.ts` 与工具类 `openai-compatible.ts` 两套实现分叉。

---

## 四、推荐整改节奏（质量门槛）

> **核心验收三条铁律**：① 只有通过 Tier 3 重审的同版本草案才能落盘；② 硬约束失败时写入为零；③ 采纳的进化提案 / L3 记忆在下一次计算中必须可观测生效。

- **第一阶段（P0 封口 + 必现故障修复）**：修 `completeFocusSession` 正则、封紧 `autoSchedule/negotiate` 原生草案暂存与重审门禁、修拆块 DDL 比较与“挪到明天 / 下午不想动 / 误触发 DDL LOCK”和 UTC 日期、升级 JSON 解析兼容 `<think>` 与 HTTPS/换源安全与取件码脱敏。
- **第二阶段（P1 闭环真正接通）**：打通 L3 `[PLANNER]` 参数消费、统一速度单权威值、按时段接入 `queueBuckets`、启用 `focus` 耗时校准、给 LLM 补齐本地时间锚点与结构化协商意图解析。
- **第三阶段（P2 观测与省流）**：协议灯按真实 `trace` 渲染、精简上下文与 usage 记录。
