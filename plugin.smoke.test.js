/**
 * 假 cordis 环境下的桥接冒烟测试（node plugin.smoke.test.js）
 * 覆盖：投影、PromptContext、经 tools.execute 调 MCP 引擎、引擎故障降级、双会话隔离、卸载清理。
 */
import assert from 'node:assert/strict';
import { apply, inject, name } from './index.js';

const cases = [];
const test = (title, fn) => cases.push([title, fn]);

const TOOL = 'mcp__metabolism__tick';

/** 造一个最小 cordis ctx：投影按真驱动方式折叠，tools.execute 用假引擎返回内容 */
function makeCtx({ withProjections = true, withSystemPrompt = true, engine, catalog, subagents } = {}) {
  const log = [];
  const listeners = new Map();
  const pluginEffects = [];
  const defs = [];
  const contexts = [];
  const states = new Map();
  const timerCbs = [];
  const calls = [];
  const commandDefs = [];

  const tools = {
    async execute(input) {
      calls.push(input);
      if (!engine) throw new Error('engine unavailable');
      const results = engine(input.calls[0].arguments, input.calls[0].name);
      return { results, additionalContexts: [], concluded: true };
    },
  };
  if (catalog) {
    tools.definitions = () => catalog.map((t) => ({ name: t.name, description: t.desc ?? '' }));
  }

  const ctx = {
    logger: {
      info: (m) => log.push(['info', m]),
      warn: (m) => log.push(['warn', m]),
    },
    get(key) {
      if (key === 'tools') return tools;
      if (key === 'systemPrompt') return undefined;
      if (key === 'subagents') return subagents;
      if (key === 'timer') return { interval: (cb) => { timerCbs.push(cb); return () => {}; } };
      if (key === 'commands') {
        return {
          register(def) {
            commandDefs.push(def);
            return () => {};
          },
        };
      }
      return undefined;
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    effect(cb) {
      pluginEffects.push(cb);
      const off = cb();
      return typeof off === 'function' ? off : () => {};
    },
  };

  if (withProjections) {
    ctx.sessionProjections = {
      async register(def) {
        defs.push(def);
        return {
          stateOf: (session) => states.get(session.id) ?? def.init({}, 0),
          dispose: async () => {},
        };
      },
    };
  }

  function commit(session, event) {
    if (!defs.length) return;
    const def = defs[0];
    const state = states.get(session.id) ?? def.init({}, 0);
    states.set(session.id, def.apply(state, event));
  }

  function fire(event, payload) {
    const list = listeners.get(event) ?? [];
    return Promise.all(list.map((fn) => fn(payload)));
  }

  /** 两参数事件（tools/result、tools/pre-execute 都是 (a, b)） */
  function fire2(event, a, b) {
    const list = listeners.get(event) ?? [];
    return Promise.all(list.map((fn) => fn(a, b)));
  }

  function createAgent(id) {
    const session = { id };
    const agent = {
      id,
      session,
      ctx: {
        effect(cb) {
          const off = cb();
          return () => {
            if (typeof off === 'function') off();
          };
        },
      },
    };
    if (withSystemPrompt) {
      agent.ctx.systemPrompt = {
        context(opts) {
          contexts.push(opts);
          return () => {
            const at = contexts.indexOf(opts);
            if (at >= 0) contexts.splice(at, 1);
          };
        },
      };
    }
    return { agent, session };
  }

  async function createAndRegister(id) {
    const made = createAgent(id);
    await fire('agent/created', { agent: made.agent, source: 'user' });
    return made;
  }

  return { ctx, log, defs, contexts, states, timerCbs, calls, commandDefs, commit, fire, fire2, createAndRegister, pluginEffects };
}

/** 取某个 prompt 上下文本回合的正文（按 name 取，插件有两个上下文） */
function ctxText(box, key = 'v7mind') {
  const found = box.contexts.find((ctx) => ctx.name === key);
  return found ? found.text() : '';
}

/** 假引擎：返回一个包含 reminder 的 JSON 文本块 */
function engineReturning(reminder) {
  return (args) => {
    const payload = JSON.parse(args);
    return [{ content: [{ type: 'text', text: JSON.stringify({ ...payload, reminder, stats: true }) }] }];
  };
}

function failTool(session, box, tool, n) {
  for (let i = 0; i < n; i += 1) {
    const callId = `${tool}-${i}`;
    box.commit(session, { type: 'tool/call', data: { turn: 1, step: 1, callId, name: tool } });
    box.commit(session, {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: callId, isError: true } },
    });
  }
}

