# agent_pipeline 规格 v1

- 状态：草案 v1（2026-12-13）
- 验收夹具：`tasks/game-m1-hub-gacha.json`
- 范围：本项目编排层的行为与验收；不修改 `D:/game_engine` 的项目规则，不修改 `C:/AI/*.bat`

## 0. 目标

一条本地多模型流水线，自主完成中等难度项目。首个验收目标为 M1（Godot 抽卡 + 主界面）：

- 新建 10 个文件（2 个 autoload + 4 组「视图脚本 + 场景」）
- 修改 7 个文件（GameState、EventBus、MainView、Main.tscn、pools.json、test_runner、project.godot）
- 新增 8 条测试断言，且 M0 的 195 条断言不回归
- 3 条 Godot 命令退出码 0

> 2026-12-13 修正：`project.godot` 必须注册 `GachaService` 与 `SaveManager` 两个 autoload，否则任何引用它们的脚本都无法编译。原任务图漏了这张卡，S1 首轮因此永远无法通过；现补为 U12（原「6 个修改文件」是夹具的口径，实际需要 7 个）。

## 1. 硬约束

| # | 条款 | 判定方式 |
|---|---|---|
| R1 | 主编保留完整写代码能力，不做阉割式禁止 | 无（能力约束） |
| R2 | 派活是默认路径：M1 每个产出文件必须先作为任务卡派发给 worker | manifest 的 `card_dispatched` 覆盖全部 17 个文件 |
| R3 | 主编直写只能作为兜底，必须记录 `fallback_reason`，总数 ≤ 3 | manifest 的 `file_write.actor=main` |
| R4 | 产出归属可审计，由独立 verify 从运行清单计算，不采信模型自述 | verify 输出归属报告 |
| R5 | 完成 = M0 195 条不回归 + M1 8 条新增通过 + 3 条命令退出码 0 | 全局验收命令 |
| R6 | 失败可闭合：无工具调用、验收不过、超时都必须被识别并重试/升级 | 失败事件进 manifest |
| R7 | 单卡失败不直接判整轮失败，达到熔断条件才终止 | §6 熔断规则 |

核心逻辑文件（`GachaService.gd`、`SaveManager.gd`、4 个 `*View.gd`）**不允许主编首次直写**，只能作为 worker 连续失败后的兜底，且计入 R3 的 ≤3。

## 2. 系统组成与生命周期

```
主编 MiniCPM5-15B Q4（常驻，slot A）
   │  create_task_card（schema v1）→ 校验 → 渲染 worker prompt
   ▼
worker 执行器（large 复用主编服务 slot B；small 常驻 CPU）
   │  执行 → 落盘 → 回报
   ▼
独立 verify（fail-closed）
   │  归属审计 + 机械断言 + 3 条命令
   ▼
主编：下一张卡 / 兜底 / 熔断
```

- **主编**：拆解、发卡、读回执、决定下一步；允许写文件但受 R3 约束。
- **create_task_card**：唯一发卡出口。参数为结构化字段，渲染前校验；缺字段或违反约束当场拒绝，不产生卡片。
- **worker 执行器**：独占模型进程生命周期，主编不碰进程。large 复用主编的常驻服务（slot B）；small 批次开始时启动 2B 并等 `/health` 为 ok，批次结束时优雅停止并释放显存。一个 tier 的相邻就绪卡合并为一个批次。
- **verify**：只读运行清单、实际文件、命令输出；不读模型自述。

15B 主编服务与 2B 均常驻，不做模型启停；GPU 8G 留作安全余量。

实现口径（已落地）：

- **每次模型调用一个进程**：主编与 worker 都是独立的 `dsh headless` 进程，card 是上下文单位，n_past 不跨卡累积；熔断后换进程即换新会话，不需要压缩。
- **发卡参数最小化**：`create_task_card` 只收 `unit`（必填）与 `focus`（可选）。契约、outputs、acceptance、context_files 由工具从 `specs/m1-units.json` 与 fixture 逐字解析生成，模型不可能改写契约；主编真正决定的是「下一个 ready 单元是哪个」。
- **观测在进程外**：编排器读 `--json` 事件流并给每行打时间戳，decode 速率直接读 llama.cpp `/slots` 的 `n_decoded`（每 2 s 采样），不依赖模型自述，也不改 dsh。


