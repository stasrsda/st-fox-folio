import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
  setEntityFieldLock,
} from '../src/ledger-store.js';
import { applySchemaProposal } from '../src/schema-bootstrap.js';
import { buildDynamicWorldbookData } from '../src/worldbook-sync.js';

describe('Built-in Peer Appearance & History Evolution', () => {
  it('1. Seeds appearance via schema bootstrap, tracks history on present-frame updates, and blocks non-present frames', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_app_1' });
    applySchemaProposal(ledger, {
      tables: [],
      initialSeeds: {
        peers: [{
          id: 'su_zhixia',
          name: '苏知夏',
          tier: 'core',
          appearance: '身高刚过五尺，鹅蛋脸，左眼下有朱砂痣，梳双鬟髻，穿月白素绫衫。',
        }],
      },
    });
    assert.match(ledger.peers.su_zhixia.appearance, /朱砂痣/);
    assert.deepEqual(ledger.peers.su_zhixia.appearanceHistory, []);

    // Non-present dream frame must NOT overwrite built-in appearance
    applyObserverDelta(ledger, 3, {
      frame: 'dream',
      peerSignals: [{ id: 'su_zhixia', name: '苏知夏', appearance: '梦中披散长发穿红嫁衣' }],
    });
    assert.match(ledger.peers.su_zhixia.appearance, /月白素绫衫/);
    assert.equal(ledger.peers.su_zhixia.appearanceHistory.length, 0);

    // Present frame update records previous value in appearanceHistory
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      peerSignals: [{ id: 'su_zhixia', name: '苏知夏', appearance: '改穿藕荷色褙子，左腕玉镯换成了素银钏。' }],
    });
    assert.match(ledger.peers.su_zhixia.appearance, /藕荷色褙子/);
    assert.equal(ledger.peers.su_zhixia.appearanceHistory.length, 1);
    assert.equal(ledger.peers.su_zhixia.appearanceHistory[0].floor, 5);
    assert.match(ledger.peers.su_zhixia.appearanceHistory[0].prevValue, /月白素绫衫/);

    // Worldbook sync includes built-in appearance and history even with 0 custom tables
    const wb = buildDynamicWorldbookData(ledger, { charName: '残明余烬', userName: '主角' });
    const peerEntry = Object.values(wb.entries).find(e => String(e.comment || '').includes('苏知夏'));
    assert.ok(peerEntry);
    assert.match(peerEntry.content, /外貌与体态：.*藕荷色褙子/);
    assert.match(peerEntry.content, /#5楼前曾为：.*月白素绫衫/);

    // Truncate from floor 5 rolls back appearance cleanly
    truncateFromFloor(ledger, 5, { mode: 'refill' });
    assert.match(ledger.peers.su_zhixia.appearance, /月白素绫衫/);
    assert.equal(ledger.peers.su_zhixia.appearanceHistory.length, 0);
  });

  it('2. Respects P0 field lock on peer.appearance', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_app_2' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [{ id: 'p1', name: '林晚', appearance: '初登场描写' }],
    });
    setEntityFieldLock(ledger, 'peer', 'p1', 'appearance', '用户手动锁定的完整描写', { locked: true });
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      peerSignals: [{ id: 'p1', name: '林晚', appearance: 'AI试图覆盖的描写' }],
    });
    assert.equal(ledger.peers.p1.appearance, '用户手动锁定的完整描写');
  });
});
