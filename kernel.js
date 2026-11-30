/**
 * v7-mind 内核（纯函数；只 import 由 sync_metrics.py 生成的数值表）
 * ================================================================
 * 从 v7.1.0-Metabolism（Python）搬过来的那部分机制：
 *   - 四维权重 → 四阈值空间（ThresholdSystem）
 *   - 河道：蒸发 / 核化 / 降雨（RiverBed）
 *   - 符号四相态的音量控制（Symbol 的 credit/reject）
 *   - 心摆相位（Clock，一个 turn 一格）
 *
 * 约束（由 DSH 投影契约决定）：
 *   - apply(state, event) 必须纯、同步，state 必须是纯 JSON；
 *     不相关的事件必须返回同一个引用（上层用 Object.is 判断是否发布）。
 *   - 因此这里没有任何 Math.random / Date.now；相位只由 tick 推进。
 *
 * 度量衡：与 Python 共用的数值（omega/swingAmp/river/threshold/sensitivity）
 * 来自 ./metrics.generated.js —— 改 Python 常数后跑 `python sync_metrics.py` 再重启 DSH。
 */

import METRICS from './metrics.generated.js';

export const STATE_VERSION = 1;

export const CONFIG = {
  /** 一个 turn 推进的相位（弧度）。2π/0.2 ≈ 31.4，与 v7 的"1 个摆周期 ≈ 31 tick"一致 */
  omega: METRICS.omega,
  /** 心摆目标幅度（v7 里 window 摆的内源驱动幅度） */
  swingAmp: METRICS.swingAmp,
  /** 河道：蒸发 / 核化门槛 / 降雨线 / 降温系数 / 段上限（Python 同源） */
  river: METRICS.river,
  /** 四阈值空间的基准值（v7 CONFIG["threshold"]，Python 同源） */
  threshold: METRICS.threshold,
  /** 灵敏度矩阵 [世界, 知识, 自我, 梦]，与 v7 ThresholdSystem 同一张表（Python 同源） */
  sensitivity: METRICS.sensitivity,
  symbol: {
    /** credit 达到它 → solid（已验证可复用） */
    solidAt: 2,
    /** reject 达到它 → 蒸发 */
    evaporateAt: 2,
    /** 符号池上限 */
    maxSymbols: 64,
  },
  reminder: {
    /** 提醒正文的字符预算 */
    maxChars: 240,
    /** 一个坑在最近几个 turn 内仍算"热"（会被提醒） */
    hotTurns: 2,
    /** 同一工具最多列几条坑 */
    maxPitfalls: 2,
  },
  /** 工具调用名映射表的容量（tool/call → callId → name） */
  callMapSize: 32,
};

/** v7 的 L 算子（线性组合） */
export function dot(x, w) {
  let sum = 0;
  const n = Math.min(x.length, w.length);
  for (let i = 0; i < n; i += 1) sum += x[i] * w[i];
  return sum;
}

export function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

/** v7 的 S 算子（分界） */
export function sign(x, t = 0) {
  return x > t ? 1 : x < t ? -1 : 0;
}

/** v7 的统一 EMA：走 CONFIG 里的 α */
export function emaUpdate(prev, obs, alpha) {
  return (1 - alpha) * prev + alpha * obs;
}

/** 心摆：相位只由 tick 推进，幅度即 |sin| * swingAmp */
export function swing(phase, cfg = CONFIG) {
  return cfg.swingAmp * Math.sin(phase);
}

/** 空状态（投影 init 用，必须是纯 JSON） */
export function initialMindState() {
  return {
    v: STATE_VERSION,
    tick: 0,
    phase: 0,
    calls: {},
    pending: [],
    lastTools: [],
    vapor: {},
    vaporTotal: 0,
    rain: 0,
    rainTotal: 0,
    ok: 0,
    fail: 0,
    hot: {},
    pitfalls: [],
    fourDim: [0.25, 0.25, 0.25, 0.25],
    thresholds: {
      introspection: CONFIG.threshold.introspection,
      ecology: CONFIG.threshold.ecology,
      salience: CONFIG.threshold.salience,
      dream: CONFIG.threshold.dream,
    },
    lastReason: '',
  };
}

