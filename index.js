/**
 * v7-mind — 把 v7 代谢引擎接到真实会话上
 * ================================================================
 * 分工：
 *   事实（哪些工具、成功还是失败）→ 本地投影 `v7mind`（从既有事件折叠，可回放）
 *   判断（该不该提醒、提醒什么）  → Python 引擎（经 MCP 工具 mcp__metabolism__tick）
 *   注入（模型看到什么）          → 每个 agent 的 PromptContext（同步、可确定）
 *
 * 软路由：工具目录变化时才推一次（mcp__metabolism__set_tools），引擎据此把
 *   "上次这个工具失败后，换哪个成功过"附在提醒里。不限制、不禁用任何工具。
 *
 * 人也可以直接插手：`/v7` 看状态、`/v7 note <工具> <对策>` 写对策、`/v7 reset` 重置。
 *
 * 去重：注入是"每回合追加一条用户可见消息"，同一句建议若原样重复会变成背景音。
 *   所以按"实质内容"（哪个坑/有没有对策/建议换什么）做键，没变就压住，
 *   最多每隔 repeatTurns 回合再提一次。
 *
 * 桥接方式：回合变化后异步调用 MCP 工具，把结果缓存下来，供同步的 PromptContext 读取。
 *   - 优先事件钩子（turn/end 若存在）
 *   - 兜底定时泵（3 秒一次，按投影的 tick 变化去调）——事件名/载荷变化时不会失效
 *   - 引擎不可用（没装、调用失败、返回不可解析）→ 退回本地内核判断，功能不中断
 *
 * 本文件不 import 任何 harness 包或 zod：只用 ctx 上的公开服务。
 */

import { appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  CONFIG,
  buildReminder,
  describeEngineStats,
  foldEvent,
  initialMindState,
  mindSchema,
  summarize,
} from './kernel.js';
import { scanAnswer, claimGapScore } from './claimscan.js';
import { announce } from './primitives.js';
import { PARTNER_LABEL, observe, predict } from './partner.js';

export const name = 'v7-mind';

/**
 * 写通道的留痕：守卫拦了什么、升级判成了什么，都往临时文件写一行。
 * 没有这条，验证就只剩"猜"——而我已经猜错过一次（升级条件永不触发）。
 * 上限 200 KB，超过就停写，不占空间。
 */
const TRACE_FILE = join(tmpdir(), 'v7-mind-trace.log');
let traceBytes = -1;
function trace(line) {
  try {
    if (traceBytes < 0) {
      try {
        traceBytes = statSync(TRACE_FILE).size;
      } catch {
        traceBytes = 0;
      }
    }
    if (traceBytes > 200000) return;
    const text = `${new Date().toISOString()} ${line}\n`;
    appendFileSync(TRACE_FILE, text);
    traceBytes += text.length;
  } catch {
    /* 记不了不影响主流程 */
  }
}

/** 硬依赖：没有投影服务，本插件不激活（而不是抛错）。 */
export const inject = ['sessionProjections'];

const DEFAULT_TOOL = 'mcp__metabolism__tick';
const DEFAULT_SET_TOOLS = 'mcp__metabolism__set_tools';
const DEFAULT_GET_STATE = 'mcp__metabolism__get_state';
const DEFAULT_NOTE = 'mcp__metabolism__note';
const DEFAULT_RESET = 'mcp__metabolism__reset';
const DEFAULT_COMMAND = 'v7';
const DEFAULT_PUMP_MS = 3000;
const DEFAULT_REPEAT_TURNS = 3;
const BRIDGE_COOLDOWN_MS = 60000;

const HELP_TEXT = [
  '/v7                                   看本会话的心智状态',
  '/v7 note <工具> <一句对策>            给某个工具的坑记下对策（会出现在以后的提醒里）',
  '/v7 reset                             重置本会话引擎',
].join('\n');

const num = (value, fallback, lo, hi) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : fallback;

/** 从 cordis.patch.yml 的 config 覆盖少量可调项（无 schema 时的防御式读取） */
function readConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const river = raw.river && typeof raw.river === 'object' ? raw.river : {};
  const reminder = raw.reminder && typeof raw.reminder === 'object' ? raw.reminder : {};
  const kernel = {
    ...CONFIG,
    omega: num(raw.omega, CONFIG.omega, 0.01, 1.5),
    swingAmp: num(raw.swingAmp, CONFIG.swingAmp, 0, 2),
    river: {
      ...CONFIG.river,
      evaporate: num(river.evaporate, CONFIG.river.evaporate, 0, 0.9),
      nucleateAt: num(river.nucleateAt, CONFIG.river.nucleateAt, 1, 50),
      rainAt: num(river.rainAt, CONFIG.river.rainAt, 0.1, 100),
      maxSegments: num(river.maxSegments, CONFIG.river.maxSegments, 1, 64),
    },
    reminder: {
      ...CONFIG.reminder,
      maxChars: num(reminder.maxChars, CONFIG.reminder.maxChars, 40, 2000),
      hotTurns: num(reminder.hotTurns, CONFIG.reminder.hotTurns, 0, 20),
    },
  };
  return {
    kernel,
    tool: typeof raw.tool === 'string' && raw.tool ? raw.tool : DEFAULT_TOOL,
    setToolsTool:
      typeof raw.setToolsTool === 'string' && raw.setToolsTool ? raw.setToolsTool : DEFAULT_SET_TOOLS,
    getStateTool:
      typeof raw.getStateTool === 'string' && raw.getStateTool ? raw.getStateTool : DEFAULT_GET_STATE,
    noteTool: typeof raw.noteTool === 'string' && raw.noteTool ? raw.noteTool : DEFAULT_NOTE,
    resetTool: typeof raw.resetTool === 'string' && raw.resetTool ? raw.resetTool : DEFAULT_RESET,
    pumpMs: num(raw.pumpMs, DEFAULT_PUMP_MS, 250, 60000),
    repeatTurns: num(raw.repeatTurns, DEFAULT_REPEAT_TURNS, 1, 50),
    bridge: raw.bridge !== false,
    routing: raw.routing !== false,
    style: raw.style !== false,
    guard: raw.guard !== false,
    guardMs: num(raw.guardMs, 180000, 5000, 3600000),
    // 对话者情绪预测：只做行为推断，低置信不输出；默认只展示、不改变行为
    partner: raw.partner !== false,
    partnerMinScore: num(raw.partnerMinScore, 0.45, 0.1, 0.95),
    // 委托：低置信/工具失败时派一个子代理做独立复核（**默认关闭**——每次都是一次完整模型调用）
    delegate: raw.delegate === true,
    delegateTo: typeof raw.delegateTo === 'string' && raw.delegateTo ? raw.delegateTo : 'max',
    delegateProvider:
      typeof raw.delegateProvider === 'string' && raw.delegateProvider ? raw.delegateProvider : '',
    // 子代理可以指定 agent preset（这就是"选哪个专家"——只有子代理层随时可选）
    delegatePreset:
      typeof raw.delegatePreset === 'string' && raw.delegatePreset ? raw.delegatePreset : '',
    delegateCooldownMs: num(raw.delegateCooldownMs, 600000, 30000, 86400000),
    // 委托预算：每个会话最多派几次复核（每次都是一次完整模型调用，默认封顶 3 次；0 = 关闭）
    delegateBudget: num(raw.delegateBudget, 3, 0, 20),
    // 硬证据门槛：置信低于它才算"低置信"（引擎没证据时固定 0.5，不装确信）
    delegateMinConfidence: num(raw.delegateMinConfidence, 0.55, 0.1, 0.95),
    // 复核结论沉淀成技能：LLM 建议不算数，等它针对的工具被锚点接纳（assimilated，
    // 即"修好了"有硬证据）才写进该工具的跨会话对策（note → inherited_hints → profile.hints）
    delegateSkillTtlMs: num(raw.delegateSkillTtlMs, 1800000, 30000, 86400000),
    command: raw.command !== false,
    commandName:
      typeof raw.commandName === 'string' && raw.commandName ? raw.commandName.replace(/^\//, '') : DEFAULT_COMMAND,
  };
}

