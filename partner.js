/**
 * 对话者情绪预测（**行为推断**，不是读心）。
 *
 * 只用可观测的行为信号，不猜语义：
 *   消息长度、两条消息的间隔、话轮姿态（质疑/补充/引述/重复）、极少数明确的确认词。
 *
 * 为什么不用"纠正词表"：实测 74 条真实消息，旧正则 9 个词命中 **0 次**——
 * 没人会正经说"不对，错了"，真实表达是"是不是可以…"（质疑）、"我记得…"（引述）、
 * "而且…"（补充）。所以这里按**话轮动作**判，不按用词判；词表只留高精度的那一档。
 *
 * 三条纪律：
 *   1. 低置信不输出（`n < 2` 或分数不到阈值就返回 null）；
 *   2. 每条判断都带证据（哪个信号推出来的），不许给一个裸分数；
 *   3. 它只用来**调表达**（更短、别追问、再说一遍），不用来评价你这个人。
 */

import { clamp, ema } from './primitives.js';

/** 明确纠正：高精度、低召回（真实语料里几乎不出现，留着兜底） */
const EXPLICIT = /(不对|错了|不是这个|不是这样|我的意思|我说的是|我是说|理解错|搞错|搞反|弄错|重来|又错|还是不行|没懂|没明白)/;
/** 质疑：整句以问号收尾，或以疑问词开头 */
const CHALLENGE = /(?:[?？]\s*$)|^(?:是不是|能不能|有没有|要不要|可不可以|会不会|那如果)/;
/** 引述：用户把过去的设计/约定搬出来——最常见的是"我丢上下文了" */
const RECALL = /(我记得|我之前|我设想过|我原来|我们之前|我说过|上次|原来的)/;
/** 补充：在上一轮之后追加条件/转折（任意行首） */
const ADDENDUM = /(?:^|\n)\s*(?:而且|还有|另外|顺便|话说|可是|不过|其实|但是|但|然而|以及)/;
/**
 * 直接说出情绪：唯一没有歧义的一类信号（用户自己报的），必须最先看。
 * 注意否定式："我不生气"/"没有不满" 不能算——所以下面先排掉。
 */
const AFFECT = /(不满|生气|愤怒|火大|恼火|烦死|烦躁|讨厌|失望|无语|离谱|受不了|够了|敷衍|糊弄|心累|崩溃|气死)/;
// 注意：否定式只排"不/没有 + 情绪动词"，**不能**把"不满"当否定（它本身就是情绪词）
const AFFECT_NEG = /(不|没|没有|并没有|不是)(生气|愤怒|失望|烦|讨厌|无语|满意)/;
const CONFIRM = /^(对|好|可以|行|就这样|没问题|ok|嗯|收到|明白|懂了)$/i;

export function emptyPartner() {
  return {
    n: 0,
    lenEma: 0,
    gapEma: 0,
    corrections: 0,
    confirmations: 0,
    repeats: 0,
    challenges: 0,
    recalls: 0,
    addenda: 0,
    affects: 0,
    affectStreak: 0,
    hits: { explicit: 0, challenge: 0, recall: 0, addendum: 0, repeat: 0, confirm: 0, affect: 0 },
    recent: [],
    lastText: '',
    lastAt: 0,
  };
}

/** 预测窗口：看"最近几条"，不是"一辈子"——累计比率会被上百条普通消息摊薄 */
const WINDOW = 10;

function normalize(text) {
  return String(text).toLowerCase().replace(/[\s，。！？、,.!?~]+/g, '');
}

