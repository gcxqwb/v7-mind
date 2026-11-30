# v7-mind · v7 心智

A **deterministic** session "nervous system" for DeepSeek Harness. It folds the raw facts of a session
(tool calls → names, tool results → pass/fail) into a tiny numeric engine, and injects **at most one
short reminder** back into the prompt — no reflection loops, no extra LLM calls.

DeepSeek Harness 的**确定性**会话「自律神经」：把会话事实（工具调用→名字、工具结果→成败）折叠进一个小数值引擎，
最多往提示词里回注**一句短提醒**——没有反思循环、没有额外 LLM 调用。

## What it does · 它做什么

| 能力 | 一句话 |
| --- | --- |
| **坑提醒** | 反复失败的工具收敛成一句「先 glob 再 read」，去重、有冷却，不做背景音 |
| **软路由** | 记下「上次失败后换哪个工具成功过」，失败时附进提醒 |
| **证据门控的复核** | 低置信 / 工具失败（硬证据）才派子代理复核，默认关、有预算封顶 |
| **数字声明对账** | 回答里「工具输出中找不到出处的数字」→ 提醒先核实（0 LLM、<1ms） |
| **对话者姿态** | 只按可观测行为推断（不耐烦/困惑），低置信不输出，只调表达不评价人 |
| **语气** | 把引擎的情绪读数翻译成「怎么说」，顺境沉默、只在变化时开口 |

核心判断交给 **v7-engine**（Python MCP 服务）；引擎没装或调用失败时自动退回内置 JS 内核，功能不中断。

## Install · 安装

```bash
# 本插件（host 侧）
# 装进 DSH 的 bundle / profile（或通过插件市场一键安装）

# 可选但推荐：v7-engine（Python MCP 服务），提供完整判断引擎
# 未装时 v7-mind 自动退回本地 JS 内核（只保留坑提醒，缺软路由/声明对账引擎侧判断）
```

装好后在会话里 `/v7` 看状态、`/v7 note <工具> <对策>` 手写跨会话对策、`/v7 reset` 重置。

## Why deterministic · 为什么不调 LLM

反思、多 agent 投票这类「LLM 反思」路径：贵、慢、黑盒，而且**判断本身不可证伪**。
v7 只做两件能证伪的事：

1. **工具失败 / 没失败** —— 运行时事实，可复现；
2. **回答里的数字有没有出处** —— 正则对账，可复现。

LLM 只被允许在「硬证据成立」时出场（复核一个正在失败的工具），而且它的结论要等**锚点接纳**（真的修好了）
才会沉淀成跨会话技能。**LLM 提建议，引擎用硬证据验，验过才沉淀。**

## Config · 可调项

全部在 `cordis.patch.yml`，节选：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `guard` | `true` | 完全相同且刚失败的调用直接拦下（唯一会**改行为**的写通道） |
| `delegate` | `false` | 证据门控复核开关（每个孩子都是一次完整模型调用，默认关） |
| `delegateBudget` | `3` | 每会话最多派几次复核 |
| `repeatTurns` | `3` | 同一句提醒最多每隔几回合再注入一次 |
| `style` / `partner` | `true` | 语气 / 对话者姿态开关 |

完整说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## Known limits · 已知限制

- 不 import 任何 harness 包或 zod（`Config` 未声明 schema，配置做防御式读取）。
- 不新增事件类型、不做硬路由、不产生额外 LLM 调用（无「自动反思」回合）。
- 判断只覆盖「工具成败 + 声明出处」；不判事实真值（那是 LLM 的活，不是引擎的活）。

## Tests · 测试

```bash
npm test   # kernel + partner + claimscan + smoke 四套，全绿
```

License: MIT
