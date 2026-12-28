import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
  deleteObservationQuote,
} from '../src/ledger-store.js';
import {
  extractAndRouteFloorQuotes,
  ingestFloorVoiceQuotes,
  selectPendingVoiceBatch,
  applyVoiceAttributionResults,
} from '../src/voice-corpus.js';
import { runObserverBatch } from '../src/write-agents.js';
import { selectPeerVoiceAnchors, listPeerVoiceCorpus } from '../src/compiler.js';

function makeBaseLedger() {
  const ledger = createEmptyLedger({ chatId: 'chat_voice_hybrid' });
  applyObserverDelta(ledger, 0, {
    frame: 'present',
    peerSignals: [
      { id: 'user', name: '白泽', tier: 'core' },
      { id: 'hu_lie', name: '狐烈', tier: 'core' },
      { id: 'hu_cang', name: '狐苍', tier: 'core' },
      { id: 'hu_ling', name: '狐铃', tier: 'recurring' },
    ],
    observations: [{ id: 'obs_0', fact: '赤尾部落集会', visibility: 'spoken', knownBy: ['user'] }],
  });
  return ledger;
}

test('Local 0ms router: filters short fillers & inline terms, direct-verifies unambiguous subjects, routes ambiguous/pronoun/multi-peer/subjectless to pending queue', () => {
  const ledger = makeBaseLedger();
  const prose = [
    '狐烈冷笑一声，抱臂道：“少酋长倒是有闲情逸致，连东谷的火油都省下来送人了。”',
    '你拍掉袖口草屑，淡声道：“东谷的事我自己有数，轮不到你操心。”',
    '她抿唇一笑，轻声说道：“今晚炭盆的火可别熄了，下半夜还冷着呢。”',
    '“嗯。”',
    '“什么？”',
    '你吹出一串赤尾猎手特有的“两短一长”尖哨。',
    '我把面包递给狐烈，说道：“吃这个，别饿着肚子上哨塔。”',
    '“明天一早就在乱石坳碰头，谁迟到谁扛柴火。”',
  ].join('\n');

  const routed = extractAndRouteFloorQuotes({
    ledger,
    floor: 2,
    isUser: false,
    cleanText: prose,
    userName: '白泽',
  });

  // High confidence: 狐烈 & user (unambiguous single-peer subjects)
  assert.equal(routed.verified.length, 2, `expected 2 high-conf verified quotes, got ${JSON.stringify(routed.verified)}`);
  assert.ok(routed.verified.some(q => q.speaker === 'hu_lie' && q.text.includes('少酋长倒是有闲情逸致')));
  assert.ok(routed.verified.some(q => q.speaker === 'user' && q.text.includes('东谷的事我自己有数')));

  // Pending: pronoun ("她"), multi-peer preposition conflict ("我把面包递给狐烈"), subjectless dialogue ("明天一早...")
  assert.equal(routed.pending.length, 3, `expected 3 pending quotes, got ${JSON.stringify(routed.pending)}`);
  assert.ok(routed.pending.some(p => p.quote.includes('今晚炭盆的火')));
  assert.ok(routed.pending.some(p => p.quote.includes('吃这个，别饿着')));
  assert.ok(routed.pending.some(p => p.quote.includes('明天一早就在乱石坳')));

  // Short fillers ("嗯。" / "什么？") & inline term ("两短一长"尖哨) must be dropped completely
  const allTexts = [...routed.verified.map(x => x.text), ...routed.pending.map(x => x.quote)];
  for (const t of allTexts) {
    assert.ok(!t.includes('嗯') && !t.includes('什么') && !t.includes('两短一长'), `unexpected filler/term: ${t}`);
  }

  // Pending items carry prevSentence/nextSentence context
  const pronounPending = routed.pending.find(p => p.quote.includes('今晚炭盆的火'));
  assert.ok(pronounPending.prevSentence.length > 0, 'pending quote should preserve prevSentence context');
});

test('Direct user input: keeps only paired-quote speech as verified user corpus and drops OOC/unquoted actions', () => {
  const ledger = makeBaseLedger();
  ingestFloorVoiceQuotes(ledger, {
    floor: 1,
    isUser: true,
    cleanText: '“那这可是你们自己讨的，别回头反悔。”接下来继续成年礼剧情，不要跳时间',
    userName: '白泽',
  });
  ingestFloorVoiceQuotes(ledger, {
    floor: 3,
    isUser: true,
    cleanText: '我带着猎物回部落继续成年礼',
    userName: '白泽',
  });

  assert.equal(ledger.voiceCorpus.length, 1);
  assert.equal(ledger.voiceCorpus[0].speaker, 'user');
  assert.equal(ledger.voiceCorpus[0].text, '那这可是你们自己讨的，别回头反悔。');
  assert.equal(ledger.pendingVoiceQuotes.length, 0);
});