test('导出形状：name / inject', () => {
  assert.equal(name, 'v7-mind');
  assert.deepEqual(inject, ['sessionProjections']);
});

test('缺 sessionProjections 时不抛错，只告警', async () => {
  const box = makeCtx({ withProjections: false });
  await apply(box.ctx, {});
  assert.equal(box.defs.length, 0);
  assert.ok(box.log.some(([lvl, m]) => lvl === 'warn' && m.includes('投影注册失败')));
});

test('注册 host-only 投影 + agent 上的三个 PromptContext（提醒/语气/复核）', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  assert.equal(box.defs.length, 1);
  assert.equal(box.defs[0].key, 'v7mind');
  assert.equal(box.defs[0].wire, undefined);
  await box.createAndRegister('s1');
  assert.equal(box.contexts.length, 3);
  const mind = box.contexts.find((ctx) => ctx.name === 'v7mind');
  const tone = box.contexts.find((ctx) => ctx.name === 'v7tone');
  const check = box.contexts.find((ctx) => ctx.name === 'v7delegate');
  assert.ok(mind && tone && check, '应注册 v7mind / v7tone / v7delegate 三个上下文');
  assert.equal(mind.order, 900);
  assert.equal(tone.order, 901);
  assert.equal(check.order, 902);
  assert.equal(mind.interpolate, false);
  assert.equal(tone.interpolate, false);
});

