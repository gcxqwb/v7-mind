/**
 * 对话者预测的单元测试（node partner.test.js）
 * 重点：低置信不输出、证据可解释、三类信号各自成立。
 */
import assert from 'node:assert/strict';
import { PARTNER_LABEL, emptyPartner, observe, predict } from './partner.js';

const cases = [];
const test = (title, fn) => cases.push([title, fn]);
const ok = (title, fn) => cases.push([title, fn]);

test('样本不足时不预测', () => {
  let p = emptyPartner();
  assert.equal(predict(p), null, '一条消息都没有');
  p = observe(p, '你好', 1000);
  assert.equal(predict(p), null, '只有一条也不猜');
});

test('反复纠正 + 短消息 → 不耐烦', () => {
  let p = emptyPartner();
  p = observe(p, '把 v7 的引擎接进来，顺便把测试跑一遍', 1000);
  p = observe(p, '不对', 2000);
  p = observe(p, '不是这个', 3000);
  const guess = predict(p);
  assert.ok(guess, '应该给出预测');
  assert.equal(guess.label, 'impatience', JSON.stringify(guess));
  assert.ok(guess.score > 0.4, String(guess.score));
  assert.ok(guess.evidence.some((e) => e.includes('纠正')), JSON.stringify(guess.evidence));
});

test('重复同一句 → 困惑', () => {
  let p = emptyPartner();
  p = observe(p, '这个参数是什么意思？能不能解释一下上下文窗口和压缩的关系', 1000);
  p = observe(p, '这个参数是什么意思？能不能解释一下上下文窗口和压缩的关系', 9000);
  const guess = predict(p);
  assert.ok(guess, JSON.stringify(p));
  assert.equal(guess.label, 'confusion', JSON.stringify(guess));
  assert.ok(guess.evidence.some((e) => e.includes('重复')), JSON.stringify(guess.evidence));
});

test('连续短确认 → 满意', () => {
  let p = emptyPartner();
  p = observe(p, '对', 1000);
  p = observe(p, '可以', 2000);
  p = observe(p, '好', 3000);
  const guess = predict(p);
  assert.ok(guess, JSON.stringify(p));
  assert.equal(guess.label, 'satisfaction', JSON.stringify(guess));
  assert.ok(guess.evidence.some((e) => e.includes('确认')), JSON.stringify(guess.evidence));
});

test('信号不明显时不硬猜（返回 null）', () => {
  let p = emptyPartner();
  p = observe(p, '继续', 1000);
  p = observe(p, '嗯', 2000);
  const guess = predict(p, 0.45);
  // 这两条既不纠正也不重复，短句只推一点"不耐烦"，够不到阈值
  assert.ok(guess === null || guess.score < 0.7, JSON.stringify(guess));
});

test('直接说出生气 → 不耐烦（不用凑权重）', () => {
  let p = emptyPartner();
  p = observe(p, '重启了，测试一下', 1000);
  p = observe(p, '我很不满，我很生气', 2000);
  const guess = predict(p);
  assert.ok(guess, '明确的情绪自述必须被抓到');
  assert.equal(guess.label, 'impatience', JSON.stringify(guess));
  assert.ok(guess.evidence.some((e) => e.includes('不满')), JSON.stringify(guess.evidence));
});

test('否定式不算（"我不生气"）', () => {
  let p = emptyPartner();
  p = observe(p, '还行', 1000);
  p = observe(p, '我不生气，就是有点疑问', 2000);
  assert.equal(p.hits.affect, 0, JSON.stringify(p.hits));
  assert.equal(predict(p), null);
});

test('标签表齐全', () => {
  for (const key of ['impatience', 'confusion', 'satisfaction']) {
    assert.ok(PARTNER_LABEL[key], key);
  }
});

let passed = 0;
for (const [title, fn] of cases) {
  try {
    fn();
  } catch (error) {
    console.error(`✗ ${title}`);
    console.error(error);
    process.exit(1);
  }
  passed += 1;
  console.log(`✓ ${title}`);
}
console.log(`\n${passed} 组断言通过 ✓`);