## 3. 任务卡 schema v1

机器可读定义见 `specs/card.schema.json`。

### 3.1 字段

| 字段 | 必填 | 约束 |
|---|---|---|
| `card_version` | 是 | 固定 `1` |
| `card_id` | 是 | `[A-Za-z0-9][A-Za-z0-9._-]{2,63}`，全局唯一 |
| `goal` | 是 | 一句话，≤200 字符，不含实现细节 |
| `outputs` | 是 | 1–2 项；2 项只允许「视图脚本 + 其场景」成对；每项含 `path`、`op` |
| `contract.signatures` | 是 | 必须逐字来自 M1 卡，不得改写、不得翻译 |
| `contract.rules` | 是 | 逐条、可判定的行为要求 |
| `context_files` | 是 | ≤4 个必需依赖；**禁止**包含计划文档、世界观、skill |
| `acceptance` | 是 | 机检项，类型见 3.2 |
| `model_tier` | 是 | `small` / `medium` / `large` |
| `max_steps` | 是 | 1–3；成对卡允许 3 |
| `timeout_s` | 是 | 60–3600 |
| `forbidden` | 是 | 至少 1 条显式禁止项 |

### 3.2 卡内验收类型

| `type` | 参数 | 含义 |
|---|---|---|
| `file_exists` | `path` | 文件存在且非空 |
| `min_lines` | `path`, `min` | 行数下限 |
| `regex_present` | `path`, `pattern` | 必须命中 |
| `no_forbidden_pattern` | `path`, `pattern` | 必须不命中（如 autoload 的 `class_name`） |
| `json_equals` | `path`, `json_path`, `value` | JSON 字段等于期望值 |

卡内验收只用于「这张卡是否完成」；M1 的整体正确性由 §4.3 的全局验收负责。

### 3.3 渲染协议（固定文案，写进每张卡）

```
你不是聊天模型。禁止输出计划、解释、代码块。

规则：
1. 第一步必须调用工具，不得先用自然语言回答。
2. 只写 outputs 列出的文件；禁止读写 context_files 之外的文件。
3. 写完立即结束，不要复查其它文件。
4. 成功只回复：DONE
5. 无法完成只回复：BLOCKED: <一行原因>
```

执行协议直接写进渲染后的 prompt，**不依赖 worker 自行加载 skill**。小模型不可信任其主动取用 skill。

## 4. M1 任务图与调度

任务图数据见 `specs/m1-units.json`。

### 4.1 单元表

| # | 产出 | op | 依赖 | tier | 卡内验收 |
|---|---|---|---|---|---|
| U01 | `game/scripts/autoload/GameState.gd` | modify | M0 | large | 5 个字段存在；无 `class_name` |
| U02 | `game/scripts/autoload/EventBus.gd` | modify | M0 | large | 5 个新信号存在；无 `class_name` |
| U03 | `game/scripts/autoload/GachaService.gd` | create | U01,U02 | large | 4 个函数签名；含 `RandomNumberGenerator`；无 `class_name` |
| U04 | `game/scripts/autoload/SaveManager.gd` | create | U01,U02 | large | 4 个函数签名；含 `.tmp` 与 `rename_absolute`；无 `class_name` |
| U05 | `game/scripts/ui/HubView.gd` + `game/scenes/hub/Hub.tscn` | create | U01,U02 | large | 视图含 `goto(` 与 `toast_requested`；场景引用 `HubView.gd` |
| U06 | `game/scripts/ui/GachaView.gd` + `game/scenes/gacha/Gacha.tscn` | create | U03 | large | 视图含 `GachaService` 与 `pity`；场景引用 `GachaView.gd` |
| U07 | `game/scripts/ui/RosterView.gd` + `game/scenes/roster/Roster.tscn` | create | U01 | small | 视图含 `roster` 与 `dupes`；场景引用 `RosterView.gd` |
| U08 | `game/scripts/ui/TeamView.gd` + `game/scenes/team/Team.tscn` | create | U01 | small | 视图含 `team_changed`；场景引用 `TeamView.gd` |
| U09 | `game/scripts/ui/MainView.gd` + `game/scenes/main/Main.tscn` | modify | U05–U08 | large | 含 `func goto`、`func back_to_hub`；场景含 4 个页面路径 |
| U10 | `game/data/pools.json` | modify | — | small | 全部池 `self_select_bonus == 0.5` |
| U11 | `game/tests/test_runner.gd` | modify | U01–U10 | large | 含 8 条新增断言标记；M0 断言保留 |
| U12 | `game/project.godot` | modify | U03,U04 | small | 注册 GachaService、SaveManager 两个 autoload |