test('Pending quotes NEVER leak into @D1 anchors or Tab 3 corpus before AI hitchhike verification; Observer hitchhike promotes valid attributions and drops DROP', async () => {
  const ledger = makeBaseLedger();

  // Seed 5 pending quotes across floors so Observer hitchhike triggers automatically
  const chat = Array.from({ length: 12 }, (_, i) => ({
    is_user: i % 2 === 1,
    mes: i === 10
      ? [
        '她踮起脚尖笑道：“今晚我替你守前半夜，安心睡吧。”',
        '“这事绝不能让二长老知道，否则全族都要闹翻天。”',
        '我把烤肉递给狐烈说道：“趁热吃，凉了就硬了。”',
        '少年压低嗓门道：“南坡暗哨今晚换了两班生面孔。”',
        '“只是心里暗暗盘算着明天的退路罢了。”',
      ].join('\n')
      : `第${i}楼日常对话。`,
  }));

  // Before Observer runs, manually ingest floor 10 to verify pending items do NOT appear in anchors
  ingestFloorVoiceQuotes(ledger, { floor: 10, isUser: false, cleanText: chat[10].mes, userName: '白泽' });
  assert.equal(ledger.pendingVoiceQuotes.length, 5);
  assert.equal(selectPeerVoiceAnchors(ledger, 'hu_ling', { userName: '白泽' }).length, 0);
  assert.equal(selectPeerVoiceAnchors(ledger, 'user', { userName: '白泽' }).length, 0);

  let capturedPrompt = '';
  let capturedSystem = '';
  await runObserverBatch({
    ledger,
    chat,
    floors: [10],
    apiConfig: {
      customTransport: async ({ systemPrompt, userPrompt }) => {
        capturedSystem = systemPrompt;
        capturedPrompt = userPrompt;
        const parsedReq = JSON.parse(userPrompt);
        const pending = parsedReq.pendingVoiceQuotes || [];
        const attributions = {};
        for (const p of pending) {
          if (p.quote.includes('守前半夜')) attributions[p.id] = 'hu_ling';
          else if (p.quote.includes('趁热吃')) attributions[p.id] = 'user';
          else if (p.quote.includes('全族都要闹翻天')) attributions[p.id] = 'hu_cang';
          else attributions[p.id] = 'DROP';
        }
        return JSON.stringify({
          frame: 'present',
          observations: [{ id: 'obs_10_1', fact: '众人商议夜间守哨安排', visibility: 'spoken', knownBy: ['user', 'hu_ling', 'hu_lie'] }],
          voiceAttributions: attributions,
        });
      },
    },
  });

  // Verify Observer received pendingVoiceQuotes + system prompt instruction
  assert.ok(capturedSystem.includes('pendingVoiceQuotes'));
  assert.ok(JSON.parse(capturedPrompt).pendingVoiceQuotes.length === 5);

  // Pending queue should now be completely drained
  assert.equal(ledger.pendingVoiceQuotes.length, 0);

  // Promoted items now appear in verified @D1 anchors & Tab 3 corpus; DROP items are gone
  const lingAnchors = selectPeerVoiceAnchors(ledger, 'hu_ling', { userName: '白泽' });
  assert.equal(lingAnchors.length, 1);
  assert.ok(lingAnchors[0].text.includes('守前半夜'));

  const userAnchors = selectPeerVoiceAnchors(ledger, 'user', { userName: '白泽' });
  assert.equal(userAnchors.length, 1);
  assert.ok(userAnchors[0].text.includes('趁热吃'));

  const cangCorpus = listPeerVoiceCorpus(ledger, 'hu_cang', { userName: '白泽' });
  assert.equal(cangCorpus.length, 1);
  assert.ok(cangCorpus[0].fullText.includes('全族都要闹翻天'));

  // Deleting a vc_* entry via deleteObservationQuote removes it cleanly
  const delRes = deleteObservationQuote(ledger, cangCorpus[0].obsId, { quoteIndex: 0 });
  assert.equal(delRes.deleted, true);
  assert.equal(listPeerVoiceCorpus(ledger, 'hu_cang', { userName: '白泽' }).length, 0);

  // truncateFromFloor rolls back voiceCorpus and pendingVoiceQuotes cleanly
  truncateFromFloor(ledger, 10, { mode: 'delete' });
  assert.equal(ledger.voiceCorpus.length, 0);
});

test('selectPendingVoiceBatch triggers when oldest pending is >= 5 floors old even if count < 5', () => {
  const ledger = makeBaseLedger();
  ingestFloorVoiceQuotes(ledger, {
    floor: 2,
    isUser: false,
    cleanText: '她轻声问道：“你真打算明天一早就动身？”',
    userName: '白泽',
  });
  assert.equal(ledger.pendingVoiceQuotes.length, 1);
  // Floor 4: only 2 floors elapsed, count < 5 -> wait
  assert.equal(selectPendingVoiceBatch(ledger, { currentFloor: 4 }).length, 0);
  // Floor 7: 5 floors elapsed -> flush on next Observer turn
  assert.equal(selectPendingVoiceBatch(ledger, { currentFloor: 7 }).length, 1);

  // Direct applyVoiceAttributionResults handles display-name fallback and DROP
  const res = applyVoiceAttributionResults(ledger, { [ledger.pendingVoiceQuotes[0].id]: '狐铃' });
  assert.equal(res.promoted, 1);
  assert.equal(ledger.voiceCorpus[0].speaker, 'hu_ling');
});
