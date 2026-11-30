/**
 * v7-mind 内核自检（node kernel.test.js）
 * 无依赖：只用 node:assert 与 node:process。断言失败即非零退出。
 */
import assert from 'node:assert/strict';
import {
  CONFIG,
  STATE_VERSION,
  advanceSymbol,
  buildReminder,
  clamp,
  computeFourDim,
  computeThresholds,
  describeEngineStats,
  dot,
  emaUpdate,
  endTurn,
  foldEvent,
  initialMindState,
  mindSchema,
  reminderDue,
  riverStep,
  sign,
  summarize,
} from './kernel.js';

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

ok('L/S 算子', () => {
  assert.equal(dot([1, 2], [0.5, 0.5]), 1.5);
  assert.equal(sign(5, 3), 1);
  assert.equal(sign(1, 3), -1);
  assert.equal(sign(3, 3), 0);
  assert.equal(clamp(9, 0, 1), 1);
});

ok('ema_update', () => {
  assert.equal(emaUpdate(0, 1, 0.1), 0.1);
  assert.equal(emaUpdate(1, 0, 0.5), 0.5);
});

ok('初始状态是纯 JSON 且通过 schema', () => {
  const s = initialMindState();
  assert.equal(s.v, STATE_VERSION);
  const clone = JSON.parse(JSON.stringify(s));
  assert.equal(mindSchema.parse(clone), clone);
  assert.equal(mindSchema.safeParse(clone).success, true);
  assert.equal(mindSchema.safeParse({ ...clone, tick: 'x' }).success, false);
  assert.equal(mindSchema.safeParse({ ...clone, v: 99 }).success, false);
  assert.equal(mindSchema.safeParse(null).success, false);
});

ok('无关事件返回同一引用（Object.is）', () => {
  const s = initialMindState();
  const same = foldEvent(s, { type: 'user/message', data: {} });
  assert.equal(same, s);
  const same2 = foldEvent(s, { type: 'step/start', data: { turn: 1, step: 1 } });
  assert.equal(same2, s);
});