/** 吃一条用户消息，返回新状态（不改原对象）。 */
export function observe(partner, text, now) {
  const state = partner || emptyPartner();
  const t = String(text || '').trim();
  if (!t) return state;
  const len = t.length;
  const gap = state.lastAt ? Math.max(0, now - state.lastAt) : 0;
  const explicit = EXPLICIT.test(t);
  const confirm = len <= 6 && CONFIRM.test(t.replace(/[。！!]/g, ''));
  const repeat = Boolean(state.lastText) && normalize(t) === normalize(state.lastText);
  const challenge = CHALLENGE.test(t);
  const recall = RECALL.test(t);
  const addendum = ADDENDUM.test(t);
  // 先排否定式（"我不生气"），再看有没有直接报情绪
  const affect = !AFFECT_NEG.test(t) && AFFECT.test(t);
  const add = (key, on) => (state.hits?.[key] || 0) + (on ? 1 : 0);
  const recent = (Array.isArray(state.recent) ? state.recent : []).slice(-(WINDOW - 1));
  recent.push({
    explicit: explicit ? 1 : 0,
    challenge: challenge ? 1 : 0,
    recall: recall ? 1 : 0,
    addendum: addendum ? 1 : 0,
    repeat: repeat ? 1 : 0,
    confirm: confirm ? 1 : 0,
    affect: affect ? 1 : 0,
    len,
  });
  return {
    ...state,
    n: state.n + 1,
    lenEma: ema(state.lenEma || len, len, 0.3),
    gapEma: gap > 0 ? ema(state.gapEma || gap, gap, 0.3) : state.gapEma,
    corrections: state.corrections + (explicit ? 1 : 0),
    confirmations: state.confirmations + (confirm ? 1 : 0),
    repeats: state.repeats + (repeat ? 1 : 0),
    challenges: state.challenges + (challenge ? 1 : 0),
    recalls: state.recalls + (recall ? 1 : 0),
    addenda: state.addenda + (addendum ? 1 : 0),
    affects: (state.affects || 0) + (affect ? 1 : 0),
    // 连续不满的回合数：情绪可以立刻动，但**表达策略不因一句话就改**
    affectStreak: affect ? (Number(state.affectStreak) || 0) + 1 : 0,
    hits: {
      explicit: add('explicit', explicit),
      challenge: add('challenge', challenge),
      recall: add('recall', recall),
      addendum: add('addendum', addendum),
      repeat: add('repeat', repeat),
      confirm: add('confirm', confirm),
      affect: add('affect', affect),
    },
    recent,
    // 最新一条消息的信号：tick 时作为"他者对我上一句话的反应"送给引擎
    lastSig: { explicit, challenge, recall, addendum, repeat, confirm, affect },
    lastText: t,
    lastAt: now,
  };
}

/**
 * 预测：返回 {label, score, evidence[]} 或 null（低置信）。
 * label ∈ impatience / confusion / satisfaction。
 *
 * 口径变了：不再假设"用户会说'不对'"，而是按话轮动作算——
 *   引述过去（recall）+ 原文重复（repeat）→ 困惑（我没接上）
 *   补充条件（addendum）+ 消息变短 → 不耐烦（上一轮没解决）
 *   明确纠正（explicit）→ 不耐烦（强信号，但罕见）
 */
export function predict(partner, minScore = 0.45) {
  if (!partner || partner.n < 2) return null;
  const win = Array.isArray(partner.recent) ? partner.recent.filter(Boolean) : [];
  const useWin = win.length >= 2;
  const w = useWin ? win.length : Math.max(1, partner.n);
  const count = (key, lifetime) => (useWin ? win.filter((r) => r[key]).length : lifetime);
  const corr = count('explicit', partner.corrections) / w;
  const rep = count('repeat', partner.repeats) / Math.max(1, w - 1);
  const short = clamp((60 - (partner.lenEma || 0)) / 60, 0, 1);
  const long = clamp(((partner.lenEma || 0) - 120) / 200, 0, 1);
  const confirm = count('confirm', partner.confirmations) / w;
  const recall = count('recall', partner.recalls || 0) / w;
  const addendum = count('addendum', partner.addenda || 0) / w;

  const affect = count('affect', partner.affects || 0) / w;
  // 用户直接说了不满：最近 3 条里有，就当作明确信号（不需再凑权重）
  const affectRecent = win.slice(-3).some((r) => r && r.affect);

  const confusion = clamp(0.40 * recall + 0.50 * rep + 0.10 * long, 0, 1);
  const baseImp = 0.45 * corr + 0.25 * addendum + 0.25 * short + 0.05 * rep;
  const impatience = clamp(affectRecent ? Math.max(0.55, baseImp + 0.5 * affect) : baseImp, 0, 1);
  const satisfaction = clamp(0.70 * confirm + 0.30 * (1 - corr - recall), 0, 1);

  const ranked = [
    { label: 'confusion', score: confusion },
    { label: 'impatience', score: impatience },
    { label: 'satisfaction', score: satisfaction },
  ].sort((a, b) => b.score - a.score);

  const top = ranked[0];
  if (!top || top.score < minScore) return null;

  const evidence = [];
  if (top.label === 'confusion') {
    if (recall > 0) evidence.push(`引述过去 ${partner.recalls} 次`);
    if (partner.repeats > 0) evidence.push(`原话重复 ${partner.repeats} 次`);
  } else if (top.label === 'impatience') {
    if (affectRecent) evidence.push('你直接说了不满');
    else if (affect > 0) evidence.push(`直接表达 ${partner.affects} 次`);
    if (partner.corrections > 0) evidence.push(`明确纠正 ${partner.corrections} 次`);
    if (partner.addenda > 0) evidence.push(`补充条件 ${partner.addenda} 次`);
    if (short > 0.5) evidence.push(`消息偏短（均 ${Math.round(partner.lenEma)} 字）`);
  } else {
    evidence.push(`确认 ${partner.confirmations} 次`);
  }
  return { label: top.label, score: Math.round(top.score * 100) / 100, evidence, seen: partner.n };
}

export const PARTNER_LABEL = { impatience: '不耐烦', confusion: '困惑', satisfaction: '满意' };