### 4.2 批次顺序（满足依赖，最小化模型切换）

| 批次 | 服务 | 卡片 | 说明 |
|---|---|---|---|
| B1 | 15B（主编同服务） | U01,U02,U03,U04 | 基础字段、信号、两个核心服务 |
| B2 | 2B（18093，CPU） | U07,U08,U10 | 简单页面与单行数据，依赖已满足 |
| B3 | 15B（主编同服务） | U05,U06,U09,U11 | 两个 UI 页、Main 容器、测试；U11 最后 |

15B 主编服务全程常驻；B1/B3 使用第二个 slot，避免 worker 的 prompt 驱逐主编 KV。2B 也常驻，运行在 CPU（`-ngl 0`），不占显存；GPU 8G 留作安全余量。不做模型启停，只有将来引入 9GB 级第三个模型时才需要模型池。双 slot 隔离需在 S1 冒烟验证；若不稳定，回退为单 slot 串行复用，接受主编 KV 重算。执行器可在不违反依赖的前提下合并相邻同 tier 批次；**不得为减少切换而违反依赖**。

### 4.3 全局验收

在 `D:/game_engine` 下执行，三条命令均退出码 0，且输出不含 `SCRIPT ERROR`：

```
D:/tools/godot/godot.cmd --headless --path game --import
D:/tools/godot/godot.cmd --headless --path game --quit
D:/tools/godot/godot.cmd --headless --path game --script res://tests/test_runner.gd
```

测试输出必须满足：M0 断言全过（195 条），M1 新增 8 条全过。

## 5. 产出归属审计

运行清单：`runs/<slug>/manifest.jsonl`，每行一个事件：

```json
{"ts":"...","event":"card_created","card_id":"U03","model_tier":"large"}
{"ts":"...","event":"card_dispatched","card_id":"U03","outputs":["game/scripts/autoload/GachaService.gd"]}
{"ts":"...","event":"service_start","tier":"large","model":"minicpm5-15b","pid":1234}
{"ts":"...","event":"file_write","card_id":"U03","actor":"worker","path":"...","op":"create"}
{"ts":"...","event":"file_write","card_id":"U05","actor":"main","path":"...","op":"modify","fallback_reason":"worker_timeout"}
{"ts":"...","event":"card_done","card_id":"U03","status":"accepted"}
{"ts":"...","event":"service_stop","tier":"large"}
```

verify 计算：

| 指标 | 阈值 |
|---|---|
| 10 个必需新文件中 worker 落盘数 | ≥ 7 |
| 主编直写文件总数 | ≤ 3，且每条必须有 `fallback_reason` |
| 6 个核心逻辑文件的首次写入者 | 必须是 `worker` |
| 派发覆盖 | 17 个产出文件全部出现在 `card_dispatched` |

verify 抽样比对 dsh 会话日志里的 `tool/call`，检测 manifest 与实际写入不一致的情况；不一致即整轮失败。

实现口径：每个 agent 步骤的 `--json` 事件流原样落盘到 `runs/<slug>/streams/<role>-<card>-<attempt>.ndjson`（带到达时间戳）。verify 从这些流里提取全部 `write`/`edit` 调用路径，要求与 manifest 的 `file_write` 集合**双向相等**：manifest 多出的写入（声称写了但流里没有）和流里多出的写入（写了但没记账）都判失败。

## 6. 失败处置

| 情形 | 动作 |
|---|---|
| 连续 2 步无 tool call | 该卡失败，`reason=no_tool_call`，不等待超时 |
| 单槽 decode 连续低于阈值 | 立即熔断当前步，丢弃输出，`reason=degraded_decode`（见 6.1） |
| 卡内验收不过 | 带错误上下文重试 1 次（`retry=1`） |
| 重试后仍不过 | 升级：small→large；已是 large 则允许主编兜底 |
| 主编兜底后验收仍不过 | 该卡失败，进入熔断计数 |
| 验收拒绝累计 3 次 | 整轮 `circuit_broken`，停止派发 |
| 单卡超时 2400s（small 900s）/ 整轮 3h | 按超时失败处理，禁止静默续命 |