ok('tool/call → tool/result(error) 加热对应工具段', () => {
  let s = initialMindState();
  s = foldEvent(s, { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{}' } });
  assert.equal(s.calls.c1, 'bash');
  const before = s;
  s = foldEvent(s, {
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', isError: true }, error: { name: 'E', code: 'E1' } },
  });
  assert.notEqual(s, before);
  assert.equal(s.fail, 1);
  assert.equal(s.vapor.bash, 1);
  assert.equal(s.ok, 0);
});

ok('成功会降温（coolOnSuccess）', () => {
  let s = initialMindState();
  s.vapor = { bash: 4 };
  s = foldEvent(s, { type: 'tool/call', data: { callId: 'c2', name: 'bash' } });
  s = foldEvent(s, { type: 'tool/result', data: { message: { toolCallId: 'c2' } } });
  assert.equal(s.ok, 1);
  assert.equal(s.vapor.bash, 4 * CONFIG.river.coolOnSuccess);
});

ok('OPS 软错误也识别为失败（status:error / 非零退出码）', () => {
  let s = initialMindState();
  // status:"error" 软错误（ops_inspect_local_file 的 NOT_FOUND 之类）
  s = foldEvent(s, { type: 'tool/call', data: { callId: 's1', name: 'ops_inspect_local_file' } });
  s = foldEvent(s, {
    type: 'tool/result',
    data: { message: { toolCallId: 's1', content: [{ type: 'text', text: '{"status":"error","error":{"code":"NOT_FOUND"}}' }] } },
  });
  assert.equal(s.fail, 1, 'status:error 应记为失败');

  // 非零退出码（ops_bash 的 exit 1）
  s = foldEvent(s, { type: 'tool/call', data: { callId: 's2', name: 'ops_bash' } });
  s = foldEvent(s, {
    type: 'tool/result',
    data: { message: { toolCallId: 's2', content: [{ type: 'text', text: '(no output)\n[exit code: 1]' }] } },
  });
  assert.equal(s.fail, 2, '非零退出码应记为失败');

  // 零退出码 / 正常文本不算失败
  s = foldEvent(s, { type: 'tool/call', data: { callId: 's3', name: 'ops_bash' } });
  s = foldEvent(s, {
    type: 'tool/result',
    data: { message: { toolCallId: 's3', content: [{ type: 'text', text: 'done\n[exit code: 0]' }] } },
  });
  assert.equal(s.ok, 1, '零退出码应记为成功');
  assert.equal(s.fail, 2, '零退出码不应再记失败');
});

ok('未知工具结果不归段，但仍记成败', () => {
  let s = initialMindState();
  s = foldEvent(s, { type: 'tool/result', data: { message: { toolCallId: 'nope', isError: true } } });
  assert.equal(s.fail, 1);
  assert.deepEqual(s.vapor, {});
});

ok('call 映射表有界', () => {
  let s = initialMindState();
  for (let i = 0; i < CONFIG.callMapSize + 10; i += 1) {
    s = foldEvent(s, { type: 'tool/call', data: { callId: `c${i}`, name: 'bash' } });
  }
  assert.equal(Object.keys(s.calls).length, CONFIG.callMapSize);
  assert.equal(s.calls.c0, undefined);
});

ok('turn/end 推进一格：tick+1、相位+omega、四维和=1', () => {
  let s = initialMindState();
  s = endTurn(s, 'completed');
  assert.equal(s.tick, 1);
  assert.ok(Math.abs(s.phase - CONFIG.omega) < 1e-9);
  const sum = s.fourDim.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6, `fourDim sum=${sum}`);
  assert.equal(s.lastReason, 'completed');
  assert.equal(JSON.parse(JSON.stringify(s)).tick, 1);
});

ok('四维：失败多 → world 升高；成功多 → knowledge 升高', () => {
  const bad = computeFourDim({ ok: 0, fail: 10, pitfalls: 0, hotTools: 0 }, 0);
  const good = computeFourDim({ ok: 10, fail: 0, pitfalls: 0, hotTools: 0 }, 0);
  assert.ok(bad[0] > good[0], `world ${bad[0]} vs ${good[0]}`);
  assert.ok(good[1] > bad[1], `knowledge ${good[1]} vs ${bad[1]}`);
});

ok('阈值：世界主导 → 自省变迟钝（阈值升高）；自我主导 → 变敏感', () => {
  const base = CONFIG.threshold.introspection;
  const world = computeThresholds([1, 0, 0, 0], 0);
  const self = computeThresholds([0, 0, 1, 0], 0);
  assert.ok(world.introspection > base, `world=${world.introspection}`);
  assert.ok(self.introspection < base, `self=${self.introspection}`);
  // 单空间限幅 ≤ ±50% 基准
  for (const v of [...Object.values(world), ...Object.values(self)]) {
    assert.ok(Number.isFinite(v) && v > 0);
  }
  const big = computeThresholds([1, 0, 0, 0], 0);
  assert.ok(big.introspection <= base * 1.5 + 1e-9);
});

ok('阈值：摆幅大 → 总预算下降（应激抑制）', () => {
  const calm = computeThresholds([1, 0, 0, 0], 0, { ...CONFIG, swingAmp: 0.1 });
  const storm = computeThresholds([1, 0, 0, 0], Math.PI / 2, { ...CONFIG, swingAmp: 1.8 });
  // 平静时偏移更大（预算 0.98），风暴时被压小（预算 0.64）
  assert.ok(calm.introspection > storm.introspection, `calm=${calm.introspection} storm=${storm.introspection}`);
});

ok('河道：蒸发 + 降雨真的排掉压力', () => {
  const s = initialMindState();
  s.vapor = { bash: 5 };
  const r = riverStep(s);
  assert.ok(r.vaporTotal < 5, '蒸发没生效');
  assert.ok(r.rain > 0, '没降雨');
  assert.ok(r.vaporTotalAfterRain <= CONFIG.river.rainAt + 1e-6, `残余压力 ${r.vaporTotalAfterRain}`);
  // 降雨把总压力排到 rainAt：下一 turn 蒸发后自然低于门槛，不会连续降雨
  assert.ok(Math.abs(r.vaporTotalAfterRain - CONFIG.river.rainAt) < 1e-6, '排得不够干净');

  const quiet = riverStep({ ...s, vapor: { bash: 1 } });
  assert.equal(quiet.rain, 0);
});

ok('核化：同一工具反复失败 → 一条坑，hits 累加', () => {
  let s = initialMindState();
  for (let i = 0; i < CONFIG.river.nucleateAt; i += 1) {
    s = foldEvent(s, { type: 'tool/call', data: { callId: `k${i}`, name: 'bash' } });
    s = foldEvent(s, { type: 'tool/result', data: { message: { toolCallId: `k${i}`, isError: true } } });
  }
  assert.equal(s.pitfalls.length, 1);
  assert.equal(s.pitfalls[0].tool, 'bash');
  assert.equal(s.pitfalls[0].hits, CONFIG.river.nucleateAt);

  for (let i = 0; i < CONFIG.river.nucleateAt; i += 1) {
    s = foldEvent(s, { type: 'tool/call', data: { callId: `m${i}`, name: 'bash' } });
    s = foldEvent(s, { type: 'tool/result', data: { message: { toolCallId: `m${i}`, isError: true } } });
  }
  assert.equal(s.pitfalls.length, 1, '同一工具不该出现两条坑');
  assert.equal(s.pitfalls[0].hits, CONFIG.river.nucleateAt * 2);
});

ok('提醒：只有热坑才提醒，且文本 ≤ 预算、确定性', () => {
  let s = initialMindState();
  assert.equal(buildReminder(s), '');
  assert.equal(reminderDue(s), false);

  for (let i = 0; i < CONFIG.river.nucleateAt; i += 1) {
    s = foldEvent(s, { type: 'tool/call', data: { callId: `p${i}`, name: 'bash' } });
    s = foldEvent(s, { type: 'tool/result', data: { message: { toolCallId: `p${i}`, isError: true } } });
  }
  s = endTurn(s, 'completed');
  const text = buildReminder(s);
  assert.ok(text.length > 0, '热坑没提醒');
  assert.ok(text.length <= CONFIG.reminder.maxChars, `超预算 ${text.length}`);
  assert.ok(text.includes('bash'));
  assert.equal(text, buildReminder(s), '不确定');
  assert.ok(!text.includes('{\u007b'), '正文不该有模板变量');

  // 冷掉之后不再提醒：推进 hotTurns+1 个 turn（期间不追加失败，且降雨已排压）
  for (let i = 0; i < CONFIG.reminder.hotTurns + 1; i += 1) s = endTurn(s, 'completed');
  assert.equal(buildReminder(s), '');
});

ok('符号四相态：assisted 攒 credit 到 solid，rejected 攒到蒸发', () => {
  let sym = { phase: 'gas', credit: 0, reject: 0 };
  sym = advanceSymbol(sym, 'assisted');
  assert.equal(sym.phase, 'liquid');
  sym = advanceSymbol(sym, 'assisted');
  assert.equal(sym.phase, 'solid');

  let bad = { phase: 'liquid', credit: 0, reject: 0 };
  bad = advanceSymbol(bad, 'rejected');
  bad = advanceSymbol(bad, 'rejected');
  assert.equal(bad.phase, 'gas');
});

ok('summarize 输出一行且不抛', () => {
  const line = summarize(endTurn(initialMindState(), 'completed'));
  assert.ok(line.includes('t=1'));
  assert.ok(line.length < 300);
});

ok('/v7 摘要：字段齐全时逐行列出，畸形输入不抛', () => {
  const stats = {
    turn: 9,
    ok: 91,
    fail: 6,
    tools: 48,
    rain: 0.24,
    rain_total: 0.48,
    four_dim: [0.02, 0.55, 0.09, 0.34],
    thresholds: { introspection: 1.13, ecology: 0.25, salience: 0.45, dream: 1.14 },
    vapor: { read: 2.4, bash: 0.5 },
    pitfalls: [{ tool: 'read', hits: 3, hot: true, hint: '先 glob 确认' }],
    route: { for: 'read', picks: [{ tool: 'glob', hits: 0.98 }] },
    reminder: 'X',
  };
  const text = describeEngineStats(stats);
  assert.ok(text.includes('t=9') && text.includes('目录 48'), text);
  assert.ok(text.includes('四维') && text.includes('阈值') && text.includes('河道'), text);
  assert.ok(text.includes('先 glob 确认'), '对策应显示');
  assert.ok(text.includes('路由：read → `glob`'), text);
  assert.ok(text.includes('提醒：X'), text);
  assert.ok(!text.includes('{"'), '不该把原始 JSON 甩出来');

  // 情绪观测：两套坐标并排显示；老状态（没有 emotion 字段）不显示、不报错
  const withEmo = describeEngineStats({
    ...stats,
    emotion: {
      pad: { vec: [-0.3, 0.9, -0.2], octant: '-+-', label: '焦虑', intensity: 0.62 },
      thr: { vec: [0.2, -0.8, 0.6], octant: '+-+', label: '自省↑生态↓显著↑', intensity: 0.58 },
      vol: { v: 0.41, sign: '+', cell: '-+-+' },
    },
  });
  assert.ok(withEmo.includes('情绪：PAD 焦虑(−+−) 强度 0.62'), withEmo);
  assert.ok(withEmo.includes('V +0.41（趋近）'), withEmo);
  assert.ok(withEmo.includes('阈值偏移 自省↑生态↓显著↑ 强度 0.58'), withEmo);
  assert.ok(!text.includes('情绪：'), '没有 emotion 字段时不该凭空长出一行');

  // 性格层：矩阵慢记忆
  const withMatrix = describeEngineStats({
    ...stats,
    matrix: { n_updates: 12, shape_stability: 0.86, features: [0.13, 0.0, 0.33, 0.07] },
  });
  assert.ok(withMatrix.includes('性格：稳定 · 形状 0.86'), withMatrix);
  assert.ok(withMatrix.includes('特征 0.13/0.00/0.33/0.07'), withMatrix);
  assert.ok(!text.includes('性格：'), '没有 matrix 字段时不该凭空长出一行');

  // 趋势：最近几格的走向
  const withHistory = describeEngineStats({
    ...stats,
    history: [
      { t: 20, p: 0.2, a: -1.0, d: 0.0 },
      { t: 21, p: 0.4, a: -0.8, d: 0.1 },
      { t: 22, p: 0.6, a: -0.5, d: 0.1 },
    ],
  });
  assert.ok(withHistory.includes('趋势：P 0.20→0.60↑'), withHistory);
  assert.ok(withHistory.includes('近 3 格'), withHistory);
  assert.ok(!text.includes('趋势：'), '没有 history 时不该长出一行');

  // 梦：目标距离与验证次数
  const withDream = describeEngineStats({
    ...stats,
    dream: { target: [0.12, 0.08], amplitude: 0.31, validated: 2 },
  });
  assert.ok(withDream.includes('梦：目标(0.12,0.08) · 振幅 0.31 · 已验证 2 次'), withDream);

  // 情绪记忆：压缩比与最近一段情节
  const withMemory = describeEngineStats({
    ...stats,
    memory: {
      events: 37, episodes: 5, compression: 7.4, carried: 0, hints: 2,
      last: { kind: 'pit', tool: 'read', oct: '-+-', count: 12 },
    },
  });
  assert.ok(withMemory.includes('37 事压成 5 段（7.40×）'), withMemory);
  assert.ok(withMemory.includes('最近 read·失败(-+-)×12'), withMemory);
  assert.ok(withMemory.includes('继承对策 2'), withMemory);
  assert.ok(!text.includes('记忆：'), '没有 memory 字段时不该长出一行');

  // 他者记忆：与自我记忆分开显示
  const withPartner = describeEngineStats({
    ...stats,
    partner: { n: 42, len: 18, corr: 0.12, conf: 0.3, rep: 0.05 },
  });
  assert.ok(withPartner.includes('他者：共 42 条 · 均 18.00 字 · 纠正 12% · 确认 30%'), withPartner);

  // 自省：归因与预算
  const withDoubt = describeEngineStats({
    ...stats,
    judgement: { self_doubt: { kind: 'AM_I_TOO_STRICT', doubts: 3, false_alarms: 1, budget: 1.2 } },
  });
  assert.ok(withDoubt.includes('自省：太严 · 已 3 次 · 误报 1 · 预算 1.20'), withDoubt);

  // 清醒：置信度与"有没有证据"
  const blind = describeEngineStats({
    ...stats,
    judgement: { confidence: 0.5, evidence: 0, unverified: true,
                 self_doubt: { events: 0, false_alarms: 0 }, anchor: { impacts: 0, rejection_rate: 0 } },
  });
  assert.ok(blind.includes('清醒：置信 0.50 · 还没有证据'), blind);
  const withSanity = describeEngineStats({
    ...stats,
    judgement: { confidence: 0.75, evidence: 1, unverified: false,
                 self_doubt: { events: 0, false_alarms: 0 }, anchor: { impacts: 3, rejection_rate: 0.33 } },
  });
  assert.ok(withSanity.includes('清醒：置信 0.75 · 证据 1 端（自省 0 · 锚点 3）'), withSanity);

  // 判断层合并：judgement 是唯一出口，读同一份数据
  const merged = describeEngineStats({
    ...stats,
    judgement: {
      confidence: 0.8, evidence: 2, unverified: false,
      self_doubt: { kind: 'WORLD_IS_CHANGING', doubts: 2, false_alarms: 1, budget: 0.8, events: 2 },
      anchor: { impacts: 5, rejection_rate: 0.2 },
      dream: { worked: 1, failed: 0 },
      feedback: { ok: 3, fail: 0, last_ok: 5, last_fail: 0 },
    },
  });
  assert.ok(merged.includes('清醒：置信 0.80 · 证据 2 端（自省 2 · 锚点 5）'), merged);
  assert.ok(merged.includes('自省：世界变了 · 已 2 次 · 误报 1 · 预算 0.80'), merged);

  // 已修的坑：显示"已修"，不再显示"还热"
  const fixed = describeEngineStats({
    ...stats,
    pitfalls: [{ tool: 'read', hits: 3, hot: true, unresolved: false, hint: '' }],
  });
  assert.ok(fixed.includes('`read` 3 次·已修'), fixed);

  // 空/畸形
  assert.equal(typeof describeEngineStats(null), 'string');
  assert.equal(typeof describeEngineStats({}), 'string');
  assert.equal(typeof describeEngineStats({ vapor: null, pitfalls: 'x', route: 7 }), 'string');
  assert.ok(describeEngineStats({}).includes('不提醒'));

  // 沉默要给理由：冷掉的坑不该只写一句"不提醒"就完事
  const cold = describeEngineStats({
    turn: 16, rain: 0, vapor: { read: 1.3 },
    pitfalls: [{ tool: 'read', hits: 3, hot: false, hint: '先 glob 确认' }],
    reminder: '',
  });
  assert.ok(cold.includes('`read` 已冷却'), cold);
  assert.ok(cold.includes('把坑烧热'), cold);
});

ok('连续 200 个 turn 状态仍是纯 JSON 且 schema 通过', () => {
  let s = initialMindState();
  for (let i = 0; i < 200; i += 1) {
    s = foldEvent(s, { type: 'tool/call', data: { callId: `z${i}`, name: i % 3 === 0 ? 'bash' : 'read' } });
    s = foldEvent(s, {
      type: 'tool/result',
      data: { message: { toolCallId: `z${i}`, isError: i % 4 === 0 } },
    });
    s = endTurn(s, 'completed');
  }
  const clone = JSON.parse(JSON.stringify(s));
  assert.equal(mindSchema.safeParse(clone).success, true);
  assert.equal(clone.tick, 200);
  assert.ok(Object.keys(clone.calls).length <= CONFIG.callMapSize);
  assert.ok(clone.pitfalls.length <= CONFIG.symbol.maxSymbols);
});

console.log(`\n${passed} 组断言全部通过 ✓`);