test('平静时正文为空，且不调引擎（没有回合结束）', async () => {
  const box = makeCtx({ engine: engineReturning('X') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(box.calls.length, 0);
  assert.equal(ctxText(box), '');
});

test('失败回合后：经 tools.execute 调 MCP 工具，注入引擎的提醒', async () => {
  const box = makeCtx({ engine: engineReturning('ENGINE-REMINDER') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');

  failTool(session, box, 'read_file', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });

  assert.equal(box.calls.length, 1, '应该调用一次引擎');
  const call = box.calls[0];
  assert.equal(call.calls.length, 1);
  assert.equal(call.calls[0].name, TOOL, '工具名应是 MCP 桥接名');
  assert.equal(call.calls[0].type, 'tool-call');
  const passed = JSON.parse(call.calls[0].arguments);
  assert.equal(passed.session, 's1', 'payload 应带会话 id');
  assert.equal(passed.turn, 1);
  assert.deepEqual(passed.tools, [{ name: 'read_file', ok: false }, { name: 'read_file', ok: false }, { name: 'read_file', ok: false }]);
  assert.equal(ctxText(box), 'ENGINE-REMINDER', '应注入引擎的提醒');
});

test('同一回合不重复调引擎', async () => {
  const box = makeCtx({ engine: engineReturning('R') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'bash', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(box.calls.length, 1, '同一 tick 只该调一次');
});

test('引擎说不用提醒时，就不提醒（引擎优先于本地内核）', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'bash', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(ctxText(box), '', '引擎给了空提醒，不该用内核兜底');
});

test('表达自检：已修的坑被说成"未解决" → 压住不说', async () => {
  const engine = (args) => {
    const payload = JSON.parse(args);
    const reminder = '[v7·心智] t=1 降水 0.1；`read` 未解决失败压力 2.0（累计 3 次）。';
    const stats = {
      ...payload,
      reminder,
      pitfalls: [{ tool: 'read', hits: 3, hot: true, unresolved: false, hint: '' }],
    };
    return [{ content: [{ type: 'text', text: JSON.stringify(stats) }] }];
  };
  const box = makeCtx({ engine });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'read', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(ctxText(box), '', '没依据的话不该出门');
});

test('表达自检：坑真的还没解决时照常说', async () => {
  const engine = (args) => {
    const payload = JSON.parse(args);
    const reminder = '[v7·心智] t=1 降水 0.1；`read` 未解决失败压力 2.0（累计 3 次）。';
    const stats = {
      ...payload,
      reminder,
      pitfalls: [{ tool: 'read', hits: 3, hot: true, unresolved: true, hint: '' }],
    };
    return [{ content: [{ type: 'text', text: JSON.stringify(stats) }] }];
  };
  const box = makeCtx({ engine });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'read', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.ok(ctxText(box).includes('未解决'), '有证据就该提醒');
});

test('引擎不可用 → 降级本地内核，仍然能提醒', async () => {
  const box = makeCtx(); // 没有 engine：execute 抛错
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'bash', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  const text = ctxText(box);
  assert.ok(text.includes('v7·心智'), `应降级到本地内核：${text}`);
  assert.ok(text.includes('bash'), text);
  assert.ok(box.log.some(([lvl, m]) => lvl === 'warn' && m.includes('退回本地内核')));
});

test('定时泵也能推进引擎（事件钩子失效时的兜底）', async () => {
  const box = makeCtx({ engine: engineReturning('PUMPED') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'bash', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(box.timerCbs.length, 1, '应注册一个定时泵');
  await box.timerCbs[0]();
  assert.equal(box.calls.length, 1);
  assert.equal(ctxText(box), 'PUMPED');
});

test('两个会话各自推进，互不覆盖', async () => {
  const box = makeCtx({ engine: engineReturning('R') });
  await apply(box.ctx, {});
  const a = await box.createAndRegister('a');
  const b = await box.createAndRegister('b');
  failTool(a.session, box, 'bash', 3);
  box.commit(a.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  box.commit(b.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.timerCbs[0]();
  assert.equal(box.calls.length, 2, '两个会话各调一次');
  const mindContexts = box.contexts.filter((ctx) => ctx.name === 'v7mind');
  assert.equal(mindContexts[0].text(), 'R');
  assert.equal(mindContexts[1].text(), 'R');
});

test('工具目录：目录变了才推送，且先于 tick', async () => {
  const box = makeCtx({
    catalog: [
      { name: 'read', desc: '读文件' },
      { name: 'glob', desc: '按路径找' },
    ],
    engine: (args) => {
      const payload = JSON.parse(args);
      const isCatalog = Array.isArray(payload.tools) && payload.tools.some((t) => typeof t.desc === 'string');
      const body = isCatalog
        ? { ok: true, n: payload.tools.length, changed: true }
        : { ...payload, reminder: 'ROUTED' };
      return [{ content: [{ type: 'text', text: JSON.stringify(body) }] }];
    },
  });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'read', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });

  assert.equal(box.calls.length, 2, '应先 set_tools 再 tick');
  assert.equal(box.calls[0].calls[0].name, 'mcp__metabolism__set_tools');
  const pushed = JSON.parse(box.calls[0].calls[0].arguments);
  assert.equal(pushed.session, 's1');
  assert.deepEqual(pushed.tools.map((t) => t.name), ['read', 'glob']);
  assert.equal(box.calls[1].calls[0].name, TOOL);

  failTool(session, box, 'read', 1);
  box.commit(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(box.calls.length, 3, '目录没变，第二回合只该调 tick');
});

test('routing: false 时不推目录', async () => {
  const box = makeCtx({
    catalog: [{ name: 'read', desc: '读文件' }],
    engine: engineReturning('R'),
  });
  await apply(box.ctx, { routing: false });
  const { session } = await box.createAndRegister('s1');
  failTool(session, box, 'read', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(box.calls.length, 1, '关掉软路由就只调 tick');
  assert.equal(box.calls[0].calls[0].name, TOOL);
});

test('/v7 命令：看状态、写对策、重置，全都不经过模型', async () => {
  const stats = {
    turn: 3,
    ok: 5,
    fail: 2,
    tools: 2,
    rain: 0.2,
    rain_total: 0.2,
    four_dim: [0.1, 0.2, 0.3, 0.4],
    thresholds: { introspection: 1.1, ecology: 0.4, salience: 0.3, dream: 1.0 },
    vapor: { read: 1.5 },
    pitfalls: [{ tool: 'read', hits: 3, hot: true, hint: '' }],
    route: { for: 'read', picks: [{ tool: 'glob', hits: 0.9 }] },
    reminder: 'ENGINE',
  };
  const block = (text) => ({ content: [{ type: 'text', text }] });
  const box = makeCtx({
    engine: (args, name) => {
      if (name === 'mcp__metabolism__get_state') return [block(JSON.stringify(stats))];
      if (name === 'mcp__metabolism__note') return [block(JSON.stringify({ ok: true, tool: 'read', hint: 'x' }))];
      if (name === 'mcp__metabolism__reset') return [block(JSON.stringify({ turn: 0 }))];
      return [block(JSON.stringify({ reminder: '' }))];
    },
  });
  await apply(box.ctx, {});
  assert.equal(box.commandDefs.length, 1, '应注册一个命令');
  const def = box.commandDefs[0];
  assert.equal(def.name, 'v7');

  const agent = { id: 's1', session: { id: 's1' } };

  const state = await def.handler({ agent, rawInput: '' });
  assert.equal(state.kind, 'success');
  assert.ok(state.text.includes('t=3'), state.text);
  assert.ok(state.text.includes('路由：read'), state.text);
  assert.equal(box.calls[box.calls.length - 1].calls[0].name, 'mcp__metabolism__get_state');

  const noted = await def.handler({ agent, rawInput: 'note read 先 glob 确认再读' });
  assert.equal(noted.kind, 'success');
  assert.ok(noted.text.includes('先 glob 确认再读'), noted.text);
  const noteArgs = JSON.parse(box.calls[box.calls.length - 1].calls[0].arguments);
  assert.deepEqual(noteArgs, { session: 's1', tool: 'read', hint: '先 glob 确认再读' });

  const bad = await def.handler({ agent, rawInput: 'note' });
  assert.equal(bad.kind, 'error');

  const reset = await def.handler({ agent, rawInput: 'reset' });
  assert.equal(reset.kind, 'success');
  assert.equal(box.calls[box.calls.length - 1].calls[0].name, 'mcp__metabolism__reset');

  const help = await def.handler({ agent, rawInput: 'help' });
  assert.ok(help.text.includes('/v7 note'), help.text);

  const noAgent = await def.handler({ agent: null, rawInput: '' });
  assert.equal(noAgent.kind, 'error');
});

test('command: false 时不注册命令', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, { command: false });
  assert.equal(box.commandDefs.length, 0);
});

test('同一提醒不每回合重复注入（内容变了立刻说）', async () => {
  const block = (text) => ({ content: [{ type: 'text', text }] });
  let hint = '';
  const box = makeCtx({
    engine: (args, name) => {
      if (name === 'mcp__metabolism__set_tools') return [block(JSON.stringify({ ok: true }))];
      return [
        block(
          JSON.stringify({
            turn: 1,
            ok: 1,
            fail: 1,
            pitfalls: [{ tool: 'bash', hits: 3, hot: true, hint }],
            route: null,
            reminder: `R-${hint}`,
          }),
        ),
      ];
    },
  });
  await apply(box.ctx, { repeatTurns: 2 });
  const { session } = await box.createAndRegister('s1');
  const turn = async (n) => {
    failTool(session, box, 'bash', 1);
    box.commit(session, { type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } });
    await box.fire('turn/end', { agent: { id: 's1', session } });
    return ctxText(box);
  };

  assert.equal(await turn(1), 'R-');
  assert.equal(await turn(2), '', '相同建议应被压住');
  assert.equal(await turn(3), 'R-', '超过 repeatTurns 再提一次');
  hint = '先确认参数';
  assert.equal(await turn(4), 'R-先确认参数', '内容变了立刻说');
});

test('本地内核兜底也去重（同一句话不刷屏）', async () => {
  const box = makeCtx(); // 没有 engine → 用内核
  await apply(box.ctx, { repeatTurns: 2, reminder: { hotTurns: 5 } });
  const { session } = await box.createAndRegister('s1');

  failTool(session, box, 'bash', 3);
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  const first = ctxText(box);
  assert.ok(first.includes('v7·心智'), first);

  box.commit(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.equal(ctxText(box), '', '同一建议第二回合应被压住');

  box.commit(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.ok(ctxText(box).includes('v7·心智'), '过了 repeatTurns 应再提一次');
});

test('语气：只在档位变化时注入，回落时补一句恢复', async () => {
  let pad = [0.2, 0.8, 0.0]; // 高唤醒 → 偏紧
  const box = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({ ...payload, reminder: '', emotion: { pad: { vec: pad } } }),
        }],
      }];
    },
  });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  const step = async (n) => {
    box.commit(session, { type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } });
    await box.fire('turn/end', { agent: { id: 's1', session } });
    return ctxText(box, 'v7tone');
  };

  assert.ok((await step(1)).includes('更短'), '压力高时应注入表达指令');
  assert.equal(await step(2), '', '档位没变就不重复说');
  pad = [0.2, -0.6, 0.0];
  assert.ok((await step(3)).includes('恢复'), '回落到平稳时要补一句恢复');
  assert.equal(await step(4), '', '平稳之后不再啰嗦');
});