/**
 * 运行时校验器：只实现投影注册表实际调用的 `.parse()`。
 * 投影 lib 里对 stateSchema 的唯一调用点是 checkpoint 恢复时的 `stateSchema.parse(row.val)`
 * （见 dsh-session-projection/lib/index.js），失败即丢弃该行、重新折叠日志。
 * 这里做的是严格校验，不是空壳。
 */
export const mindSchema = (() => {
  const parse = (value) => {
    const bad = (why) => {
      throw new Error(`v7mind state invalid: ${why}`);
    };
    if (value === null || typeof value !== 'object' || Array.isArray(value)) bad('not an object');
    if (value.v !== STATE_VERSION) bad(`version ${value.v}`);
    for (const k of ['tick', 'phase', 'vaporTotal', 'rain', 'rainTotal', 'ok', 'fail']) {
      if (typeof value[k] !== 'number' || !Number.isFinite(value[k])) bad(`${k} is not a finite number`);
    }
    if (!Array.isArray(value.fourDim) || value.fourDim.length !== 4) bad('fourDim');
    if (!value.fourDim.every((x) => typeof x === 'number' && Number.isFinite(x))) bad('fourDim entries');
    for (const k of ['calls', 'vapor', 'hot']) {
      if (value[k] === null || typeof value[k] !== 'object' || Array.isArray(value[k])) bad(k);
      for (const v of Object.values(value[k])) {
        if (typeof v !== 'number' && typeof v !== 'string') bad(`${k} value`);
      }
    }
    for (const k of ['pending', 'lastTools']) {
      if (!Array.isArray(value[k])) bad(k);
      for (const item of value[k]) {
        if (item === null || typeof item !== 'object') bad(k + ' entry');
        if (typeof item.n !== 'string') bad(k + ' entry name');
      }
    }
    if (!Array.isArray(value.pitfalls)) bad('pitfalls');
    for (const p of value.pitfalls) {
      if (p === null || typeof p !== 'object') bad('pitfall entry');
      if (typeof p.tool !== 'string') bad('pitfall.tool');
      if (typeof p.hits !== 'number') bad('pitfall.hits');
    }
    const th = value.thresholds;
    if (th === null || typeof th !== 'object') bad('thresholds');
    for (const k of ['introspection', 'ecology', 'salience', 'dream']) {
      if (typeof th[k] !== 'number' || !Number.isFinite(th[k])) bad(`thresholds.${k}`);
    }
    return value;
  };
  return {
    parse,
    safeParse: (value) => {
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
})();

/** 四维权重：世界 / 知识 / 自我 / 梦（和恒为 1） */
export function computeFourDim(signals, phase, cfg = CONFIG) {
  const total = signals.ok + signals.fail;
  const world = total > 0 ? signals.fail / total : 0;
  const knowledge = total > 0 ? signals.ok / total : 0;
  const self = Math.min(1, signals.pitfalls / Math.max(1, cfg.river.nucleateAt * 2));
  const dream = Math.min(1, Math.abs(Math.sin(phase)) * 0.5 + signals.hotTools * 0.1);
  const sum = world + knowledge + self + dream + 1e-9;
  return [world / sum, knowledge / sum, self / sum, dream / sum];
}

/**
 * 四阈值空间（v7 ThresholdSystem）：
 *   偏移 = weights · sensitivity，按"总预算"缩放后再单空间限幅 ±50% 基准。
 *   预算随摆幅下降（解读 B：应激抑制）——幅度大时少被世界推。
 */
export function computeThresholds(weights, phase, cfg = CONFIG) {
  const amp = Math.abs(swing(phase, cfg));
  const budget = Math.max(0.2, 1 - amp * 0.2);

  const raw = {};
  for (const name of Object.keys(cfg.threshold)) {
    raw[name] = dot(weights, cfg.sensitivity[name]);
  }
  let rawTotal = 0;
  for (const v of Object.values(raw)) rawTotal += Math.abs(v);
  const scale = rawTotal > budget ? budget / rawTotal : 1;

  const out = {};
  for (const name of Object.keys(cfg.threshold)) {
    const base = cfg.threshold[name];
    const offset = clamp(raw[name] * scale, -0.5 * base, 0.5 * base);
    out[name] = base + offset;
  }
  return out;
}

/** 最多保留最近的 n 个键（对象插入序在 JS 里是稳定的） */
function trimKeys(obj, n) {
  const keys = Object.keys(obj);
  if (keys.length <= n) return obj;
  const keep = {};
  for (const k of keys.slice(keys.length - n)) keep[k] = obj[k];
  return keep;
}

/** 河道：蒸发 → 降温 → 核化 → 降雨（降雨会真的把压力排掉，否则提醒永不消退） */
export function riverStep(state, cfg = CONFIG) {
  const vapor = {};
  let total = 0;
  for (const tool of Object.keys(state.vapor)) {
    const cooled = Math.max(0, state.vapor[tool] * (1 - cfg.river.evaporate));
    if (cooled > 1e-6) {
      vapor[tool] = cooled;
      total += cooled;
    }
  }

  const rain = total > cfg.river.rainAt ? total - cfg.river.rainAt : 0;
  if (rain > 0) {
    // 从压力最大的段开始排掉，总量回落到 rainAt 附近
    let remaining = rain;
    for (const tool of Object.keys(vapor).sort((a, b) => vapor[b] - vapor[a])) {
      if (remaining <= 1e-9) break;
      const take = Math.min(vapor[tool], remaining);
      vapor[tool] -= take;
      remaining -= take;
      if (vapor[tool] <= 1e-6) delete vapor[tool];
    }
  }

  let after = 0;
  for (const v of Object.values(vapor)) after += v;
  return { vapor, vaporTotal: total, vaporTotalAfterRain: after, rain };
}

/** 一次 turn 结算：推进时钟、重算四维权重与阈值、河道 step、维护坑列表 */
export function endTurn(state, reason, cfg = CONFIG) {
  const phase = state.phase + cfg.omega;
  const hotTools = Object.keys(state.hot).length;
  const fourDim = computeFourDim(
    { ok: state.ok, fail: state.fail, pitfalls: state.pitfalls.length, hotTools },
    phase,
    cfg,
  );
  const thresholds = computeThresholds(fourDim, phase, cfg);
  const river = riverStep(state, cfg);

  const pitfalls = state.pitfalls.map((p) => ({ ...p }));

  return {
    ...state,
    tick: state.tick + 1,
    phase,
    fourDim,
    thresholds,
    pending: [],
    lastTools: Array.isArray(state.pending) ? state.pending : [],
    vapor: river.vapor,
    vaporTotal: river.vaporTotalAfterRain,
    rain: river.rain,
    rainTotal: state.rainTotal + river.rain,
    pitfalls,
    lastReason: typeof reason === 'string' ? reason : '',
  };
}

/** 本回合工具事实的缓冲（喂给引擎的入参；有界） */
function pushPending(list, tool, ok) {
  const next = Array.isArray(list) ? list.slice() : [];
  next.push({ n: tool, ok: Boolean(ok) });
  return next.length > 32 ? next.slice(next.length - 32) : next;
}

/** 一次工具结果的结算：失败加热该工具段，成功降温 */
export function applyToolResult(state, tool, isError, cfg = CONFIG) {
  if (typeof tool !== 'string' || tool.length === 0) return state;

  const vapor = { ...state.vapor };
  const hot = { ...state.hot };
  const pitfalls = state.pitfalls.map((p) => ({ ...p }));

  if (isError) {
    const heat = (vapor[tool] ?? 0) + 1;
    vapor[tool] = heat;
    hot[tool] = state.tick;
    if (heat >= cfg.river.nucleateAt) {
      const existing = pitfalls.find((p) => p.tool === tool);
      if (existing) {
        // hits 就是"该工具累计未解决失败次数"，与段内压力同源
        existing.hits = heat;
        existing.lastTick = state.tick;
      } else if (pitfalls.length < cfg.symbol.maxSymbols) {
        pitfalls.push({
          tool,
          hits: heat,
          firstTick: state.tick,
          lastTick: state.tick,
          hint: '',
          credit: 0,
          reject: 0,
        });
      }
    }
    return {
      ...state,
      vapor,
      hot,
      pitfalls,
      pending: pushPending(state.pending, tool, false),
      fail: state.fail + 1,
      vaporTotal: state.vaporTotal + 1,
    };
  }

  vapor[tool] = (vapor[tool] ?? 0) * cfg.river.coolOnSuccess;
  if (vapor[tool] < 1e-6) delete vapor[tool];
  return {
    ...state,
    vapor,
    hot,
    pitfalls,
    pending: pushPending(state.pending, tool, true),
    ok: state.ok + 1,
  };
}

/**
 * OPS 工具的"软错误"：失败时不抛异常，而是返回 {status:"error"|"rejected"} 或非零退出码，
 * 所以 data.error / message.isError 都是空，投影会把失败记成成功（bash/read 的失败因此长期不可见）。
 * 这里把 message 里的可读文本抽出来扫软错误标记，只在硬错误判定为假时兜底。
 */
function softErrorOf(data) {
  const msg = data && data.message;
  if (!msg) return false;
  const texts = [];
  const collect = (node, depth) => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const v of node) collect(v, depth + 1); return; }
    if (typeof node !== 'object') return;
    if (typeof node.text === 'string') texts.push(node.text);
    for (const k of ['content', 'result', 'output', 'value', 'data']) {
      if (node[k] !== undefined) collect(node[k], depth + 1);
    }
  };
  collect(Array.isArray(msg.content) ? msg.content : msg, 0);
  const s = texts.join('\n');
  if (!s || s.length > 200000) return false;
  if (/status["']?\s*[:=]\s*["'](error|rejected)["']/.test(s)) return true;
  const m = s.match(/\[exit\s*code:\s*(\d+)\]/i) || s.match(/["']?exitCode["']?\s*:\s*(\d+)/i);
  return !!(m && parseInt(m[1], 10) > 0);
}

/**
 * 投影的 apply：只认 tool/call、tool/result、turn/end。
 * 其余事件原引用返回（上层 Object.is 判断，零下游成本）。
 */
export function foldEvent(state, event, cfg = CONFIG) {
  if (!event || typeof event.type !== 'string') return state;
  const data = event.data;

  if (event.type === 'tool/call') {
    const callId = data && data.callId;
    const name = data && data.name;
    if (typeof callId !== 'string' || typeof name !== 'string') return state;
    return {
      ...state,
      calls: trimKeys({ ...state.calls, [callId]: name }, cfg.callMapSize),
    };
  }

  if (event.type === 'tool/result') {
    const callId = data && data.message && data.message.toolCallId;
    const tool = typeof callId === 'string' ? state.calls[callId] : undefined;
    const hardError = Boolean((data && data.error) || (data && data.message && data.message.isError));
    const isError = hardError || softErrorOf(data);
    if (typeof tool !== 'string') {
      // 拿不到工具名，仍记一次成败，但不归段
      const pending = pushPending(state.pending, 'tool:' + String(callId), !isError);
      return isError
        ? { ...state, pending, fail: state.fail + 1 }
        : { ...state, pending, ok: state.ok + 1 };
    }
    return applyToolResult(state, tool, isError, cfg);
  }

  if (event.type === 'turn/end') {
    return endTurn(state, data && data.reason && data.reason.kind, cfg);
  }

  return state;
}

/** 该坑是否"热"（最近 hotTurns 个 turn 内命中过） */
export function isHot(pitfall, tick, cfg = CONFIG) {
  return tick - pitfall.lastTick <= cfg.reminder.hotTurns;
}

/** 是否有该提醒的事（降雨或热坑） */
export function reminderDue(state, cfg = CONFIG) {
  if (state.rain > 0) return true;
  for (const p of state.pitfalls) {
    if (p.hits >= 1 && isHot(p, state.tick, cfg)) return true;
  }
  return false;
}

/**
 * 生成提醒正文（≤ maxChars）。确定性：同一 state 必然同一文本，
 * 所以它在 session 重放时是可重建的。
 */
export function buildReminder(state, cfg = CONFIG) {
  if (!reminderDue(state, cfg)) return '';

  const hot = state.pitfalls
    .filter((p) => isHot(p, state.tick, cfg))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, cfg.reminder.maxPitfalls);

  if (hot.length === 0) return '';

  const parts = hot.map((p) => {
    const vapor = state.vapor[p.tool] ?? 0;
    const hint = p.hint ? `；已知对策：${p.hint}` : '';
    return `\`${p.tool}\` 未解决失败压力 ${vapor.toFixed(1)}（累计 ${p.hits} 次）${hint}`;
  });

  const head = `[v7·心智] t=${state.tick} 降水 ${state.rain.toFixed(2)}；`;
  const tail = `。别在同一处再撞一次：先确认失败的具体原因，再决定要不要换手段。`;

  let text = head + parts.join('；') + tail;
  const max = cfg.reminder.maxChars;
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

/** 符号四相态的一次推进（P2 的符号池会用；P1 先只做坑的 credit/reject） */
export function advanceSymbol(sym, outcome, cfg = CONFIG) {
  const next = { ...sym };
  if (outcome === 'assisted') {
    next.credit = (next.credit ?? 0) + 1;
    if (next.credit >= cfg.symbol.solidAt) next.phase = 'solid';
    else next.phase = 'liquid';
  } else if (outcome === 'rejected') {
    next.reject = (next.reject ?? 0) + 1;
    if (next.reject >= cfg.symbol.evaporateAt) next.phase = 'gas';
  }
  return next;
}

/** 供工具/日志用的一行摘要 */
export function summarize(state) {
  const vapor = Object.entries(state.vapor)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([tool, v]) => `${tool}=${v.toFixed(1)}`)
    .join(',');
  return [
    `t=${state.tick}`,
    `phase=${state.phase.toFixed(2)}`,
    `ok=${state.ok}`,
    `fail=${state.fail}`,
    `vapor=${vapor || '-'}`,
    `rain=${state.rain.toFixed(2)}/${state.rainTotal.toFixed(2)}`,
    `pitfalls=${state.pitfalls.length}`,
  ].join(' ');
}

