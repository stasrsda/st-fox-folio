import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { runMemorySubagent } from '../src/subagent-runner.js';

function makeLedgerWithObs() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_b2', boundChatId: 'chat_b2' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [{ id: 'peer_su', name: '苏婉', tier: 'core' }],
    observations: [
      {
        id: 'obs_jade_token',
        fact: '苏婉将一枚刻着北境军徽的青玉佩交给了主角。',
        visibility: 'spoken',
        knownBy: ['user', 'peer_su'],
      },
    ],
    threads: [
      {
        id: 'th_jade',
        type: 'plot_mystery',
        title: '北境军徽玉佩来历',
        detail: '查明玉佩背后的兵部密档',
        status: 'armed',
        involvedPeers: ['user', 'peer_su'],
        knownBy: ['user', 'peer_su'],
        triggerCues: ['玉佩', '北境'],
      },
    ],
  });
  return ledger;
}

describe('Batch 2 Task 1: Subagent Turn-0 Unarchived Context, Final-Turn Tool Omission & Explicit Status', () => {
  it('sends tools & unarchivedRecentFloors on Turn 0, omits both on final Turn 1, and returns status: ok (Review Focus #1)', async () => {
    const ledger = makeLedgerWithObs();
    const chat = [
      { name: '苏婉', is_user: false, mes: '开场白' },
      { name: '陆沉', is_user: true, mes: '已归档楼层' },
      { name: '苏婉', is_user: false, mes: '未归档第2楼：苏婉压低声音提起玉佩。' },
      { name: '陆沉', is_user: true, mes: '我摸出怀里的玉佩端详。' },
    ];

    const seenTurns = [];
    const res = await runMemorySubagent({
      ledger,
      chat,
      latestUserText: '我摸出怀里的玉佩端详。',
      maxTurns: 2,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          const payload = JSON.parse(req.userPrompt);
          seenTurns.push({
            hasTools: Array.isArray(req.tools) && req.tools.length > 0,
            hasUnarchived: Array.isArray(payload.unarchivedRecentFloors) && payload.unarchivedRecentFloors.length > 0,
            omittedFlag: Boolean(payload.unarchivedRecentFloorsOmitted),
            turn: payload.turn,
          });
          if (seenTurns.length === 1) {
            return {
              toolCalls: [{ id: 'tc_1', name: 'search_ledger', arguments: JSON.stringify({ query: '玉佩' }) }],
              content: '',
            };
          }
          return {
            toolCalls: [],
            content: JSON.stringify({
              items: [{ sourceObsIds: ['obs_jade_token'], summary: '苏婉曾交出刻着北境军徽的青玉佩。' }],
            }),
          };
        },
      },
    });

    assert.equal(seenTurns.length, 2);
    assert.equal(seenTurns[0].hasTools, true, 'Turn 0 must pass tools');
    assert.equal(seenTurns[0].hasUnarchived, true, 'Turn 0 must pass unarchivedRecentFloors');
    assert.equal(seenTurns[1].hasTools, false, 'Final turn must omit tools to guarantee synthesis');
    assert.equal(seenTurns[1].hasUnarchived, false, 'Turn 1 must NOT resend unarchivedRecentFloors');
    assert.equal(seenTurns[1].omittedFlag, true, 'Turn 1 should note unarchivedRecentFloorsOmitted');
    assert.equal(res.status, 'ok');
    assert.equal(res.timedOut, false);
    assert.equal(res.items.length, 1);
  });

  it('returns status: timeout & timedOut: true on timeout (Review Focus #2)', async () => {
    const ledger = makeLedgerWithObs();
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '你好',
      timeoutMs: 25,
      apiConfig: {
        maxRetries: 0,
        customTransport: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('LLM_TIMEOUT')), { once: true });
          }),
      },
    });
    assert.equal(res.status, 'timeout');
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, false);
    assert.deepEqual(res.items, []);
  });

  it('returns status: parse_error when final turn emits invalid non-JSON text', async () => {
    const ledger = makeLedgerWithObs();
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '查玉佩',
      maxTurns: 2,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          toolCalls: [],
          content: '抱歉，我整理了一下发现没什么可返回的纯文本。',
        }),
      },
    });
    assert.equal(res.status, 'parse_error');
    assert.equal(res.timedOut, false);
    assert.equal(res.aborted, false);
    assert.deepEqual(res.items, []);
  });

  it('appends parseError feedback to toolHistory on non-final turn JSON parse failure', async () => {
    const ledger = makeLedgerWithObs();
    const seenToolHistories = [];
    let callIdx = 0;
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '查玉佩',
      maxTurns: 3,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          callIdx += 1;
          const payload = JSON.parse(req.userPrompt);
          seenToolHistories.push(payload.toolHistory);
          if (callIdx === 1) {
            return { toolCalls: [], content: '这里不小心输出了非JSON文本' };
          }
          return {
            toolCalls: [],
            content: JSON.stringify({
              items: [{ sourceObsIds: ['obs_jade_token'], summary: '苏婉交出青玉佩。' }],
            }),
          };
        },
      },
    });
    assert.equal(callIdx, 2);
    assert.ok(seenToolHistories[1].some(e => typeof e?.parseError === 'string' && e.parseError.length > 0), 'Turn 2 must see parseError feedback from Turn 1');
    assert.equal(res.status, 'ok');
    assert.equal(res.items.length, 1);
  });
});