test('语气：卡顿档位、无读数不干预、style:false 全关', async () => {
  let pad = [-0.5, 0.8, -0.3]; // 低愉悦 + 高唤醒 → 卡顿
  const engine = (args) => {
    const payload = JSON.parse(args);
    return [{
      content: [{
        type: 'text',
        text: JSON.stringify({ ...payload, reminder: '', emotion: { pad: { vec: pad } } }),
      }],
    }];
  };
  const box = makeCtx({ engine });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.ok(ctxText(box, 'v7tone').includes('卡在哪'), ctxText(box, 'v7tone'));

  // 没有情绪读数（老引擎）→ 一个字都不说
  const noEmotion = makeCtx({ engine: (args) => {
    const payload = JSON.parse(args);
    return [{ content: [{ type: 'text', text: JSON.stringify({ ...payload, reminder: '' }) }] }];
  } });
  await apply(noEmotion.ctx, {});
  const second = await noEmotion.createAndRegister('s2');
  noEmotion.commit(second.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await noEmotion.fire('turn/end', { agent: { id: 's2', session: second.session } });
  assert.equal(ctxText(noEmotion, 'v7tone'), '', '没有 emotion 时不该猜语气');

  // style:false → 永远不注入
  const off = makeCtx({ engine });
  await apply(off.ctx, { style: false });
  const third = await off.createAndRegister('s3');
  off.commit(third.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await off.fire('turn/end', { agent: { id: 's3', session: third.session } });
  assert.equal(ctxText(off, 'v7tone'), '', 'style:false 时应完全关闭');
});

test('守卫：完全相同参数的调用失败后再来一次会被拒绝', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  await box.createAndRegister('s1');
  const exec = { name: 'read', arguments: { path: 'a.txt', limit: 10 }, agent: { id: 's1' } };
  let allowed = 0;
  const next = async () => {
    allowed += 1;
    return { kind: 'allow' };
  };

  // 没有失败记录 → 放行
  assert.deepEqual(await box.fire2('tools/pre-execute', exec, next), [{ kind: 'allow' }]);

  // 记一次失败 → 同样的调用被拦
  await box.fire2('tools/result', exec, { isError: true });
  const denied = await box.fire2('tools/pre-execute', exec, next);
  assert.equal(denied[0].kind, 'deny', JSON.stringify(denied));
  assert.ok(denied[0].reason.includes('完全相同'), denied[0].reason);

  // 参数变了 → 放行
  const changed = { ...exec, arguments: { path: 'b.txt', limit: 10 } };
  assert.deepEqual(await box.fire2('tools/pre-execute', changed, next), [{ kind: 'allow' }]);

  // 同参数后来成功了 → 记录清掉，恢复放行
  await box.fire2('tools/result', exec, { isError: false });
  assert.deepEqual(await box.fire2('tools/pre-execute', exec, next), [{ kind: 'allow' }]);
  assert.equal(allowed, 3, '被拦下的那次不该走到 next()');
});

test('守卫：guard: false 时一次都不拦', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, { guard: false });
  await box.createAndRegister('s1');
  const exec = { name: 'bash', arguments: { command: 'x' }, agent: { id: 's1' } };
  await box.fire2('tools/result', exec, { isError: true });
  assert.deepEqual(await box.fire2('tools/pre-execute', exec, async () => ({ kind: 'allow' })), [{ kind: 'allow' }]);
});

