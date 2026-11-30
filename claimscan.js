/**
 * 数字声明扫描（claim scanner）——吸收自市场插件 `dsh-second-angle` 的确定性机制。
 * ================================================================
 *
 * 它回答一个问题：**模型最终回答里的数字声明，在本轮工具输出里找得到出处吗？**
 *
 * 为什么有价值：v7 的投影只记"工具成败"，从不记"模型说了一个工具输出里
 * 根本没有的数字"。于是"报告里写 23 个错误、实际只读到 3 条"这种编造，
 * 对引擎是透明的。这个扫描器把这条裂缝变成一个确定性的、0 LLM、<1ms 的信号。
 *
 * 只做机械可查的事，不判事实真值：
 *   - 绝对词（every / never / all / only …）：断言一个全称范围，容易被"漏看"。
 *   - 数字声明（带单位、版本号、日期）：其数值在本轮工具输出里找不到 → 无出处。
 *   - 输入不足时（没工具输出）如实报告，不假装"查过了"。
 *
 * 刻意不做：调用任何 LLM。这一段是纯正则 + 集合比对，和 v7 的"自律神经"同层。
 */

/**
 * 绝对词（全称断言），大小写不敏感、按词边界匹配。
 * 来自 dsh-second-angle 的 DEFAULT_ABSOLUTE_WORDS，缺中文全称词——中文里"全都/从没"
 * 也值得抓，但先与上游对齐，避免误报率失控。
 */
export const ABSOLUTE_WORDS = [
  'every', 'always', 'never', 'nobody', 'no one', 'none', 'all', 'only', 'since',
  'everyone', 'everything', 'nothing', 'entire', 'entirely', 'guaranteed', 'impossible',
];

/**
 * 单位拼写：跟在数字后就算"带单位数字"。
 * 单字母 k/K/M 只认贴着的（`10k`、`1M`），避免把普通词里的 k 当单位。
 * 与 dsh-second-angle 的 BUILTIN_UNITS 对齐。
 */
const UNITS = [
  'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'KB', 'kB', 'MB', 'GB', 'TB', 'PB', 'bytes', 'byte', 'B',
  'ns', 'µs', 'us', 'ms', 'seconds', 'second', 'secs', 'sec', 's', 'minutes', 'minute', 'mins', 'min',
  'hours', 'hour', 'hrs', 'hr', 'h', 'days', 'day', 'weeks', 'week', 'months', 'month', 'years', 'year',
  '%', '×', 'x', 'tok/s', 'tokens', 'token', 'lines', 'line', 'files', 'file', 'entries', 'entry',
  'rows', 'row', 'records', 'record', 'requests', 'request', 'calls', 'call', 'commits', 'commit',
  'tests', 'test', 'errors', 'error', 'warnings', 'warning', 'items', 'item', 'issues', 'issue',
  'PRs', 'PR', 'steps', 'step', 'chars', 'characters', 'words', 'pages', 'page', 'times',
  'GHz', 'MHz', 'kHz', 'Hz', 'kW', 'rpm', 'rps', 'qps', 'fps', 'dpi', 'px', '°C', '°F',
];

/** 单个字面量转义进正则 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 归一化数字字面量，让 `1,024`、`1024`、`1024.0` 比较相等。 */
export function normalizeNumber(literal) {
  const plain = literal.replace(/[,  ]/g, '');
  if (!plain.includes('.')) return plain.replace(/^0+(?=\d)/, '');
  const [whole = '0', fraction = ''] = plain.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  const head = whole.replace(/^0+(?=\d)/, '');
  return trimmed.length === 0 ? head : `${head}.${trimmed}`;
}

/** 一段文本里所有数字，归一化后去重。 */
function numbersIn(text) {
  const found = new Set();
  for (const match of text.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)) {
    found.add(normalizeNumber(match[0]));
  }
  return found;
}

