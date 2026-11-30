/**
 * 原语：把散在各处、目的相同的计算收成一处。
 * 只收"语义相同"的（变化才说、同键合并、夹取），不收"长得像但意思不同"的。
 */

/**
 * 变化才说：同一个键在 minGap 内不重复；键变了立刻说。
 * - minGap 有限（提醒）：到点会再说一次，避免"说一次就永远沉默"。
 * - minGap = Infinity（语气）：只在键变化时说 —— 语气指令会留在历史里，重复没有意义。
 *
 * 返回要注入的文本（'' 表示不说）。会写 store：{ turn, key }。
 */
export function announce(store, id, key, text, turn, minGap) {
  if (!text) return '';
  const prev = store.get(id);
  const changed = !prev || prev.key !== key;
  if (changed) {
    store.set(id, { turn, key });
    return text;
  }
  if (Number.isFinite(minGap) && turn - (prev.turn ?? 0) >= minGap) {
    store.set(id, { turn, key });
    return text;
  }
  return '';
}

/** 夹到 [lo, hi]；NaN 兜底成 lo（不让一个坏读数污染下游）。 */
export function clamp(x, lo, hi) {
  const n = Number(x);
  if (!Number.isFinite(n)) return lo;
  return n < lo ? lo : n > hi ? hi : n;
}

/** 指数滑动平均（与 Python 侧 `primitives.ema` 同义）。 */
export function ema(prev, x, rate) {
  const a = clamp(rate, 0, 1);
  const p = Number(prev);
  const v = Number(x);
  if (!Number.isFinite(v)) return Number.isFinite(p) ? p : 0;
  if (!Number.isFinite(p)) return v;
  return (1 - a) * p + a * v;
}

/**
 * 同键合并：按 key(item) 去重，同键比较 score(item) 保留更大的那个；
 * 然后按 order(item) 升序，最多留 limit 条（留最新的）。
 */
export function dedupeBy(items, key, score, order, limit) {
  const best = new Map();
  for (const item of items) {
    const k = key(item);
    const prev = best.get(k);
    if (prev === undefined || score(item) > score(prev)) best.set(k, item);
  }
  const rows = [...best.values()].sort((a, b) => order(a) - order(b));
  if (typeof limit === 'number' && rows.length > limit) return rows.slice(rows.length - limit);
  return rows;
}