test('守卫：自家拦截的结果不会续命（避免变成永久黑名单）', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  await box.createAndRegister('s1');
  const exec = { name: 'bash', arguments: { command: 'nope' }, agent: { id: 's1' } };
  // 只有"我们家守卫"的拒绝结果，没有真实失败
  await box.fire2('tools/result', exec, {
    isError: true,
    error: { message: 'v7 守卫：刚才失败过' },
  });
  assert.deepEqual(await box.fire2('tools/pre-execute', exec, async () => ({ kind: 'allow' })), [{ kind: 'allow' }]);
});

test('委托：默认关闭；低置信/工具失败才派，情绪不触发，预算封顶', async () => {
  const spawnMock = (spawned, text = '先 glob 确认再 read') => (orig) => (key) => (key === 'subagents'
    ? {
      getProvider: (nm) => (nm === 'local' ? {} : undefined),
      startActivation: async (spec) => {
        spawned.push(spec);
        return { name: 'v7-check', childId: 'c1', result: Promise.resolve({ output: [{ type: 'text', text }] }) };
      },
    }
    : orig(key));

  // 低置信（judgement.confidence 低于门槛）→ 派
  const lowConf = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({ ...payload, reminder: '', judgement: { confidence: 0.4, unverified: false } }),
        }],
      }];
    },
  });
  const spawned = [];
  lowConf.ctx.get = spawnMock(spawned)(lowConf.ctx.get);
  await apply(lowConf.ctx, { delegate: true, delegateCooldownMs: 30000, delegatePreset: 'minimal' });
  const { session } = await lowConf.createAndRegister('s1');
  lowConf.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await lowConf.fire('turn/end', { agent: { id: 's1', session } });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(spawned.length, 1, '低置信时应派一个子代理');
  assert.equal(spawned[0].provider, 'local');
  assert.equal(spawned[0].agentOptions.reasoningEffort, 'max');
  assert.equal(spawned[0].agentPreset, 'minimal', '应把 preset 传给子代理（选专家）');
  assert.equal(spawned[0].delivery, 'caller');
  assert.ok(spawned[0].prompt[0].text.includes('低置信'), '提示词要说清触发依据');
  const note = lowConf.contexts.find((ctx) => ctx.name === 'v7delegate');
  assert.ok(note.text().includes('先 glob 确认再 read'), note.text());

  // 默认（未开 delegate）不派
  const off = makeCtx({ engine: engineReturning('') });
  await apply(off.ctx, {});
  const s2 = await off.createAndRegister('s2');
  off.commit(s2.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await off.fire('turn/end', { agent: { id: 's2', session: s2.session } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(off.contexts.find((ctx) => ctx.name === 'v7delegate').text(), '');

  // 情绪卡住但置信高 → 不派（证据优先，不再看情绪）
  const highConf = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({
            ...payload,
            reminder: '',
            emotion: { pad: { vec: [-0.5, 0.8, -0.3] } },
            judgement: { confidence: 0.9, unverified: false },
          }),
        }],
      }];
    },
  });
  const spawned2 = [];
  highConf.ctx.get = spawnMock(spawned2, '')(highConf.ctx.get);
  await apply(highConf.ctx, { delegate: true, delegateCooldownMs: 30000 });
  const hs = await highConf.createAndRegister('s3');
  highConf.commit(hs.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await highConf.fire('turn/end', { agent: { id: 's3', session: hs.session } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned2.length, 0, '情绪卡住但置信高不该派（证据优先）');

  // 预算封顶：delegateBudget 1 → 越过冷却后第二次证据也不派
  const budget = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({
            ...payload,
            reminder: '',
            pitfalls: [{ tool: 'bash', hot: true, hits: 3, credit: 0, unresolved: true, hint: '' }],
          }),
        }],
      }];
    },
  });
  const spawned3 = [];
  budget.ctx.get = spawnMock(spawned3, '换 read 再试')(budget.ctx.get);
  await apply(budget.ctx, { delegate: true, delegateCooldownMs: 30000, delegateBudget: 1 });
  const bs = await budget.createAndRegister('s4');
  let now = 1000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    budget.commit(bs.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await budget.fire('turn/end', { agent: { id: 's4', session: bs.session } });
    now += 60000; // 越过 30s 冷却，只剩预算在拦
    budget.commit(bs.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    await budget.fire('turn/end', { agent: { id: 's4', session: bs.session } });
  } finally {
    Date.now = realNow;
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(spawned3.length, 1, '预算 1 时应只派一次');
});

