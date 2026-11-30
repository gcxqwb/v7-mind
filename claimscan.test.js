/**
 * claimscan 单元测试：数字声明对账（吸收自 dsh-second-angle 的确定性机制）。
 * 跑法：node claimscan.test.js
 */
import assert from 'node:assert/strict';
import { scanAnswer, normalizeNumber, claimGapScore } from './claimscan.js';

const cases = [];
const test = (title, fn) => cases.push([title, fn]);
const check = (title, cond, detail = '') => {
  if (!cond) throw new Error(`✗ ${title} ${detail}`);
  console.log(`✓ ${title}`);
};

test('normalizeNumber：1,024 / 1024 / 1024.0 归一化相等', () => {
  check('千分位与整数归一化', normalizeNumber('1,024') === '1024' && normalizeNumber('1024') === '1024');
  check('小数尾零归一化', normalizeNumber('1024.0') === '1024');
  check('非标准空格也归一化', normalizeNumber('1\u202f024') === '1024');
});

test('数字声明：工具输出里有的数字 → 不出警', () => {
  const evidence = 'Found 23 errors across 5 files. Latest version 2.4.1.';
  const answer = '我看到 23 个 errors，覆盖 5 个 files，版本 2.4.1。';
  const r = scanAnswer(answer, evidence);
  check('有出处数字不报无出处', r.numbersNotInEvidence.length === 0, JSON.stringify(r.numbersNotInEvidence));
});

test('数字声明：编造的数字 → 标记无出处', () => {
  const evidence = 'Found 3 errors.';
  const answer = '本次修复了 23 errors。';
  const r = scanAnswer(answer, evidence);
  check('23 无出处（证据只有 3）',
    r.numbersNotInEvidence.some((f) => f.match.includes('23')), JSON.stringify(r.numbersNotInEvidence));
});

test('裸数字（不带单位）不抓——防误报', () => {
  // 23 个、88 条这类不带单位的数字，任何一个都可能恰好出现在无关文本里，
  // 抓它会误报。scanner 只抓"带单位/版本号/日期"的数字。
  const r = scanAnswer('本次修复了 23 个错误。', 'Found 3 errors.');
  check('裸数字 23 不报无出处', r.numbersNotInEvidence.length === 0, JSON.stringify(r.numbersNotInEvidence));
});

test('版本号 / 日期：按原文比对', () => {
  const evidence = 'version 2.4.1 released on 2026-09-30';
  const r = scanAnswer('现在是 2.4.1，发布于 2026-09-30', evidence);
  check('版本与日期有出处', r.numbersNotInEvidence.length === 0, JSON.stringify(r.numbersNotInEvidence));
  const r2 = scanAnswer('现在是 3.0.0', evidence);
  check('编造版本 3.0.0 无出处', r2.numbersNotInEvidence.some((f) => f.match === '3.0.0'), JSON.stringify(r2.numbersNotInEvidence));
});

test('绝对词：全称断言被抓到', () => {
  const r = scanAnswer('我检查了 all 文件，everything 都通过了。', '');
  check('all / everything 进 absolutes',
    r.absolutes.some((f) => f.match.toLowerCase() === 'all') && r.absolutes.some((f) => f.match.toLowerCase() === 'everything'),
    JSON.stringify(r.absolutes));
});

test('没有数字声明也没有绝对词 → claimGapScore 为 0', () => {
  const r = scanAnswer('任务完成了，没有异常。', 'task output here');
  check('无声明不无中生有', claimGapScore(r) === 0, JSON.stringify(r));
});

test('claimGapScore：无出处越多越高，封顶 1', () => {
  const r = scanAnswer('修复了 23 errors、12 files、99 warnings。', '只有 1 条输出');
  const s = claimGapScore(r);
  check('有多个无出处 → 分数 > 0.3', s > 0.3, `score=${s}`);
  check('分数封顶 1', s <= 1, `score=${s}`);
});

test('中文单位可用 extraUnits 扩展', () => {
  // 已知局限：单位后紧跟中文字（"88 条记录"）会被防误报边界挡住——
  // 单位必须后跟标点/空格/行尾才被认作"带单位数字"（与原版 scanner 同语义）。
  const evidence = '共 3 分钟';
  const r = scanAnswer('本次耗时 5 分钟，处理 88 条。', evidence, { extraUnits: ['条', '分钟'] });
  check('5 分钟无出处', r.numbersNotInEvidence.some((f) => f.match.includes('5')), JSON.stringify(r.numbersNotInEvidence));
  check('88 条无出处', r.numbersNotInEvidence.some((f) => f.match.includes('88')), JSON.stringify(r.numbersNotInEvidence));
});

let failed = 0;
for (const [title, fn] of cases) {
  try {
    await fn();
  } catch (error) {
    failed += 1;
    console.error(`✗ ${title}`);
    console.error(error.message);
  }
}
console.log(`\nclaimscan 断言 ${cases.length - failed}/${cases.length} 通过 ${failed ? '✗' : '✓'}`);
if (failed) process.exit(1);