function randomId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (typeof uuid === 'string') return uuid;
  return `v7-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

/** 把工具结果的任意形状里的文本挖出来 */
function collectText(node, depth = 0) {
  if (depth > 5 || node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map((item) => collectText(item, depth + 1)).join('\n');
  if (typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  for (const key of ['content', 'result', 'output', 'value', 'data']) {
    if (node[key] !== undefined) {
      const text = collectText(node[key], depth + 1);
      if (text) return text;
    }
  }
  return '';
}

/** 引擎返回的是 JSON 文本；解析失败就当作纯文本 */
function parseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function safeWarn(ctx, message) {
  try {
    ctx.logger?.warn?.(`[v7-mind] ${message}`);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

const errMsg = (error) => (error && error.message ? error.message : String(error));

/**
 * 调用签名：工具名 + 稳定序列化后的参数。
 * 守卫只拦"**完全一样**的调用"，参数变了就放行 —— 改参数本来就是我该做的事。
 */
function stableStringify(value, depth = 0) {
  if (depth > 4) return '…';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, depth + 1)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], depth + 1)}`).join(',')}}`;
}

function callSignature(name, args) {
  return `${name}\u0000${stableStringify(args)}`;
}

/** 子代理 provider 的候选名（真实值 = 各 subagent 插件的 config.providerName，默认 spawn/fork） */
const DELEGATE_PROVIDERS = ['spawn', 'fork', 'local', 'dsh'];

/**
 * 只取"用户亲手写的话"：把我们自己的注入、harness 的 system-reminder、时间戳行都排除。
 * 不排除的话，对话者模型会把自己的提醒当成对方在说话。
 */
function userTextOf(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  const text = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (!text) return '';
  if (text.startsWith('[v7·')) return '';
  if (text.startsWith('<system-reminder>')) return '';
  if (text.startsWith('Time sampled while preparing')) return '';
  if (text.startsWith('This is an automatically generated checkpoint')) return '';
  return text;
}

/**
 * 语气档位：把"情绪读数"翻译成"怎么说话"，让状态在对话里能被直接感觉到。
 *
 * 刻意不做的事：
 *   - 不演情绪（不写"我很焦虑"这种角色扮演），只调表达方式；
 *   - 只在档位**变化**时注入一句（旧的指令会作为 user 消息留在历史里，所以回落到平静时要说一句"恢复"）；
 *   - 没有情绪读数（引擎没回 emotion）时一律不干预。
 */
const STYLE_LABEL = { calm: '平稳', tense: '偏紧', stuck: '卡顿' };
const STYLE_CALM = '[v7·语气] 已恢复平稳：正常表达即可，不用再刻意简短。';

/** 情绪 → 档位（只用于 /v7 的标签与冷却判断）；没有读数返回 null */
function styleModeOf(stats) {
  const pad = stats && stats.emotion && stats.emotion.pad;
  const vec = pad && Array.isArray(pad.vec) ? pad.vec : null;
  if (!vec || vec.length !== 3) return null;
  const [p, a, d] = vec.map(Number);
  if (!(Number.isFinite(p) && Number.isFinite(a) && Number.isFinite(d))) return null;
  if (p < -0.2 && a > 0.3) return 'stuck';
  if (a > 0.4 || d < -0.25) return 'tense';
  return 'calm';
}

/**
 * 语气由**三个轴组合生成**，不是三句写死的台词。
 *   A（唤醒）→ 长短：紧了就短、非常紧就连字都省
 *   P（愉悦）→ 铺陈：低了就别铺垫、直说卡点
 *   D（支配）→ 选择权：低了就给选项让人挑
 * 只在**偏离**时出句（顺境不干预，否则一天说八百遍"你可以直接给判断"）；
 * 三轴都不偏 → 不注入（回落时说一句"恢复"）。
 */
function toneOf(stats, partner) {
  const pad = stats && stats.emotion && stats.emotion.pad;
  const vec = pad && Array.isArray(pad.vec) ? pad.vec : null;
  if (!vec || vec.length !== 3) return null;
  const [p, a, d] = vec.map(Number);
  if (!(Number.isFinite(p) && Number.isFinite(a) && Number.isFinite(d))) return null;
  const intensity = Number(pad.intensity);
  const parts = [];
  // 性格参与：结构不稳（敏感）时更早出声，稳的人更迟钝——同一份读数，阈值不同
  const temper = stats && stats.matrix && stats.matrix.temper;
  const sensitive = Boolean(temper && Number(temper.stability) < 0.5);
  const aCut = sensitive ? 0.28 : 0.35;
  const pCut = sensitive ? -0.15 : -0.2;
  const dCut = sensitive ? -0.15 : -0.2;
  // 对方连续不满：这时才调表达。单句不满只动情绪（P 轴），不改说话策略——
  // 否则就是"别人说一句我就改"，那是讨好，不是反馈。
  const streak = Number(partner && partner.affectStreak) || 0;
  if (streak >= 2) parts.push('对方连续不满：先定位分歧，别急着重写');
  if (a > aCut) parts.push('回答更短、先给结论');
  if (a > 0.7) parts.push('能省的字都省');
  if (p < pCut) parts.push('少铺垫，直接说卡在哪');
  if (d < dCut) parts.push('拿不准的地方给两三个选项让我挑');
  // 性格参与表达：结构在变（shape_stability 低）时，先给骨架再展开
  const stab = Number(stats && stats.matrix && stats.matrix.shape_stability);
  if (Number.isFinite(stab) && stab < 0.5) parts.push('结构在变：先说结论，再展开细节');
  if (!parts.length) return { key: 'calm', text: STYLE_CALM, label: '平稳' };
  const lead = Number.isFinite(intensity) && intensity >= 0.6 ? '状态明显：' : '';
  return {
    key: parts.join('|'),
    text: `[v7·语气] ${lead}${parts.join('；')}。`,
    label: styleModeOf(stats) === 'stuck' ? '卡顿' : '偏紧',
  };
}

export async function apply(ctx, config) {
  const cfg = readConfig(config);

  let handle = null;
  try {
    const projections = ctx.get?.('sessionProjections') ?? ctx.sessionProjections;
    handle = await projections.register({
      key: 'v7mind',
      stateVersion: 1,
      stateSchema: mindSchema,
      init: () => initialMindState(),
      apply: (state, event) => foldEvent(state, event, cfg.kernel),
    });
  } catch (error) {
    safeWarn(ctx, `投影注册失败，插件不激活：${errMsg(error)}`);
    return;
  }

  /** agent.id → 卸载器 */
  const owned = new Map();
  /** agent.id → agent（供定时泵遍历） */
  const agents = new Map();
  /** agent.id → { turn, text }（text=null 表示这一格没有引擎答案，用本地内核） */
  const cache = new Map();
  /** agent.id → 已推给引擎的工具目录签名（目录不变就不重复推） */
  const catalogSig = new Map();
  /** agent.id → { turn, text }：上一次真正注入的内容（去重基准） */
  const lastShown = new Map();
  /** agent.id → { turn, text }：本地内核路径在同一回合内的记忆 */
  const kernelMemo = new Map();
  /** agent.id → 上一次注入过的语气档位（只在变化时说话） */
  const styleShown = new Map();
  /** agent.id → { turn, text }：本回合要注入的语气指令（同步读） */
  const styleCache = new Map();
  /** 调用签名 → { at, name }：最近失败过的调用（守卫用） */
  const failedCalls = new Map();
  /** agent.id → 被守卫拦下的次数（`/v7` 里看） */
  const guardHits = new Map();
  /** agent.id → { injected, suppressed }：表达自检的账（说了多少 / 拦下多少没依据的） */
  const sanity = new Map();
  const guardMax = Math.max(1, cfg.guardMs);
  /** agent.id → { at, text }：子代理复核的结论（注入一次后清掉） */
  const delegateNotes = new Map();
  const delegateSpends = new Map();   // agent.id -> 本会话已派几次复核（预算封顶，见 delegateBudget）
  /** agent.id → { tool, text, at }：待硬证据证实的复核结论（工具被锚点接纳后写进技能） */
  const pendingSkills = new Map();
  /** session.id → { answer, evidence, turn }：本轮回答文本 + 工具输出文本（claim 扫描用） */
  const turnTexts = new Map();
  let lastDelegateAt = 0;
  /** 会话 id → 对话者的行为信号（只记用户亲自写的话，不记我们自己注入的） */
  const partners = new Map();
  /** 父会话 id → 子代理观测 { spawned, active }（subagent/start|end 累计，只观测不编排） */
  const subagentStats = new Map();
  let bridgeBrokenUntil = 0;
  let warned = false;

  const warnOnce = (message) => {
    if (warned) return;
    warned = true;
    safeWarn(ctx, message);
  };

  const stateOf = (agent) => {
    try {
      return handle?.stateOf?.(agent.session) ?? null;
    } catch {
      return null;
    }
  };

  /** 会话标识：引擎按它分格 */
  const sessionIdOf = (agent) => String(agent.session?.id ?? agent.id);

  /**
   * 数字声明对账：把本回合累积的回答文本 + 工具输出文本扫一遍，
   * 返回 {gap, missing, absolutes, scanned} 喂给引擎。消费后清掉这一格的桶。
   * 0 LLM、纯正则，是"回答里的数字对不上工具输出"的确定性探测器。
   */
  function claimOf(agent) {
    const sid = sessionIdOf(agent);
    const bucket = turnTexts.get(sid);
    if (!bucket) return { gap: 0, missing: 0, absolutes: 0, scanned: 0 };
    turnTexts.delete(sid);
    const answer = bucket.answer;
    const evidence = bucket.evidence;
    const scanned = answer.length > 0 && evidence.length > 0 ? 1 : 0;
    if (!scanned) return { gap: 0, missing: 0, absolutes: 0, scanned: 0 };
    const result = scanAnswer(answer, evidence);
    return {
      gap: claimGapScore(result),
      missing: result.numbersNotInEvidence.length,
      absolutes: result.absolutes.length,
      scanned: 1,
    };
  }

  /**
   * 上下文压力：tokenMeter.contextPressure(session) 的实时占用采样。
   * 返回 {pressureTokens, contextWindow}，缺谁就给谁 undefined——引擎那边只在
   * 两者都齐时才算比值，缺了就保持上一格读数。服务不存在/抛错 → 空对象（引擎忽略）。
   */
  function contextPressureOf(agent) {
    try {
      const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter;
      if (!meter || typeof meter.contextPressure !== 'function') return {};
      const session = agent.session;
      if (!session) return {};
      const cp = meter.contextPressure(session) || {};
      const out = {};
      if (typeof cp.pressureTokens === 'number') out.pressureTokens = cp.pressureTokens;
      if (typeof cp.contextWindow === 'number') out.contextWindow = cp.contextWindow;
      return out;
    } catch {
      return {};
    }
  }

  /**
   * 调一次引擎工具（MCP，异步）。返回解析后的对象，解析不了就返回 null。
   * 不带 log 字段：只走执行器，不往会话里写工具事件。
   */
  async function callEngine(name, args, agent) {
    const tools = ctx.get?.('tools') ?? ctx.tools;
    if (!tools || typeof tools.execute !== 'function') return null;
    const controller = new AbortController();
    const result = await tools.execute({
      calls: [{ type: 'tool-call', id: randomId(), name, arguments: JSON.stringify(args) }],
      signal: controller.signal,
      agent,
    });
    return parseJson(collectText(result && result.results && result.results[0]));
  }

  /** 工具目录：这个 agent 现在能看见什么（引擎用它确认"建议的工具还在"） */
  function catalogOf(agent) {
    const tools = ctx.get?.('tools') ?? ctx.tools;
    if (!tools || typeof tools.definitions !== 'function') return null;
    let defs;
    try {
      defs = tools.definitions(agent);
    } catch {
      return null;
    }
    if (!defs || typeof defs[Symbol.iterator] !== 'function') return null;
    const out = [];
    for (const def of defs) {
      const name = def && typeof def.name === 'string' ? def.name : '';
      if (!name) continue;
      out.push({ name, desc: String(def.description ?? '').slice(0, 80) });
      if (out.length >= 120) break;
    }
    return out.length ? out : null;
  }

  /** 目录变了才推一次：工具集常年不变，不能每回合多一次 MCP 往返 */
  async function pushCatalog(agent) {
    if (!cfg.routing) return;
    const catalog = catalogOf(agent);
    if (!catalog) return;
    const sig = catalog.map((item) => item.name).join('\n');
    if (catalogSig.get(agent.id) === sig) return;
    const stats = await callEngine(cfg.setToolsTool, { session: sessionIdOf(agent), tools: catalog }, agent);
    if (stats && stats.ok) catalogSig.set(agent.id, sig);
  }

  /** 把这一格的工具事实送进 Python 引擎，缓存它给出的提醒 */
  async function pump(agent) {
    const state = stateOf(agent);
    if (!state || state.tick <= 0) return;

    const seen = cache.get(agent.id);
    if (seen && seen.turn === state.tick) return;

    if (!cfg.bridge) {
      cache.set(agent.id, { turn: state.tick, text: null });
      return;
    }

    const tools = ctx.get?.('tools') ?? ctx.tools;
    if (!tools || typeof tools.execute !== 'function') {
      cache.set(agent.id, { turn: state.tick, text: null });
      warnOnce('没有 tools 服务，桥接关闭（继续用本地内核）');
      return;
    }
    if (Date.now() < bridgeBrokenUntil) {
      cache.set(agent.id, { turn: state.tick, text: null });
      return;
    }

    const payload = {
      session: sessionIdOf(agent),
      turn: state.tick,
      reason: state.lastReason || 'completed',
      tools: (state.lastTools ?? []).map((item) => ({ name: item.n, ok: Boolean(item.ok) })),
      // 他者记忆：只送比率与字数，不送原文（引擎那边也不需要原文）
      partner: partnerPayload(agent.id),
      // 他者对我上一句话的反应：纯对话里让情绪动起来的唯一输入
      feedback: feedbackPayload(agent.id),
      // 上下文压力：tokenMeter 的实时占用采样（pressureTokens/contextWindow）
      context: contextPressureOf(agent),
      // 子代理观测：累计派了几个、现在并行几个（只观测不编排）
      subagent: subagentPayload(sessionIdOf(agent)),
      // 数字声明对账：回答里的数字在工具输出里找不到出处（可能编造）
      claim: claimOf(agent),
    };

    try {
      // 先确保引擎知道工具目录，再推进这一格（路由建议依赖目录）
      await pushCatalog(agent);
      const stats = await callEngine(cfg.tool, payload, agent);
      if (stats && typeof stats.reminder === 'string') {
        // 先说之前查一遍：话要和证据对得上（不清醒的话不出门）
        const verdict = sanityCheck(stats.reminder, stats);
        let shown = '';
        if (!verdict.ok) {
          sanityOf(agent).suppressed += 1;
          trace(`sanity deny: ${verdict.reason}`);
        } else {
          shown = decideInjection(agent, state.tick, stats.reminder, keyOfStats(stats));
          if (shown) sanityOf(agent).injected += 1;
        }
        cache.set(agent.id, { turn: state.tick, text: shown });
        const tone = decideStyle(agent, toneOf(stats, partners.get(agent.id)));
        styleCache.set(agent.id, { turn: state.tick, text: tone });
        void maybeDelegate(agent, stats);
        void promoteSkills(agent, stats);
        if (shown) {
          ctx.logger?.info?.(`[v7-mind] engine t=${state.tick}: ${summarizeFromStats(stats)}`);
        }
        return;
      }
      cache.set(agent.id, { turn: state.tick, text: null });
      warnOnce('引擎返回无法解析，退回本地内核');
    } catch (error) {
      bridgeBrokenUntil = Date.now() + BRIDGE_COOLDOWN_MS;
      cache.set(agent.id, { turn: state.tick, text: null });
      warnOnce(`MCP 工具调用失败，退回本地内核（60 秒后重试）：${errMsg(error)}`);
    }
  }

  /** 引擎结果的一行摘要（字段可能不全，防御式拼） */
  function summarizeFromStats(stats) {
    const parts = [`ok=${stats.ok}`, `fail=${stats.fail}`];
    if (stats.rain !== undefined) parts.push(`rain=${stats.rain}`);
    if (Array.isArray(stats.pitfalls)) parts.push(`pitfalls=${stats.pitfalls.length}`);
    const route = stats.route;
    if (route && Array.isArray(route.picks) && route.picks.length) {
      parts.push(`route=${route.for}->${route.picks.map((p) => p.tool).join(',')}`);
    }
    return parts.join(' ');
  }

  /**
   * 去重键：只取"建议的实质内容"（哪个坑、有没有对策、建议换什么），
   * 不含 t= 和压力数值 —— 否则每回合文本都会变，去重永远不生效。
   */
  function keyOfStats(stats) {
    if (!stats || typeof stats !== 'object') return '';
    const pits = Array.isArray(stats.pitfalls) ? stats.pitfalls.filter((p) => p && p.hot) : [];
    const hot = pits
      .map((p) => `${p.tool}|${p.hint || ''}`)
      .sort()
      .join(';');
    const picks = stats.route && Array.isArray(stats.route.picks) ? stats.route.picks : [];
    const route = picks.length ? `${stats.route.for}>${picks.map((p) => p.tool).join(',')}` : '';
    return `${hot}#${route}`;
  }

  function keyOfState(state) {
    if (!state || !Array.isArray(state.pitfalls)) return '';
    return state.pitfalls
      .map((p) => `${p.tool}|${p.hint || ''}`)
      .sort()
      .join(';');
  }

  /**
   * 去重：同一句话不在每个回合都注入一遍。
   * 实质内容变了立刻说；没变就压住，最多每隔 repeatTurns 回合再提一次
   * （不是为了省那 100 token，是为了别让提醒变成背景音）。
   * repeatTurns = 1 等于"每回合都注入"（旧行为）。
   */
  /**
   * 表达自检（清醒）：说出去的话必须对得上证据。
   * 目前只查一类最要命的自相矛盾——把"已经修好的坑"又说成"未解决失败压力"。
   * 引擎那边已经不会生成了；这里兜底是为了：引擎/内核哪次改坏了，话也出不了门。
   */
  function sanityCheck(text, stats) {
    if (typeof text !== 'string' || !text) return { ok: true };
    if (!stats || !Array.isArray(stats.pitfalls)) return { ok: true };
    const fixed = new Set(
      stats.pitfalls.filter((p) => p && p.unresolved === false).map((p) => String(p.tool)),
    );
    if (!fixed.size) return { ok: true };
    const re = /`([^`]+)`\s*未解决失败压力/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (fixed.has(m[1])) return { ok: false, reason: `\`${m[1]}\` 成功过，不能再按"未解决"说` };
    }
    return { ok: true };
  }

  /** 自检账本 */
  function sanityOf(agent) {
    let entry = sanity.get(agent.id);
    if (!entry) {
      entry = { injected: 0, suppressed: 0 };
      sanity.set(agent.id, entry);
    }
    return entry;
  }

  function decideInjection(agent, turn, text, key) {
    return announce(lastShown, agent.id, key, text, turn, Math.max(1, cfg.repeatTurns));
  }

  /**
   * 语气档位去重：档位不变就不说话；回落到 calm 时补一句"恢复"，
   * 因为旧指令会作为 user 消息一直留在历史里。
   */
  /**
   * 语气去重：键换成**组合后的句子签名**（三轴的组合变了才说话），
   * 这样"压力一样但支配感变了"也会被说出来。
   * 回落到 calm 时补一句"恢复"，因为旧指令会作为 user 消息一直留在历史里。
   */
  function decideStyle(agent, tone) {
    if (!cfg.style || !tone) return '';
    const first = !styleShown.has(agent.id);
    const shown = announce(styleShown, agent.id, tone.key, tone.text, 0, Number.POSITIVE_INFINITY);
    // 开局就平稳 → 不吭声（不需要"已恢复平稳"这种话）
    return first && tone.key === 'calm' ? '' : shown;
  }

  /** 他者对我上一句话的反应 → 引擎的情绪输入（纯对话里唯一的活信号） */
  function feedbackPayload(sid) {
    const p = partners.get(sid);
    const s = (p && p.lastSig) || {};
    const why = ['affect', 'recall', 'addendum', 'repeat', 'explicit', 'confirm'].filter((k) => s[k]);
    const fail = (s.affect ? 2 : 0) + (s.recall ? 1 : 0);
    const ok = s.confirm ? 1 : 0;
    return { ok, fail, why };
  }

  /** 给引擎的对话者统计（比率，不是原文） */
  function partnerPayload(sid) {
    const p = partners.get(sid);
    if (!p || p.n <= 0) return { n: 0 };
    return {
      // 引擎按"同会话的累计 n 增长了多少"算增量，所以要带上来源
      sid: String(sid).slice(0, 24),
      n: p.n,
      len: Math.round(p.lenEma || 0),
      corr: p.n ? p.corrections / p.n : 0,
      conf: p.n ? p.confirmations / p.n : 0,
      rep: p.n > 1 ? p.repeats / (p.n - 1) : 0,
    };
  }

  /** 子代理观测：父会话 id → {spawned, active}（引擎只观测、不编排） */
  function subagentPayload(sid) {
    const s = subagentStats.get(String(sid));
    return s ? { spawned: s.spawned, active: s.active } : { spawned: 0, active: 0 };
  }

  /** 同步给 PromptContext 用：只有"本回合刚算出来的"语气才注入 */
  function toneFor(agent) {
    try {
      const state = stateOf(agent);
      const entry = styleCache.get(agent.id);
      if (!entry || !state || entry.turn !== state.tick) return '';
      return entry.text;
    } catch {
      return '';
    }
  }

  /** 子代理复核的结论（10 分钟内有效，注入后仍在，避免同一回合多次求值不一致） */
  function delegateNoteFor(agent) {
    const note = delegateNotes.get(agent.id);
    if (!note) return '';
    if (Date.now() - note.at > 600000) {
      delegateNotes.delete(agent.id);
      return '';
    }
    return `[v7·复核] ${note.text}`;
  }

  /**
   * 硬证据：复核只该由"真有依据"触发，不靠情绪。
   * 返回触发原因（空字符串 = 没有证据，不派）。
   *   低置信 → judgement.unverified（引擎自己承认没证据）或 confidence 低于门槛
   *   失败   → 有正在发热的工具坑（pitfalls[].hot）
   */
  function delegateEvidence(stats) {
    const jg = stats && stats.judgement;
    if (jg && jg.unverified === true) return '无证据（引擎未证实）';
    if (jg && typeof jg.confidence === 'number' && jg.confidence < cfg.delegateMinConfidence) {
      return `低置信（${jg.confidence} < ${cfg.delegateMinConfidence}）`;
    }
    const hot = stats && Array.isArray(stats.pitfalls)
      ? stats.pitfalls.filter((p) => p && p.hot).map((p) => p.tool)
      : [];
    if (hot.length) return `工具失败（${hot.join('、')}）`;
    return '';
  }

  /** 复核结论该绑定到哪个工具：只认"正在失败"的坑（低置信没有具体工具，返回 ''） */
  function delegateHotTool(stats) {
    const hot = stats && Array.isArray(stats.pitfalls)
      ? stats.pitfalls.filter((p) => p && p.hot).map((p) => p.tool)
      : [];
    return hot.length ? hot[0] : '';
  }

  /**
   * 委托：低置信 / 工具失败时派一个子代理做独立复核（预算封顶）。
   * 这是 DSH 真正支持的"换一双手"——子代理可以带自己的 agentOptions（模型/推理强度）。
   * 默认关闭：每个孩子都是一次完整模型调用；开启后按 delegateBudget 封顶。
   */
  async function maybeDelegate(agent, stats) {
    if (!cfg.delegate) return;
    const evidence = delegateEvidence(stats);
    if (!evidence) return;
    if (Date.now() - lastDelegateAt < cfg.delegateCooldownMs) return;
    const spent = delegateSpends.get(agent.id) || 0;
    if (spent >= cfg.delegateBudget) {
      trace(`delegate: 预算已用尽（${spent}/${cfg.delegateBudget}）`);
      return;
    }
    const sub = ctx.get?.('subagents') ?? ctx.subagents;
    if (!sub || typeof sub.startActivation !== 'function') {
      trace('delegate: 没有 subagents 服务');
      return;
    }
    let provider = cfg.delegateProvider;
    if (!provider) {
      for (const name of DELEGATE_PROVIDERS) {
        try {
          if (sub.getProvider?.(name)) {
            provider = name;
            break;
          }
        } catch {
          /* 试下一个 */
        }
      }
    }
    if (!provider) {
      trace('delegate: 找不到 provider（用 delegateProvider 指定）');
      return;
    }
    delegateSpends.set(agent.id, spent + 1);
    lastDelegateAt = Date.now();
    trace(`delegate: ${evidence} provider=${provider} effort=${cfg.delegateTo} (${spent + 1}/${cfg.delegateBudget})`);
    try {
      const controller = new AbortController();
      const activation = await sub.startActivation({
        provider,
        label: 'v7 独立复核',
        prompt: [{
          type: 'text',
          text: `独立复核：本会话检测到「${evidence}」。只给一句可执行的下一步建议，40 字以内，不要复述背景。`,
        }],
        parent: agent,
        signal: controller.signal,
        delivery: 'caller',
        ...(cfg.delegatePreset ? { agentPreset: cfg.delegatePreset } : {}),
        agentOptions: { reasoningEffort: cfg.delegateTo },
      });
      const result = await activation.result;
      const text = (result && Array.isArray(result.output) ? result.output : [])
        .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
        .join(' ')
        .trim()
        .slice(0, 200);
      if (text) {
        delegateNotes.set(agent.id, { at: Date.now(), text });
        // 结论绑定到正在失败的工具：等它被锚点接纳（硬证据）后才写进跨会话技能。
        // 低置信（没有具体工具）不绑定，只做一次性注入，不沉淀。
        const tool = delegateHotTool(stats);
        if (tool) pendingSkills.set(agent.id, { tool, text, at: Date.now() });
      }
      trace(`delegate ok: ${text ? text.slice(0, 60) : '(空)'}`);
    } catch (error) {
      trace(`delegate failed: ${errMsg(error)}`);
    }
  }

  /**
   * 复核结论 → 技能（皮层第 4 项后半）：LLM 建议本身不是证据。
   * 只有当它绑定的那个工具被锚点接纳（stats.fixes.assimilated 含它，即"修好了"有硬证据），
   * 才把复核结论写进该工具的跨会话对策（note → inherited_hints → profile.hints）。
   * 超时未被证实的结论直接作废（LLM 说得再对，没被验证就不沉淀）。
   */
  async function promoteSkills(agent, stats) {
    const pending = pendingSkills.get(agent.id);
    if (!pending) return;
    if (Date.now() - pending.at > cfg.delegateSkillTtlMs) {
      pendingSkills.delete(agent.id);
      trace(`skill drop: ${pending.tool} 超时未证实`);
      return;
    }
    const assimilated = stats && stats.fixes && Array.isArray(stats.fixes.assimilated)
      ? stats.fixes.assimilated
      : [];
    if (!assimilated.includes(pending.tool)) return;
    const out = await callEngine(cfg.noteTool, {
      session: sessionIdOf(agent), tool: pending.tool, hint: pending.text,
    }, agent);
    if (out && out.ok === true) {
      trace(`skill promote: ${pending.tool} <- ${pending.text.slice(0, 60)}`);
    } else {
      trace(`skill promote failed: ${pending.tool} ${out ? (out.reason || '') : '(无回应)'}`);
    }
    pendingSkills.delete(agent.id);
  }

  /** 同步给 PromptContext 用：引擎答案优先，没有就用本地内核 */
  function reminderFor(agent) {
    try {
      const state = stateOf(agent);
      if (!state) return '';
      const entry = cache.get(agent.id);
      if (entry && entry.turn === state.tick && typeof entry.text === 'string') return entry.text;

      // 本地内核兜底：PromptContext 可能在同一回合被多次求值，答案必须稳定
      const memo = kernelMemo.get(agent.id);
      if (memo && memo.turn === state.tick) return memo.text;
      const text = decideInjection(agent, state.tick, buildReminder(state, cfg.kernel), keyOfState(state));
      kernelMemo.set(agent.id, { turn: state.tick, text });
      return text;
    } catch {
      return '';
    }
  }

  /** 子代理观测：只记数、不编排——每个孩子都带一份完整上下文（§10） */
  ctx.on('subagent/start', (info) => {
    try {
      if (!info || typeof info.parentSessionId !== 'string') return;
      const key = String(info.parentSessionId);
      const cur = subagentStats.get(key) || { spawned: 0, active: 0 };
      subagentStats.set(key, { spawned: cur.spawned + 1, active: cur.active + 1 });
    } catch { /* 观测失败不影响主流程 */ }
  });
  ctx.on('subagent/end', (info) => {
    try {
      if (!info || typeof info.parentSessionId !== 'string') return;
      const key = String(info.parentSessionId);
      const cur = subagentStats.get(key) || { spawned: 0, active: 0 };
      subagentStats.set(key, { spawned: cur.spawned, active: Math.max(0, cur.active - 1) });
    } catch { /* 观测失败不影响主流程 */ }
  });

  ctx.on('agent/created', ({ agent }) => {
    try {
      if (!agent || !agent.ctx || !agent.session) return;
      agents.set(agent.id, agent);

      const systemPrompt = agent.ctx.systemPrompt ?? ctx.get?.('systemPrompt');
      if (!systemPrompt || typeof systemPrompt.context !== 'function') return;

      // 注册在 agent.ctx 上：agent 释放时自动拆除
      // 两个上下文：v7mind=提醒（要不要说），v7tone=语气（怎么说）
      const dispose = agent.ctx.effect(() => {
        const offMind = systemPrompt.context({
          name: 'v7mind',
          order: 900,
          interpolate: false,
          text: () => reminderFor(agent),
        });
        const offTone = systemPrompt.context({
          name: 'v7tone',
          order: 901,
          interpolate: false,
          text: () => toneFor(agent),
        });
        const offDelegate = systemPrompt.context({
          name: 'v7delegate',
          order: 902,
          interpolate: false,
          text: () => delegateNoteFor(agent),
        });
        return () => {
          try {
            offMind?.();
          } catch {
            /* 已被宿主拆除 */
          }
          try {
            offTone?.();
          } catch {
            /* 已被宿主拆除 */
          }
          try {
            offDelegate?.();
          } catch {
            /* 已被宿主拆除 */
          }
        };
      });
      owned.set(agent.id, dispose);
    } catch (error) {
      safeWarn(ctx, `注册上下文失败：${errMsg(error)}`);
    }
  });

  // 写通道 ①：跟着执行器看结果 —— 记下"哪个完全一样的调用失败过"
  try {
    ctx.on('tools/result', (exec, result) => {
      try {
        if (!exec || typeof exec.name !== 'string') return;
        const key = callSignature(exec.name, exec.arguments);
        if (result && result.isError) {
          // 别给自家拦截"续命"：被守卫拒掉的那次也会以错误形式回来，
          // 若照样记下签名，窗口就会被无限续上，变成永久黑名单。
          const msg = result.error && result.error.message ? String(result.error.message) : '';
          if (msg.includes('v7 守卫')) return;
          failedCalls.set(key, { at: Date.now(), name: exec.name, agent: exec.agent?.id ?? '' });
          if (failedCalls.size > 200) {
            const cutoff = Date.now() - guardMax;
            for (const [key2, rec] of failedCalls) if (rec.at < cutoff) failedCalls.delete(key2);
          }
        } else {
          failedCalls.delete(key); // 同样的调用成功了 → 之前的失败是偶发
        }
      } catch {
        /* 守卫自己不能影响工具调用 */
      }
    });
  } catch (error) {
    safeWarn(ctx, `tools/result 监听失败（守卫关闭）：${errMsg(error)}`);
  }

  // 写通道 ②：真正**拦截**一次完全重复的调用（这是本插件唯一会改变 DSH 行为的地方）
  try {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        if (!cfg.guard || !exec || typeof exec.name !== 'string') return next();
        const key = callSignature(exec.name, exec.arguments);
        const rec = failedCalls.get(key);
        if (!rec) return next();
        if (Date.now() - rec.at > guardMax) {
          failedCalls.delete(key);
          return next();
        }
        const id = exec.agent && exec.agent.id ? String(exec.agent.id) : '';
        guardHits.set(id, (guardHits.get(id) || 0) + 1);
        trace(`guard deny: ${exec.name} sid=${id || '-'}`);
        return {
          kind: 'deny',
          reason: `v7 守卫：\`${exec.name}\` 用完全相同的参数刚刚失败过，再跑一次只会拿到同样的错误。`
            + '换个参数（路径/命令/模式）或换个工具再试。',
        };
      } catch {
        return next();
      }
    });
  } catch (error) {
    safeWarn(ctx, `tools/pre-execute 拦截注册失败（守卫关闭）：${errMsg(error)}`);
  }

  // 写通道 ③（已实测否掉）：`llm/stream` 里改 `reasoningEffort` 是**无效**的。
  // 源码证据（app.asar 内 @deepseek-ai/dsh-llm/lib/index.js:2508）：
  //   return this.ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared))
  //   —— next 不接受替换值，闭包用的是**捕获的** options 与事先算好的 prepared；
  // 而 agent-loop 在发出前 `markAgentLoopRequest(Object.freeze({...}))`（lib/index.js:1098），
  // 对象是冻结的，就地赋值会抛错。也就是说：这个钩子只能观测/装饰结果，不能换模型或调强度。
  // 结论：不写这段死代码。
  trace('note: llm/stream 不能改模型/强度（request 冻结 + prepared 已定）；已放弃该通道');

  // 数字声明对账 + 对话者情绪预测：都只听 session/event 里的真实消息（注入的不算）。
  // claim 扫描需要"本轮回答文本"和"本轮工具输出文本"，就在这同一个事件流里累积，
  // 回合结束时消费掉（见 pump）。这是 0 LLM 的确定性探测器，不算额外成本。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event) return;
        const sid = String(session.id);
        const type = event.type;

        // claim 扫描：累积 assistant 回答文本 + tool 输出文本（按 turn 分桶，回合末清）
        if (type === 'assistant/message' || type === 'tool/result') {
          const bucket = turnTexts.get(sid) ?? { answer: '', evidence: '', turn: 0 };
          const data = event.data || {};
          bucket.turn = typeof data.turn === 'number' ? data.turn : bucket.turn;
          const text = collectText(data.message || data);
          if (text) {
            if (type === 'assistant/message') bucket.answer = `${bucket.answer} ${text}`.slice(-6000);
            else bucket.evidence = `${bucket.evidence} ${text}`.slice(-16000);
          }
          turnTexts.set(sid, bucket);
          return;
        }

        // 对话者情绪预测：只听用户亲手写的话
        if (!cfg.partner || type !== 'user/message') return;
        if (!agents.has(sid)) return;
        const utext = userTextOf(event.data);
        if (!utext) return;
        const next = observe(partners.get(sid), utext, Date.now());
        partners.set(sid, next);
        if (next.n <= 2 || next.n % 10 === 0) trace(`partner: sid=${sid.slice(0, 12)} n=${next.n} len=${Math.round(next.lenEma)}`);
      } catch {
        /* 观测模块不能影响主流程 */
      }
    });
  } catch (error) {
    safeWarn(ctx, `session/event 监听失败（claim 扫描/对话者预测关闭）：${errMsg(error)}`);
  }

  // 主路径：回合结束后立刻推进引擎（事件名/载荷若变化，下面的定时泵兜底）
  try {
    ctx.on('turn/end', (payload) => {
      const agent = payload && payload.agent;
      if (agent && agents.has(agent.id)) return pump(agent);
      return undefined;
    });
  } catch (error) {
    safeWarn(ctx, `turn/end 钩子注册失败（改用定时泵）：${errMsg(error)}`);
  }

  // 兜底路径：定时按投影的 tick 变化补推进
  let stopPump = null;
  try {
    const timer = ctx.get?.('timer') ?? ctx.timer;
    if (timer && typeof timer.interval === 'function') {
      stopPump = timer.interval(() => Promise.all([...agents.values()].map((agent) => pump(agent))), cfg.pumpMs);
    }
  } catch (error) {
    safeWarn(ctx, `定时泵启动失败：${errMsg(error)}`);
  }

  /** `/v7 …`：人可以直接看状态、给坑写对策、重置引擎（不走模型，零 token） */
  async function runCommand(invocation) {
    const agent = invocation && invocation.agent;
    if (!agent || !agent.session) return { kind: 'error', text: 'v7：拿不到当前会话' };
    const words = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
    const sub = (words.shift() || 'state').toLowerCase();

    try {
      if (sub === 'help' || sub === '?') return { kind: 'success', text: HELP_TEXT };

      if (sub === 'reset') {
        await callEngine(cfg.resetTool, { session: sessionIdOf(agent) }, agent);
        cache.delete(agent.id);
        catalogSig.delete(agent.id);
        lastShown.delete(agent.id);
        kernelMemo.delete(agent.id);
        styleShown.delete(agent.id);
        styleCache.delete(agent.id);
        delegateSpends.delete(agent.id);
        pendingSkills.delete(agent.id);
        return { kind: 'success', text: 'v7：本会话引擎已重置（下一回合从 t=1 重新开始）' };
      }

      if (sub === 'note') {
        const tool = words.shift();
        const hint = words.join(' ').trim();
        if (!tool || !hint) return { kind: 'error', text: '用法：/v7 note <工具名> <一句对策>' };
        const out = await callEngine(cfg.noteTool, { session: sessionIdOf(agent), tool, hint }, agent);
        if (!out) return { kind: 'error', text: 'v7：引擎没有返回可解析的回应' };
        return out.ok === true
          ? { kind: 'success', text: `v7：已记下「${tool}」的对策 —— ${hint}` }
          : { kind: 'error', text: `v7：记不下 —— ${out.reason || '没有这个坑'}` };
      }

      const stats = await callEngine(cfg.getStateTool, { session: sessionIdOf(agent) }, agent);
      if (!stats) return { kind: 'error', text: 'v7：引擎没有返回可解析的回应（没装或者没起来？）' };
      let text = describeEngineStats(stats);
      const shown = lastShown.get(agent.id);
      const tick = stateOf(agent)?.tick ?? 0;
      if (stats.reminder && shown && shown.key === keyOfStats(stats) && tick - shown.turn < Math.max(1, cfg.repeatTurns)) {
        text += '\n（同一建议已经说过：本回合按 repeatTurns 压住，不重复注入）';
      }
      if (cfg.style) {
        const mode = styleModeOf(stats);
        text += mode
          ? `\n语气：${STYLE_LABEL[mode]}${mode === 'calm' ? '（正常表达）' : '（已让表达更短、更直）'}`
          : '\n语气：无读数（引擎还没给出情绪）';
      } else {
        text += '\n语气：已关闭（style: false）';
      }
      const hits = guardHits.get(agent.id) || 0;
      text += cfg.guard
        ? `\n守卫：已拦下 ${hits} 次重复调用（窗口 ${Math.round(cfg.guardMs / 1000)} 秒）`
        : '\n守卫：已关闭（guard: false）';
      const san = sanity.get(agent.id) || { injected: 0, suppressed: 0 };
      text += `\n清醒：注入 ${san.injected} 次 · 拦下 ${san.suppressed} 次没依据的话`;
      const spent = delegateSpends.get(agent.id) || 0;
      const pending = pendingSkills.get(agent.id);
      text += cfg.delegate
        ? `\n委托：已开启（低置信/工具失败时派子代理复核，本会话已派 ${spent}/${cfg.delegateBudget} 次${pending ? `；待证实复核：${pending.tool}` : ''}）`
        : '\n委托：已关闭（delegate: false；开启后低置信/工具失败时会派一个子代理复核）';
      text += '\n升级：不可用（DSH 的 request 是冻结对象，llm/stream 只能观测，不能换模型/调强度）';
      if (cfg.partner) {
        const p = partners.get(agent.id);
        const guess = predict(p, cfg.partnerMinScore);
        if (p && p.n > 0) {
          // 先给信号计数：标签没到阈值时，也能看出检测器到底有没有在活
          text += `\n对话者信号：共 ${p.n} 条 · 质疑 ${p.challenges || 0} · 引述 ${p.recalls || 0}`
            + ` · 补充 ${p.addenda || 0} · 重复 ${p.repeats || 0} · 纠正 ${p.corrections || 0}`;
        }
        text += guess
          ? `\n对话者：${PARTNER_LABEL[guess.label] || guess.label} ${guess.score}（${guess.evidence.join(' · ')}）`
          : '\n对话者：还看不出来（样本不足或信号不明显）';
      } else {
        text += '\n对话者：已关闭（partner: false）';
      }
      return { kind: 'success', text };
    } catch (error) {
      return { kind: 'error', text: `v7：调用引擎失败 —— ${errMsg(error)}` };
    }
  }

  try {
    const commands = ctx.get?.('commands') ?? ctx.commands;
    if (cfg.command && commands && typeof commands.register === 'function') {
      const dispose = commands.register({
        name: cfg.commandName,
        description: 'v7 心智：看状态、给某个工具记对策、重置',
        input: { hint: '[note <工具> <对策> | reset | help]' },
        handler: runCommand,
      });
      ctx.effect(() => dispose);
    }
  } catch (error) {
    safeWarn(ctx, `/v7 命令注册失败：${errMsg(error)}`);
  }

  ctx.effect(() => () => {
    try {
      stopPump?.();
    } catch {
      /* 已停止 */
    }
    for (const dispose of owned.values()) {
      try {
        dispose();
      } catch {
        /* 已随 agent 释放 */
      }
    }
    owned.clear();
    agents.clear();
    cache.clear();
    catalogSig.clear();
    lastShown.clear();
    sanity.clear();
    kernelMemo.clear();
    styleShown.clear();
    styleCache.clear();
    failedCalls.clear();
    guardHits.clear();
    delegateNotes.clear();
    delegateSpends.clear();
    pendingSkills.clear();
    turnTexts.clear();
    partners.clear();
    try {
      handle?.dispose?.();
    } catch {
      /* 句柄已释放 */
    }
  });
}