test('复核结论→技能：工具被锚点接纳才沉淀，未证实不沉淀', async () => {
  const spawnMock = (spawned, text = '先 glob 确认再 read') => (orig) => (key) => (key === 'subagents'
    ? {
      getProvider: (nm) => (nm === 'local' ? {} : undefined),
      startActivation: async (spec) => {
        spawned.push(spec);
        return { name: 'v7-check', childId: 'c1', result: Promise.resolve({ output: [{ type: 'text', text }] }) };
      },
    }
    : orig(key));

  // 引擎 mock：tick 返回可变的 fixes.assimilated；note 返回 ok（并记录被写入的对策）
  const noteCalls = [];
  const makeEngine = (getAssimilated) => (args, name) => {
    if (name === 'mcp__metabolism__note') {
      const p = JSON.parse(args);
      noteCalls.push(p);
      return [{ content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: p.tool, hint: p.hint }) }] }];
    }
    const payload = JSON.parse(args);
    return [{
      content: [{
        type: 'text',
        text: JSON.stringify({
          ...payload,
          reminder: '',
          pitfalls: [{ tool: 'bash', hot: true, hits: 3, credit: 0, unresolved: true, hint: '' }],
          fixes: { assimilated: getAssimilated() },
        }),
      }],
    }];
  };

  // 未证实：复核结论绑定 bash，但 bash 一直没被锚点接纳 → 不沉淀
  let assimilated = [];
  const notProven = makeCtx({ engine: makeEngine(() => assimilated) });
  const spawned1 = [];
  notProven.ctx.get = spawnMock(spawned1, '换 read 再试')(notProven.ctx.get);
  await apply(notProven.ctx, { delegate: true, delegateCooldownMs: 30000, delegateSkillTtlMs: 60000 });
  const n1 = await notProven.createAndRegister('s1');
  notProven.commit(n1.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await notProven.fire('turn/end', { agent: { id: 's1', session: n1.session } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned1.length, 1, '工具失败应派一次复核');
  assert.equal(noteCalls.length, 0, '工具未接纳时复核结论不该沉淀');

  // 被证实：同一份引擎，这次 assimilated 含 bash → 沉淀进 note
  assimilated = ['bash'];
  notProven.commit(n1.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await notProven.fire('turn/end', { agent: { id: 's1', session: n1.session } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(noteCalls.length, 1, '工具被锚点接纳后应沉淀一条技能');
  assert.equal(noteCalls[0].tool, 'bash');
  assert.equal(noteCalls[0].hint, '换 read 再试');
  assert.ok(noteCalls[0].session, '技能要按会话写入');

  // 低置信（无具体工具）不绑定、不沉淀
  const lowConf = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({ ...payload, reminder: '', judgement: { confidence: 0.4, unverified: false } }),
        }],
      }];
    },
  });
  const spawned2 = [];
  lowConf.ctx.get = spawnMock(spawned2, '先确认再动手')(lowConf.ctx.get);
  await apply(lowConf.ctx, { delegate: true, delegateCooldownMs: 30000 });
  const n2 = await lowConf.createAndRegister('s2');
  lowConf.commit(n2.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await lowConf.fire('turn/end', { agent: { id: 's2', session: n2.session } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned2.length, 1, '低置信也派复核');
  assert.equal(noteCalls.length, 1, '低置信没有具体工具，不该沉淀技能');
});