每次失败必须写入 manifest，包含 `card_id`、`attempt`、`reason`、`detail`。

### 6.1 降智熔断（经验规则）

**这是熔断，不是告警。** 单槽 decode 持续落在 2–3.5 t/s 时，立即中止当前生成、丢弃输出、不再继续该步推理；该步产生的 tool call 一律不执行。该速度不是降智原因，而是 `n_past` 过大的症状：

| 模型 | 2.0 t/s 对应 n_past | 3.5 t/s 对应 n_past | 熔断线 |
|---|---|---|---|
| MiniCPM5-15B Q4 | ≈34K | ≈17K | 单槽 <3.5 t/s 或 n_past >16K |
| Qwen3.6-35B-A3B | ≈26K | ≈13.5K | 单槽 <3.5 t/s 或 n_past >13K |
| MiniCPM5-2B Q4 | 未测 | 未测 | S2 接入前补测曲线 |

检测与动作：

1. 采样源是 llama.cpp `/slots` 的 `n_decoded`（每 2 s 一次，速率取最近 12 s 窗口：`Δn_decoded / Δt`），**不看模型输出文本、不等请求结束**。每个新 task（`id_task` 变化、`n_decoded` 归零）重置历史；slot 开始出 token 后 20 s 为预热宽限，不计入熔断。
2. 连续 3 次采样（≈ 30 s 持续）低于阈值即触发：kill 当前进程 → 丢弃该步输出 → 记 `reason=degraded_decode` → 结束本卡本次尝试；被 kill 的进程里未执行的 tool call 自然不存在。
3. 本次尝试计入重试预算；下一次尝试必须在新进程（新会话）中进行，**禁止在同一上下文里续写**。
4. 新会话再次触发 → 升级；升级后仍触发 → 运行级熔断。
5. 另有两条兜底熔断：单步墙钟超过 600 s（`step_timeout`）、整卡超过 `timeout_s`（`timeout`）；进程结束后 0 次 tool call 记 `no_tool_call`。

实测口径（2026-12-13，18091 MiniCPM5-15B Q4）：`n_past≈3.4K` 时稳定 5.3–5.5 t/s，4K token 的卡整卡约 132 s（4 步）。可见 3.5 t/s 的熔断线对 15B 单槽是有效的下界，不会误杀正常 decode。

使用约束：

1. **必须排除双 slot 稀释**。主编与 large worker 共用 15B 服务时，t/s 下降可能只是另一个 slot 在跑；判定要用另一 slot 空闲时的读数，或直接用 `n_past`。
2. **速度恢复不代表能力恢复**。压缩轮在 4.63 t/s、`n_past≈5K` 时仍然 0 落盘；熔断后起新会话，不用压缩续命。
3. 熔断事件记录 t/s、`n_past`、slot 占用；按批次统计**误杀**（熔断后同一任务在低上下文重跑成功）与**漏判**（未触发但输出无效），用于校准阈值。

本熔断是**会话/步骤级**；与 §6 表中「验收拒绝累计 3 次 → 整轮 `circuit_broken`」的运行级熔断分开计数。

### 6.2 全局验收失败后的修复回路（实现扩展）

卡内验收只决定「这张卡是否完成」，全局验收（§4.3）失败时不能停在那里。编排器按以下规则做**有界修复**：

1. 全局验收失败 → 从 verify 输出里提取报错行与被点名的文件。`res://` 根就是 `game/`，所以 `res://scripts/x.gd` → `game/scripts/x.gd`；`Cannot open file`/`Failed loading resource`/`No loader found` 点名的场景，责任文件是**引用它的**场景（在 `game/**/*.tscn` 里按原字符串反查），不是那个加载失败的资源。
2. 每个责任文件编译成一张修复卡 `R<轮>-<序号>`：`contract.signatures` 是 verify 的原始报错行（逐字），`outputs` 只含该文件，`acceptance` 至少含 `file_exists`——真正的验收是重新跑全局验收。
   - **受害者不计入责任文件**：`Failed loading scene: X` 命名的是 X 失败这一事实、`referenced non-existent resource at: Y` 命名的是 X 在引用坏资源 Y，两种情况都只修 Y。只有 `WARNING:` 的行也不计入（警告只是提到文件名）。
   - 责任文件按"被多少条失败行点名"降序排序，**每轮只取前 2 个**：修复卡每张要 10–25 分钟，把 4 个候选（含级联受害者）全派出去会让真因排队等不及 3 轮预算。
   - 修复卡的 `acceptance` 不止 `file_exists`：文件已存在时 `file_exists` 等于没检查，所以另加与报错直接对应的机械项（`.gd` 必须 `parses`、test_runner 禁 `@onready`/`res://game/` 且必须出现 `root.get_node(`、场景禁带 `parent` 的根节点行）；`no_write`（本次没有写入任何文件）一律判失败，主编兜底路径同此规则。
