import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyLedger, applyObserverDelta, applyReflectorUpdate,
  truncateFromFloor, upsertCustomTableRow,
} from '../src/ledger-store.js';

function seed() {
  const l = createEmptyLedger();
  applyObserverDelta(l, 1, {
    frame: 'present',
    peerSignals: [{ id: 'amy', name: 'Amy', currentMindset: 'calm' }],
    relations: [{ fromId: 'amy', toId: 'user', surfaceAttitude: 'neutral' }],
    worldUpdates: {
      locations: [{ id: 'town', name: 'Town', status: 'quiet' }],
      clockUpdates: [{ id: 'c', name: 'Clock', owner: 'A', current: 0, max: 4, triggerEffect: 'rain' }],
    },
  });
  return l;
}

function world(l, floor, clock, locations = []) {
  applyObserverDelta(l, floor, { frame: 'present', worldUpdates: { clockUpdates: [{ id: 'c', ...clock }], locations } });
}

test('world changes survive serialization and deep rollback beyond 30 transitions', () => {
  const l = seed();
  for (let i = 2; i <= 43; i++) world(l, i, { current: i % 2 + 1 }, [{ id: 'town', status: String(i) }]);
  const copy = JSON.parse(JSON.stringify(l));
  truncateFromFloor(copy, 25);
  assert.equal(copy.worldState.locations[0].status, '24');
  truncateFromFloor(copy, 2);
  assert.deepEqual([copy.worldState.locations[0].status, copy.worldState.clocks[0].current], ['quiet', 0]);
});

test('metadata-only clock edits roll back with the original trigger timestamp', () => {
  const l = seed();
  world(l, 2, { current: 4 });
  world(l, 3, { current: 1 });
  world(l, 4, { owner: 'B', max: 6, triggerEffect: 'snow' });
  world(l, 5, { current: 6 });
  truncateFromFloor(l, 3);
  const c = l.worldState.clocks[0];
  assert.deepEqual([c.current, c.status, c.triggeredFloor, c.max, c.owner, c.triggerEffect],
    [4, 'triggered', 2, 4, 'A', 'rain']);
});

test('shrinking a clock bounds progress and rollback restores both values', () => {
  const l = seed();
  world(l, 2, { current: 3 });
  world(l, 3, { max: 2 });
  const c = l.worldState.clocks[0];
  assert.equal(c.current, 2);
  truncateFromFloor(l, 3);
  assert.deepEqual([c.current, c.max], [3, 4]);
});

test('a wide table edit rolls back every field on the same floor', () => {
  const l = seed();
  l.customTables.t = { schema: {primaryKey:'id'}, rows: [] };
  const row = n => ({id:'r', ...Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['k'+i, n]))});
  upsertCustomTableRow(l, 't', row(1), {sourceFloor:1});
  upsertCustomTableRow(l, 't', row(2), {sourceFloor:2});
  truncateFromFloor(l, 2);
  for (const [k,v] of Object.entries(row(1))) assert.equal(l.customTables.t.rows[0][k], v, k);
});

for (const writer of ['observer','reflector']) {
  test(writer + ' retains the first state after 205 changes', () => {
    const l = seed();
    for (let i = 2; i <= 206; i++) {
      const currentMindset = 'm' + i;
      if (writer === 'observer') {
        applyObserverDelta(l, i, {frame:'present', peerSignals:[{id:'amy', currentMindset}]});
      } else {
        applyReflectorUpdate(l, {peerUpdates:[{peerId:'amy',currentMindset}]}, {currentFloor:i});
      }
    }
    assert.equal(l.peers.amy.currentMindset, 'm206');
    truncateFromFloor(l, 2);
    assert.equal(l.peers.amy.currentMindset, 'calm');
  });
}

test('relation rollback beyond 200 attitude changes', () => {
  const l = seed();
  for (let i = 2; i <= 206; i++) {
    applyReflectorUpdate(l, {relationUpdates:[{fromId:'amy',toId:'user',surfaceAttitude:'s'+i}]}, {currentFloor:i});
  }
  assert.equal(l.relations[0].surfaceAttitude, 's206');
  truncateFromFloor(l, 2);
  assert.equal(l.relations[0].surfaceAttitude, 'neutral');
});

test('first attitude update rolls back to a blank baseline', () => {
  const l = seed();
  l.relations[0].surfaceAttitude = '';
  applyReflectorUpdate(l, {relationUpdates:[{fromId:'amy',toId:'user',surfaceAttitude:'hostile'}]}, {currentFloor:2});
  assert.equal(l.relations[0].surfaceAttitude, 'hostile');
  truncateFromFloor(l, 2);
  assert.equal(l.relations[0].surfaceAttitude, '');
});

test('refill respects a locked clock owner while restoring other metadata', () => {
  const l = seed();
  world(l, 2, { owner:'B', triggerEffect:'snow' });
  const c = l.worldState.clocks[0];
  c.lockedFields = ['owner'];
  truncateFromFloor(l, 2, {mode:'refill'});
  assert.equal(c.owner, 'B');
  assert.equal(c.triggerEffect, 'rain');
});