/** 找到某个字符位置所在的那句话，截到 240 字符。 */
function sentenceAt(text, index) {
  const before = text.slice(0, index);
  const starts = [before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '), before.lastIndexOf('\n')];
  const start = Math.max(...starts) + 1;
  const rest = text.slice(index);
  const endMatch = /[.!?](\s|$)|\n/.exec(rest);
  const end = endMatch === null ? text.length : index + endMatch.index + 1;
  const sentence = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return sentence.length > 240 ? `${sentence.slice(0, 239)}…` : sentence;
}

/** 带单位数字的正则：数字 + 可选空格 + 单位；k/K/M 必须贴着数字。 */
function numberWithUnitPattern(extraUnits = []) {
  const units = [...UNITS, ...extraUnits]
    .filter((unit) => unit.length > 0)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const number = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`;
  return new RegExp(
    String.raw`(?<![\w.,])${number}(?:\s?(${units.join('|')})|([kKM]))(?![\p{L}\p{N}_])`,
    'gu',
  );
}

/** 版本号（`2.4.1`、`v0.2.1-rc.2`）和 ISO 日期（`2026-09-30`），按原文比对。 */
const LITERAL_PATTERN = /(?<![\w.])(?:v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?|\d{4}-\d{2}-\d{2})(?![\w])/g;

/** 绝对词正则。 */
function absolutePattern(words) {
  const cleaned = words.map((w) => w.trim()).filter((w) => w.length > 0);
  if (cleaned.length === 0) return undefined;
  const alternatives = cleaned
    .sort((a, b) => b.length - a.length)
    .map((w) => escapeRegExp(w).replace(/\s+/g, String.raw`\s+`));
  return new RegExp(String.raw`(?<![\p{L}\p{N}_'])(?:${alternatives.join('|')})(?![\p{L}\p{N}_'])`, 'giu');
}

/**
 * 扫描一篇最终回答，对照本轮工具输出的证据文本。
 *
 * @param {string} answer    模型最终回答（assistant 文本）。
 * @param {string} evidence  本轮工具输出的合并文本；没用工具则为空串。
 * @param {{absoluteWords?: string[], extraUnits?: string[]}} [options]
 * @returns {{
 *   absolutes: {kind:'absolute-word', match:string, sentence:string}[],
 *   numbersNotInEvidence: {kind:'number-not-in-evidence', match:string, sentence:string}[],
 *   numbers: string[],
 * }}
 */
export function scanAnswer(answer, evidence = '', options = {}) {
  const absoluteWords = options.absoluteWords ?? ABSOLUTE_WORDS;
  const extraUnits = options.extraUnits ?? [];

  const absolutes = [];
  const pattern = absolutePattern(absoluteWords);
  if (pattern !== undefined && typeof answer === 'string') {
    for (const match of answer.matchAll(pattern)) {
      absolutes.push({ kind: 'absolute-word', match: match[0], sentence: sentenceAt(answer, match.index) });
    }
  }

  const known = numbersIn(typeof evidence === 'string' ? evidence : '');
  const numbers = [];
  const numbersNotInEvidence = [];
  if (typeof answer === 'string') {
    for (const match of answer.matchAll(numberWithUnitPattern(extraUnits))) {
      const literal = match[1] ?? '';
      numbers.push(match[0]);
      if (!known.has(normalizeNumber(literal))) {
        numbersNotInEvidence.push({ kind: 'number-not-in-evidence', match: match[0], sentence: sentenceAt(answer, match.index) });
      }
    }
    for (const match of answer.matchAll(LITERAL_PATTERN)) {
      numbers.push(match[0]);
      if (!evidence.includes(match[0].replace(/^v/, ''))) {
        numbersNotInEvidence.push({ kind: 'number-not-in-evidence', match: match[0], sentence: sentenceAt(answer, match.index) });
      }
    }
  }
  return { absolutes, numbersNotInEvidence, numbers };
}

/**
 * 把扫描结果压成一个 0..1 的"无出处"强度，方便喂给判断层：
 * 无出处的数字声明越多、越没证据垫底，值越高。
 * 没有任何数字声明（也没绝对词）时返回 0，不无中生有。
 */
export function claimGapScore(result) {
  const n = (result?.numbersNotInEvidence?.length ?? 0) + (result?.absolutes?.length ?? 0);
  if (n === 0) return 0;
  return Math.min(1, 0.3 + n * 0.15);
}