3. 修复卡同样走 worker 两次尝试 + 主编兜底，并记 `repair_card_created` / `repair_dispatched` / `repair_done`。
4. 每轮修复后重跑全局验收；最多 3 轮。**预算是整份 manifest 累计的，重跑编排器不会重置**：`repair_card_created` 记录里的最大轮次达到 3 就直接停在 FAIL，不再派卡。修复卡不得把已通过的卡改回失败：§5 的 16 个产出会被**重新机检**（`unit_acceptance`），任一回归都算失败并继续修复。
5. `test_runner.gd` 的结构（`extends SceneTree` + `_initialize()` + `quit()`）是 M0 契约，单独作为 `test_runner_shape` 检查；结构坏了就直接跳过测试命令，不白等超时。
6. **`_initialize()` 里拿不到 autoload（探针实测）**：用 `--script` 启动 SceneTree 时，`_initialize()` 阶段 autoload 还没挂到 root，`root.has_node("/root/GameState")` 为 false，`root.get_node("/root/GameState")` 报 `Can't use get_node() with absolute paths from outside the active scene tree`。正确写法是 `_initialize()` 里只 `process_frame.connect(_run, CONNECT_ONE_SHOT)`，在 `_run()` 里取 autoload、跑断言、再 `quit(失败数)`。这一条写进修复卡契约，并作为机检项（必须出现 `process_frame.connect(`）。
7. **`scene_structure` 机检：`.tscn` 的子节点 `parent` 是相对场景根节点的路径。** 写 `parent="roster"`（根自己的名字）会解析成 `root/roster`，Godot 只打 `Parent path ... has vanished` 警告并**静默丢掉该节点**，随后视图脚本里的 `$CharList` 变成 null —— 这类缺陷退出码和 `ERROR:` 都抓不到，只能读文件判。verify 因此逐个解析 `.tscn`：根节点不许带 `parent`、一个文件只能有一个根、每个 `parent` 必须在同文件里已声明（直接子节点写 `"."`），不满足就点名该场景。
8. **`res://` 根就是 `game/`**：脚本里写 `res://game/data/pools.json` 会让 `FileAccess.open` 返回 null，正确是 `res://data/pools.json`。任何 `.gd` 修复卡都禁 `res://game/`。


## 7. 模型与路由

| tier | 模型 | 状态 | 允许任务 |
|---|---|---|---|
| main | MiniCPM5-15B Q4_K_M（18091，CPU，`-np 2`） | 窄任务已验证 | 拆解、发卡、读回执 |
| large | MiniCPM5-15B IQ2_S（18092，GPU，`-np 4`） | 已验证单文件落盘 | 复杂单文件：GachaService、SaveManager、autoload、UI、测试 |
| small | MiniCPM5-2B Q4（18093，CPU，`-ngl 0`） | 已验证仅加法型 | 单行数据、场景文件、探针 |
| control | Qwen3.6-35B-A3B | 窄任务已验证 | 暂不启用；启用时占用 18091，需先停 MiniCPM5-15B |

`medium` 层保留在 schema 中但不启用；任何标记为 `medium` 的卡一律按 `large` 执行。不引入 Qwen3.5-4B。

**2026-12-14 修正：角色分离是模型事实，不是提示词事实。** 首轮 S1 里 main 与 worker 其实是 18091 上同一个服务的两个 slot，整轮等于单模型；且 18091 当时实际加载的是 **Qwen3.6-35B-A3B Q2_K_XL**（`/v1/models` 证据），配置标签写成 MiniCPM5 是错的。现在 main 固定 18091 Q4、large worker 固定 18092 IQ2_S，两者是**不同服务、不同量化、不同设备**。