/**
 * 把引擎返回的 stats 排成给人看的一段中文（`/v7` 命令用）。
 * 纯展示：字段缺了就跳过，任何畸形输入都不抛。
 */
export function describeEngineStats(stats) {
  if (!stats || typeof stats !== 'object') return '（引擎没返回状态）';
  const n2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '?');
  const lines = [];

  const head = [`t=${stats.turn ?? '?'}`, `ok ${stats.ok ?? 0} / fail ${stats.fail ?? 0}`];
  if (typeof stats.tools === 'number') head.push(`目录 ${stats.tools}`);
  head.push(`降水 ${n2(stats.rain)}（累计 ${n2(stats.rain_total)}）`);
  lines.push(`[v7] ${head.join(' · ')}`);

  const fd = Array.isArray(stats.four_dim) && stats.four_dim.length === 4 ? stats.four_dim : null;
  if (fd) lines.push(`四维：世界 ${n2(fd[0])} 知识 ${n2(fd[1])} 自我 ${n2(fd[2])} 梦 ${n2(fd[3])}`);

  const th = stats.thresholds && typeof stats.thresholds === 'object' ? stats.thresholds : null;
  if (th) {
    const label = { introspection: '自省', ecology: '生态', salience: '显著', dream: '梦' };
    const parts = Object.keys(label)
      .filter((k) => typeof th[k] === 'number')
      .map((k) => `${label[k]} ${n2(th[k])}`);
    if (parts.length) lines.push(`阈值：${parts.join(' · ')}`);
  }

  const vapor = stats.vapor && typeof stats.vapor === 'object' ? Object.entries(stats.vapor) : [];
  if (vapor.length) {
    const top = vapor.sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 3);
    lines.push(`河道：${top.map(([tool, v]) => `\`${tool}\` ${n2(Number(v))}`).join(' · ')}`);
  } else {
    lines.push('河道：空');
  }

  const pits = Array.isArray(stats.pitfalls) ? stats.pitfalls : [];
  if (pits.length) {
    const text = pits
      .slice(0, 4)
      .map((p) => {
        const hint = p.hint ? `（对策：${p.hint}）` : '';
        return `\`${p.tool}\` ${p.hits} 次${p.unresolved === false ? '·已修' : p.hot ? '·还热' : '·已冷'}${hint}`;
      })
      .join(' · ');
    lines.push(`坑：${text}`);
  } else {
    lines.push('坑：无');
  }

  const route = stats.route && typeof stats.route === 'object' ? stats.route : null;
  if (route && Array.isArray(route.picks) && route.picks.length) {
    const picks = route.picks.map((p) => `\`${p.tool}\`(${n2(Number(p.hits))})`).join(' · ');
    lines.push(`路由：${route.for} → ${picks}`);
  }

  // 情绪观测（只读仪表）：两套坐标并排，用来比较哪套真能预测后续行为
  const emo = stats.emotion && typeof stats.emotion === 'object' ? stats.emotion : null;
  if (emo) {
    const parts = [];
    const pad = emo.pad && typeof emo.pad === 'object' ? emo.pad : null;
    if (pad) {
      const vec = Array.isArray(pad.vec) ? pad.vec : [];
      const signs = vec.map((v) => (Number(v) >= 0 ? '+' : '−')).join('');
      const label = typeof pad.label === 'string' && pad.label ? pad.label : '?';
      // 第 4 轴：趋近(+) / 回避(−)——不是新指标，是工具熵与重复率之差
      const vol = emo.vol && typeof emo.vol === 'object' ? emo.vol : null;
      const vnum = vol && typeof vol.v === 'number' ? vol.v : null;
      const vdir = vnum === null ? '' : vnum > 0.05 ? '趋近' : vnum < -0.05 ? '回避' : '中性';
      const vpart = vnum === null ? '' : ` ｜ V ${vnum >= 0 ? '+' : '−'}${n2(Math.abs(vnum))}（${vdir}）`;
      parts.push(`PAD ${label}(${signs}) 强度 ${n2(pad.intensity)}${vpart}`);
    }
    const thr = emo.thr && typeof emo.thr === 'object' ? emo.thr : null;
    if (thr) {
      const label = typeof thr.label === 'string' && thr.label ? thr.label : '?';
      parts.push(`阈值偏移 ${label} 强度 ${n2(thr.intensity)}`);
    }
    if (parts.length) lines.push(`情绪：${parts.join(' ｜ ')}`);
  }

  // 性格层：耦合矩阵的慢记忆（只读；不参与决策）
  const mx = stats.matrix && typeof stats.matrix === 'object' ? stats.matrix : null;
  if (mx && typeof mx.n_updates === 'number') {
    const stab = typeof mx.shape_stability === 'number' ? mx.shape_stability : 1;
    const drift = typeof mx.shape_drift === 'number' ? mx.shape_drift : 0;
    const t = mx.temper && typeof mx.temper === 'object' ? mx.temper : null;
    const temper = t && typeof t.label === 'string' && t.label
      ? t.label
      : (stab < 0.5 ? '敏感' : drift > 0.3 ? '多动' : '稳定');
    const parts = [temper, `形状 ${n2(stab)}`, `漂移 ${n2(drift)}`, `更新 ${mx.n_updates} 次`];
    if (t && typeof t.react === 'number') parts.push(`反应 ${n2(t.react)}`);
    if (Array.isArray(mx.features) && mx.features.length === 4) {
      parts.push(`特征 ${mx.features.map((v) => n2(v)).join('/')}`);
    }
    lines.push(`性格：${parts.join(' · ')}`);
  }

  // 趋势：最近几格的走向（没有历史就没法判断"会不会变"，也就没法验证情绪有没有用）
  const hist = Array.isArray(stats.history)
    ? stats.history.filter((h) => h && typeof h.p === 'number' && typeof h.a === 'number' && typeof h.d === 'number')
    : [];
  if (hist.length >= 2) {
    const first = hist[0];
    const last = hist[hist.length - 1];
    const arrow = (a, b) => (b > a + 0.05 ? '↑' : b < a - 0.05 ? '↓' : '→');
    lines.push(
      `趋势：P ${n2(first.p)}→${n2(last.p)}${arrow(first.p, last.p)}`
        + ` · A ${n2(first.a)}→${n2(last.a)}${arrow(first.a, last.a)}`
        + ` · D ${n2(first.d)}→${n2(last.d)}${arrow(first.d, last.d)}（近 ${hist.length} 格）`,
    );
  }

  // 情绪记忆：事件被压成情节（越重复越省）
  const mem = stats.memory && typeof stats.memory === 'object' ? stats.memory : null;
  if (mem && typeof mem.events === 'number') {
    const parts = [`${mem.events} 事压成 ${mem.episodes} 段（${n2(mem.compression)}×）`];
    const last = mem.last && typeof mem.last === 'object' ? mem.last : null;
    if (last && last.tool) {
      const kind = last.kind === 'fix' ? '修好' : '失败';
      parts.push(`最近 ${last.tool}·${kind}${last.oct ? `(${last.oct})` : ''}${last.count > 1 ? `×${last.count}` : ''}`);
    }
    if (mem.hints) parts.push(`继承对策 ${mem.hints}`);
    if (mem.carried) parts.push(`带入情节 ${mem.carried}`);
    // 统一存储：记录数 + 类型分布（episodes/lessons 只是它的视图）
    if (typeof mem.records === 'number') {
      const kinds = mem.kinds && typeof mem.kinds === 'object'
        ? Object.entries(mem.kinds).map(([k, v]) => `${k} ${v}`).join(' · ')
        : '';
      parts.push(`记录 ${mem.records}${kinds ? `（${kinds}）` : ''}`);
    }
    lines.push(`记忆：${parts.join(' · ')}`);
  }

  // 梦：当前自我离"想成为的"有多远（振幅用 tanh 压过，不会失控）
  const dream = stats.dream && typeof stats.dream === 'object' ? stats.dream : null;
  if (dream && typeof dream.amplitude === 'number') {
    const tgt = Array.isArray(dream.target) ? dream.target.map((x) => n2(Number(x))).join(',') : '?';
    const parts = [`目标(${tgt})`, `振幅 ${n2(dream.amplitude)}`];
    if (typeof dream.validated === 'number' && dream.validated > 0) parts.push(`已验证 ${dream.validated} 次`);
    if (dream.validated === 0) parts.push('还没目标（需要一次被锚点接纳的修复）');
    if (typeof dream.source === 'string' && dream.source === 'memory') parts.push('目标来自记忆');
    const plan = dream.plan && typeof dream.plan === 'object' ? dream.plan : null;
    if (plan) {
      const what = plan.intent === 'reduce_pressure' ? '欠账' : '做成事';
      parts.push(`计划：${what} ${n2(Math.abs(Number(plan.gap) || 0))}`);
    }
    if (typeof dream.worked === 'number' || typeof dream.failed === 'number') {
      parts.push(`成 ${dream.worked || 0} / 败 ${dream.failed || 0}`);
    }
    lines.push(`梦：${parts.join(' · ')}`);
  }

  // 他者记忆（与自我记忆分开）：关于"对话者"的稳定统计
  const pt = stats.partner && typeof stats.partner === 'object' ? stats.partner : null;
  if (pt && typeof pt.n === 'number' && pt.n > 0) {
    const pct = (v) => `${Math.round((Number.isFinite(Number(v)) ? Number(v) : 0) * 100)}%`;
    lines.push(`他者：共 ${pt.n} 条 · 均 ${n2(pt.len)} 字 · 纠正 ${pct(pt.corr)} · 确认 ${pct(pt.conf)}`);
  }

  // 判断层：单一出口 judgement（四套判断合一个）
  const jg = stats.judgement && typeof stats.judgement === 'object' ? stats.judgement : null;
  if (jg && typeof jg.confidence === 'number') {
    const sdN = jg.self_doubt && typeof jg.self_doubt.events === 'number' ? jg.self_doubt.events : 0;
    const anN = jg.anchor && typeof jg.anchor.impacts === 'number' ? jg.anchor.impacts : 0;
    const evd = jg.evidence
      ? `证据 ${jg.evidence} 端（自省 ${sdN} · 锚点 ${anN}）`
      : '还没有证据（没出过错，也没被裁决过）';
    lines.push(`清醒：置信 ${n2(jg.confidence)} · ${evd}`);
  }

  // 自省：归因与刹车（借 v7 的 SELF_DOUBT）
  const sd = jg && jg.self_doubt;
  if (sd && (sd.doubts > 0 || sd.false_alarms > 0 || sd.kind)) {
    const kindText = sd.kind === 'AM_I_TOO_STRICT' ? '太严' : sd.kind === 'WORLD_IS_CHANGING' ? '世界变了' : '无';
    lines.push(`自省：${kindText} · 已 ${sd.doubts || 0} 次 · 误报 ${sd.false_alarms || 0} · 预算 ${n2(sd.budget)}`);
  }

  // 触发率：哪些机制"够条件却从没发生"——死分支要自己暴露，别等几个月后才发现
  const tr = stats.triggers && typeof stats.triggers === 'object' ? stats.triggers : null;
  if (tr) {
    const label = { self_doubt: '自省', anchor: '锚点', dream: '梦', policy: '策略', feedback: '对话反馈' };
    const keys = Object.keys(label).filter((k) => tr[k] && typeof tr[k] === 'object');
    const parts = keys.map((k) => `${label[k]} ${Number(tr[k].n) || 0}`);
    const dead = keys.filter((k) => tr[k].never).map((k) => label[k]);
    if (parts.length) {
      lines.push(`触发率：${parts.join(' · ')}${dead.length ? `（从没触发：${dead.join('、')}）` : ''}`);
    }
  }

  // 沉默也要给理由：否则重启后发现没注入，会误判成插件挂了。
  const reminder = typeof stats.reminder === 'string' ? stats.reminder : '';
  if (reminder) {
    lines.push(`提醒：${reminder}`);
  } else {
    const hotCount = pits.filter((p) => p.hot === true).length;
    const rain = typeof stats.rain === 'number' && Number.isFinite(stats.rain) ? stats.rain : 0;
    const names = pits.slice(0, 3).map((p) => `\`${p.tool}\``).join(' ');
    const why = pits.length === 0
      ? '还没有形成坑'
      : hotCount === 0
        ? `${names} 已冷却（热窗只有 2 回合）`
        : '有坑在热窗内';
    lines.push(`提醒：不提醒（${why}，降水 ${n2(rain)}；要有新失败把坑烧热才会说话）`);
  }
  return lines.join('\n');
}
