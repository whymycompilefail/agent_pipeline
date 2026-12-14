# Agent Pipeline

一台没有独显的机器上，用两个本地 15B 模型跑一条**有分工、可审计、会止损**的 agent 流水线：
主编发任务卡，worker 落盘，独立 verify 从运行记录复算「谁写的」，机械验收决定通过与否。

首个人形验收目标是 Godot 游戏工程 M1（抽卡 + 主界面，17 个产出文件）。

## 它解决什么

小模型能写单个文件，但让它一次吃下整个需求会退化成「在推理里写代码、不落盘」。
这里的做法是把需求切成单文件、带逐字契约的任务卡，一次只派一张：

```
主编（18091，MiniCPM5-15B Q4，CPU）
  │  create_task_card(unit)          ← 唯一发卡出口，契约由工具从 spec 逐字解析
  ▼
worker（18092，MiniCPM5-15B IQ2_S，GPU）
  │  读契约 → 写文件 → 结束
  ▼
独立 verify（只读 manifest + 真实文件 + 命令输出，fail-closed）
  │  归属审计 + 卡内机检 + 3 条 Godot 命令
  ▼
主编：下一张卡 / 兜底 / 修复 / 熔断
```

三条硬规则：

1. **派活是默认路径**：每个产出文件必须先作为任务卡派给 worker；主编直写只能兜底，且必须记 `fallback_reason`，总数 ≤ 3。
2. **归属不采信自述**：manifest 记每次写入，事件流原文落盘，verify 做双向比对；多记的和少记的都判失败。
3. **失败可止损**：无工具调用、decode 持续掉速、单步超时都会被识别并换新会话重试；修复回路有界（3 轮）。

## 实测（2026-12-14，S1）

| 项 | 数据 |
|---|---|
| 任务卡 | 12 张全部 accepted（U01–U12） |
| 产出文件 | 17/17 全部派发覆盖 |
| worker 落盘 | 111 次 `file_write`；10 个新文件、6 个核心文件首写者全为 worker |
| 主编直写 | 交付文件 **0** 次；22 次全部是修复兜底，均带 `fallback_reason` |
| 角色分离 | 主编 15 步全走 18091 Q4，worker 59 步全走 18092 IQ2_S（不同服务/量化/设备） |
| 归属审计 | manifest 与事件流双向差异 0 |
| 交付物 | 3 条 Godot 命令 2 条绿；测试 `210 passed, 4 failed` |

**未达标的地方写在这里，不藏**：4 条断言失败是生成物里的两个逻辑 bug（角色稀有度解析、存档数值类型），
原因与修法见 [反馈：M1交付缺陷.txt](反馈：M1交付缺陷.txt)。另外 112 次派发里 78 次是修复卡，
说明「生成」可行、「自我修复」还是瓶颈。

## 目录

```
pipeline/
  run.mjs              编排器：发卡 → 派发 → 重试 → 兜底 → 修复 → 熔断
  verify.mjs           独立验收：归属审计、场景结构、测试计数、3 条命令
  lib/card.mjs         卡片编译（单卡/修复卡）与提示词渲染
  lib/checks.mjs       卡内机检：file_exists / regex / json / parses / scene_tree_resolves
  lib/dsh.mjs          一次 agent 调用：事件流、工具计数、/slots 看门狗
  lib/manifest.mjs     append-only 证据文件
specs/
  pipeline-spec.md     设计、约束、实测数据与结论
  m1-units.json        12 个单元的任务图与卡内验收
  card.schema.json     卡片 schema v1
tasks/                 验收夹具（M0 骨架 / M1 抽卡主界面）
probes/                dsh 能力探针（回归门禁）
tools/dsh_home/profiles/pipeline/    dsh profile、overlay、发卡插件
docs/history/          早期实测记录（设计取舍的来源）
```

## 前置条件

1. Node.js ≥ 20（编排层零第三方依赖）
2. dsh：`npm i @deepseek-ai/dsh`，并让 `DSH_HOME` 指向 `tools/dsh_home`
3. 两个 llama.cpp 服务：
   - `18091` MiniCPM5-15B Q4_K_M，`-ngl 0 -c 131072 -np 2`（CPU，主编）
   - `18092` MiniCPM5-15B IQ2_S，`-ngl 99 -c 32768 -np 2`（GPU，worker）

组网细节、端口表和参数依据见 `specs/pipeline-spec.md` §7。

## 运行

```bash
# 全流程（发卡 → 验收 → 修复）
node pipeline/run.mjs --slug game-m1-hub-gacha

# 只跑验收（含 3 条 Godot 命令）
node pipeline/verify.mjs --slug game-m1-hub-gacha

# dsh 能力探针（升级 dsh 后先跑这个）
node probes/run-all.mjs
```

产物落在夹具声明的 `artifacts_dir`：`manifest.jsonl`（每张卡、每次写入、每次熔断）、
`streams/*.ndjson`（每个 agent 步骤的原始事件流）、`cards/*.json`、`verify.json`。

## 已知限制

1. **断言失败无法自动定责**：测试挂掉时 Godot 只打印断言标签，不带文件名，
   blame 规则定位不到责任文件，此时需要人工介入或补一条「断言 → 文件」映射。
2. **修复收敛慢**：单张修复卡 1–25 分钟，3 轮预算在大工程上很容易用尽。
3. **只验证了一个项目形态**：GDScript + 命令行验收；换语言需要重写 `lib/checks.mjs` 的 `parses`。
4. **small 层（2B）未接入**：18093 预留，S2 再做。
5. 端口、模型文件名、绝对路径都是本机实测值，换机器要改 `pipeline/run.mjs` 顶部的 `ROUTES` / `MODEL_IDENTITY`。

## License

MIT，见 [LICENSE](LICENSE)。