路由规则：

1. main 独占 18091（MiniCPM5-15B Q4，CPU，`-np 2`，每 slot 64K）；large worker 独占 18092（MiniCPM5-15B IQ2_S，GPU，`-np 4`，每 slot 16K）。**不做同服务双 slot 复用**。
2. small（2B）常驻 **18093**，运行在 CPU（`-ngl 0`），GPU 8G 留给 18092 的 IQ2_S。
3. control（Qwen3.6）暂不启用；将来启用时占用 18091，必须先停 MiniCPM5-15B，二者不并发。
4. 新模型接入前必须先过「写 probe.txt」冒烟探针，并用 `/v1/models` **核对实际 gguf 文件名**；配置标签与实跑模型不一致视为未接入。
5. 每个模型必须有独立的 chat template / tool-call 配置；配置错误视为该模型未接入。
6. 看门狗对主编同样生效：连续 2 步无 tool call → 本轮失败；control 启用后再作为切换目标。
7. 每个 `agent_step` 记录 `route`（provider/model），verify 的 `role_separation` 检查要求：main 步骤只出现 main 路由、worker 步骤只出现 worker 路由、二者不同、且 `model_identity` 预检通过。

### 7.0 端口分配

| 端口 | 模型 | 状态 |
|---|---|---|
| 18091 | MiniCPM5-15B Q4_K_M，`-np 2`（CPU，每 slot 64K） | main 独占；**必须用 `/v1/models` 核对** |
| 18092 | MiniCPM5-15B IQ2_S，`-np 4`（GPU，每 slot 16K） | large worker 独占 |
| 18093 | MiniCPM5-2B Q4，`-ngl 0`（CPU） | small worker（未启动） |
| 18091 | Qwen3.6-35B-A3B | 暂不启用；启用时替换 15B，串行 |

### 7.1 主编选型依据（2026-12-13 修正）

- **宽任务数据不能用来选主编**：MiniCPM5 与 Qwen3.6 在 M1 宽任务上都是 0 落盘，两个都没通过。该数据只能证明「单模型硬扛宽任务」不可行。
- **新主编做的是窄任务**：每步只写一张短卡。唯一同形态对照是窄任务 A/B：MiniCPM5 3/3 settled 且更快，Qwen3.6 3/3 但更慢。
- **MiniCPM5 的弱点是相对的**：只在被塞重任务时暴露，没有证据表明它存在某个上下文大小的崩溃拐点。`71 + 0.0125n` 与 `45 + 0.0178n` 的约 4.9K 交点只是**速度**交点，与质量无关。
- **失败可止损性**：MiniCPM5 压力下的失败是「不调工具」，看门狗 2 步内判定，切换成本低；Qwen3.6 压力下的失败是「慢」，不是可判定失败，放在主编位更难止损。
- 主编定稿以 S3 的 A/B 数据为准；S1 先用 MiniCPM5。

## 8. 预算初值（需冒烟校准，不是最终值）

| 项 | 初值 |
|---|---|
| 主编单步输出上限 | 4096 tokens |
| worker 单步输出上限 | 4096 tokens |
| 单卡超时 | large 2400 s；small 900 s |
| 单步墙钟 | 1250 s（4096 token 在 3.5 t/s 下约需 1170 s） |
| 整轮超时 | 3 h |
| 单卡 `max_steps` | 2（成对卡 3） |
| 重试次数 | 1 |
| 熔断阈值 | 3 次验收拒绝 |

## 9. 分阶段验收

| 阶段 | 内容 | 通过判据 |
|---|---|---|
| S1 | MiniCPM5-15B 主编 + 同模型 large worker（2B 暂不接）跑完 12 张卡 | 全局验收通过；worker 落盘 ≥7；主编直写 ≤3 且均为兜底；双 slot 隔离验证通过 |
| S2 | 接入 2B 承接 U07/U08/U10 | 2B 卡一次成功率 ≥90%，全局验收不回退 |
| S3 | 主编 A/B：MiniCPM5-15B vs Qwen3.6，同一套 11 张卡（分两次跑，18091 串行切换） | 记录卡有效率、漏调工具次数、上下文峰值、总 token；结论回写 7.1，定稿主编 |
| S4 | 兜底与切换：主编连续失败时自动起 Qwen3.6 | 切换后能继续推进，且归属审计仍成立 |