test('语气：三轴组合会变（同样压力、支配感不同 → 措辞不同）', async () => {
  let pad = [0.2, 0.8, -0.6]; // 低迷的支配感 → 给选项
  const box = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({ ...payload, reminder: '', emotion: { pad: { vec: pad } } }),
        }],
      }];
    },
  });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  const step = async (n) => {
    box.commit(session, { type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } });
    await box.fire('turn/end', { agent: { id: 's1', session } });
    return ctxText(box, 'v7tone');
  };

  const lowD = await step(1);
  assert.ok(lowD.includes('给两三个选项'), lowD);

  pad = [0.2, 0.8, 0.6]; // 支配感转正 → 少一条"给选项"，但压力还在
  const highD = await step(2);
  assert.ok(highD.includes('回答更短'), highD);
  assert.ok(!highD.includes('给两三个选项'), highD);
});

test('对话者预测：只听用户原话（自己的注入不算），并在 /v7 里给出证据', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  const msg = (text) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } });

  // 我们自己注入的、harness 注入的都不该算进"对话者"
  await box.fire2('session/event', session, msg('[v7·语气] 状态明显：回答更短'));
  await box.fire2('session/event', session, msg('<system-reminder> 内部提示'));
  await box.fire2('session/event', session, msg('把引擎接进来，顺便把测试跑一遍'));
  await box.fire2('session/event', session, msg('不对'));
  await box.fire2('session/event', session, msg('不是这个'));

  const def = box.commandDefs.find((item) => item.name === 'v7');
  const agent = { id: 's1', session: { id: 's1' } };
  const out = await def.handler({ agent, rawInput: '' });
  assert.equal(out.kind, 'success');
  assert.ok(out.text.includes('对话者：'), out.text);
  assert.ok(!out.text.includes('对话者：还看不出来'), out.text);
});