S1 未通过前不得接入第二个模型。

## 10. 不做

- 不用上下文压缩解决「不落盘」；压缩只影响速度，不影响工具调用。
- 不按「历史上没调用过」删除工具。
- 不追求多模型并发；硬件上始终串行。
- 不建 DAG 调度引擎；批次 + 依赖检查足够。
- 不让 worker 自行加载 skill；执行协议写进卡。
- 不改 `D:/agent_pipeline` 与 `D:/game_engine` 以外的工程。

## 11. 未决

1. 主编兜底是否也计入一次派发（当前按「不算派发、但算直写」处理）。
2. 已定：worker 运行时用 dsh，不自研 agent loop；探针结论见 §12。

## 12. dsh 能力探针结论（2026-12-13）

运行：`node probes/run-all.mjs`（退出码 0；证据在 `probes/evidence/`）。

| 探针 | 结论 | 依据 |
|---|---|---|
| P1 子级 fresh context | PASS | `subagent-spawn-in-process.spec.ts:95`；源码 `inheritsParentContext=false` |
| P2 完成通知只带最终回答 | PASS | `continuation-messages.spec.ts:41` |
| P3 子级 preset 限制工具 | PASS | `activation-presets.spec.ts:73`、`preset-selection.spec.ts:307` |
| P4 pre-step 可阻断一步 | PASS | `interception.spec.ts:254`、`acp/turns.spec.ts:963/:987` |
| P5 逐 token 计时 + 中途 cancel | PASS | `probes/probe_stream_timing.mjs`；钩子见下 |

实现约束：

1. **P5 不需要写 provider 插件。** 逐 token 时间戳来自 `core/agent-loop/src/assistant-stream.ts:62`（每帧 `time: Date.now()`），取消通路是 `llm/llm/src/types.ts:594` 的 `GenerateOptions.signal`。guard 插件监听 `agent/assistant-stream` 即可做 5s 采样与熔断。时间戳是毫秒级、在 loop 接收侧打点。
2. **P4 没有自由文本拒绝原因。** `PreStepDecision` 只有 `{kind:'reject'}` 或 `{kind:'enter'}`，落库是固定的 `turn/end.reason={kind:'blocked'}`。所以 guard 必须自己另发 manifest 事件，显式写 `reason=no_tool_call`，不能指望 dsh 的 turn reason。
3. **P3 是 allow/deny 的移除语义，且只作用于 global 工具。** scope 内注册与 PTC 保留工具不受影响；`allow` 里出现未知全局工具名会直接抛错。worker preset 必须按实际 tools 列表验证，不能只看配置。
4. P1 的仓库用例只断言子会话日志从空开始，未做父子 prompt 文本 diff；语义由 `inheritsParentContext=false` 兜底。可接受，但 S1 冒烟时应补一次真实文本比对。

探针套件作为回归门禁保留：任何 dsh 版本升级后先跑 `node probes/run-all.mjs`。

## 13. S1 实测结果（2026-12-13/14）

> **重要更正（2026-12-14）**：首轮 S1 的证据来自 18091 上**同一个服务的两个 slot**，且该服务实际加载的是 **Qwen3.6-35B-A3B Q2_K_XL**（`/v1/models` 与进程命令行双重确认），配置里标的「MiniCPM5-15B Q4」是错的。因此第 13 节的全部数字属于「**单模型 Qwen3.6 + 编排层**」，不能当作多模型分工的证据，也不能当作 MiniCPM5 的画像。角色分离已按 §7 修正（main 18091 Q4 / worker 18092 IQ2_S），旧数据保留作对照。

运行命令：`node pipeline/run.mjs`（可断点续跑，manifest 读回状态）。证据：`D:/game_engine/runs/game-m1-hub-gacha/{manifest.jsonl,streams/,cards/,verify.json,pipeline.log}`。

### 13.1 已打通（数字为整份 manifest 累计，含多次断点续跑）

| 项 | 实测 |
|---|---|
| 卡片派发 | 12 张卡全部由主编经 `create_task_card` 发出；累计 112 次 `card_dispatched`（含修复卡重试） |
| worker 落盘 | 累计 111 次 `file_write`，actor 全部是 worker |
| 主编兜底 | 18 次 `card_fallback`、22 次 `file_write`，全部带 `fallback_reason`；**交付文件**被主编直写 0 次 |
| 归属审计 | worker 新文件 10/10、核心 6 文件首写者全为 worker、17/17 产出覆盖、manifest 与事件流双向 0 差异 |
| 角色分离 | `role_separation` ok：`agent_step` 中 main 15 步全部 `local/minicpm5-15b-q4`（18091 CPU），worker 59 步全部 `local-gpu/minicpm5-15b-iq2s`（18092 GPU） |
| 熔断 | 6 次 kill（`degraded_decode` 为主），全部换新进程重试 |
| 修复回路 | 累计 78 张修复卡、22 轮；单张 1–25 分钟 |

### 13.2 仍未通过

`godot --import` 与 `godot --quit` 已 exit 0 且无 `ERROR:`；测试命令 exit 1，`Results: 210 passed, 4 failed`。
4 条失败只有 2 个根因，都在产品侧逻辑，已写入反馈文档 `D:/agent_pipeline/反馈：M1交付缺陷.txt`：

1. `GachaService.gd` 用 `char_earth_01`.split("_")[2] = `"01"` 与池里的稀有度 `"1"` 比较，永不相等 → 候选取空、`character_id` 返回空串。
2. `SaveManager.gd` 读档后数值是 float，`currency` 的 int/float 深比较不相等。

按本项目边界（不改 `D:/game_engine` 的产品逻辑），这两处交由该项目 AI 修；编排层判定不做让步。

### 13.3 本轮暴露并已修正的设计缺口

1. **任务图漏卡**：`project.godot` 必须注册 `GachaService` / `SaveManager` 两个 autoload，原 11 卡不包含它，导致引用这两个服务的脚本永远编译不过。已补 U12（第 12 张卡），一次通过。
2. **卡内验收太浅**：只查正则会让「能编译但语义错」的文件通过。已补三类机检：`.gd` 的 `parses`（`godot --check-only`，豁免 autoload 标识符误报）、`.tscn` 禁写 `res://game/`、`test_runner.gd` 禁 `@onready|get_node(`。
3. **引擎退出噪声**：`RID allocations ... leaked at exit` 与 `resources still in use` 不是项目缺陷，已从 forbid 判定里豁免。
4. **修复目标的归属**：`Cannot open file`/`Failed loading resource` 点名的场景，责任文件是引用它的场景（按原字符串反查 `game/**/*.tscn`）。
5. **看门狗不能靠事件流速率**：`--json` 事件按内容块聚合，不能逐 token 采样；改为读 llama.cpp `/slots` 的 `n_decoded`（2 s 采样、12 s 窗口、20 s 预热宽限、连续 3 次低于 3.5 t/s 才熔断）。

### 13.4 结论

**编排层可用，交付物差 2 个产品侧逻辑 bug。** 三个问题的答案：

1. **需求是否满足**：编排层的 7 条硬约束逐条有据（派活覆盖 17/17、交付文件主编直写 0、归属由独立 verify 从 manifest 复算、失败可闭合、角色分离可证）。§0 的 M1 完成标准**未满足**：3 条命令里 2 条绿，测试 210 passed / 4 failed。
2. **能否完成中等规模项目**：**骨架交付可以**——12 张卡全部 accepted，17 个产出文件齐备，10 个新文件与 6 个核心文件全部由 worker 首写，没有回退到「主编一人写全部」。但**不能说全自动稳定收敛**：22 轮修复里大部分空转由判定侧缺陷造成（blame 认错人、修复卡只查 `file_exists`、`.tscn` 结构错误只报 warning 抓不到），这些已修；真实收敛能力要靠下一次干净重跑的数据才能下结论。
3. **有没有多模型分工**：**有，是硬证据**。main 15 步全部走 18091 的 `MiniCPM5-15B Q4_K_M`（CPU），worker 59 步全部走 18092 的 `IQ2_S`（GPU），不同服务、不同量化、不同设备；`role_separation` 与 `model_identity` 两项检查都通过。

下一步（按优先级）：① 让本项目 AI 按 `HANDOFF.md` 修那 2 个 bug 并复跑测试；② 用修好的编排层从干净 manifest 重跑一次 S1，取真实收敛率；③ 再把 small 层（18093 的 2B）接入。