test('单句不满只动情绪；连续不满才改表达', async () => {
  const box = makeCtx({
    engine: (args) => {
      const payload = JSON.parse(args);
      return [{
        content: [{
          type: 'text',
          text: JSON.stringify({
            ...payload,
            reminder: '',
            emotion: { pad: { vec: [0.1, 0.1, 0.1], intensity: 0.3 } },
          }),
        }],
      }];
    },
  });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');
  const msg = (text) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } });

  // 第一回合：只说了一句不满 → 情绪动，但表达策略不改
  await box.fire2('session/event', session, msg('我很不满，我很生气'));
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  assert.ok(!ctxText(box, 'v7tone').includes('连续不满'), ctxText(box, 'v7tone'));
  const f1 = JSON.parse(box.calls[0].calls[0].arguments);
  assert.ok(f1.feedback.fail >= 2 && f1.feedback.why.includes('affect'), JSON.stringify(f1.feedback));

  // 第二回合：同一个人又说不满 → 这时才调整表达（且不认错，只定位分歧）
  await box.fire2('session/event', session, msg('还是很生气'));
  box.commit(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  const t2 = ctxText(box, 'v7tone');
  assert.ok(t2.includes('连续不满'), t2);
  assert.ok(t2.includes('定位分歧') && !t2.includes('认错'), t2);
});

test('数字声明对账：回答里无出处的数字喂进 tick.claim', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s1');

  // 本回合：工具只输出了 3 条记录；回答却声称处理了 88 条 → 无出处
  await box.fire2('session/event', session, {
    type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'Found 3 records.' }] } },
  });
  await box.fire2('session/event', session, {
    type: 'assistant/message', data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '共处理了 88 records。' }] } },
  });
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's1', session } });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const payload = JSON.parse(box.calls[0].calls[0].arguments);
  assert.equal(payload.claim.scanned, 1, JSON.stringify(payload.claim));
  assert.equal(payload.claim.missing, 1, JSON.stringify(payload.claim));
  assert.ok(payload.claim.gap > 0, JSON.stringify(payload.claim));
});

test('数字声明对账：数字有出处时不报、纯闲聊不扫描', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  const { session } = await box.createAndRegister('s2');

  // 有出处：工具输出和回答都含 3 records → 不报
  await box.fire2('session/event', session, {
    type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'Found 3 records.' }] } },
  });
  await box.fire2('session/event', session, {
    type: 'assistant/message', data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '读到了 3 records。' }] } },
  });
  box.commit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's2', session } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const p1 = JSON.parse(box.calls[0].calls[0].arguments);
  assert.equal(p1.claim.scanned, 1, JSON.stringify(p1.claim));
  assert.equal(p1.claim.missing, 0, JSON.stringify(p1.claim));

  // 纯闲聊（没工具输出）→ 不扫描
  await box.fire2('session/event', session, {
    type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的，没问题。' }] } },
  });
  box.commit(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await box.fire('turn/end', { agent: { id: 's2', session } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const p2 = JSON.parse(box.calls[1].calls[0].arguments);
  assert.equal(p2.claim.scanned, 0, JSON.stringify(p2.claim));
});

test('卸载时拆除 agent.ctx 上的注册', async () => {
  const box = makeCtx({ engine: engineReturning('') });
  await apply(box.ctx, {});
  await box.createAndRegister('s1');
  assert.equal(box.contexts.length, 3);
  for (const cb of box.pluginEffects) {
    const off = cb();
    if (typeof off === 'function') off();
  }
  assert.equal(box.contexts.length, 0);
});

let passed = 0;
for (const [title, fn] of cases) {
  try {
    await fn();
  } catch (error) {
    console.error(`✗ ${title}`);
    console.error(error);
    process.exit(1);
  }
  passed += 1;
  console.log(`✓ ${title}`);
}
console.log(`\n${passed} 组用例通过 ✓`);
