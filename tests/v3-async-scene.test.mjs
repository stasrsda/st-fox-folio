import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEpochCompaction, createEmptyLedger } from '../src/ledger-store.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { buildDynamicWorldbookData } from '../src/worldbook-sync.js';
import { runObserverBatch, runStandaloneEpochCompaction } from '../src/write-agents.js';
import { compileDynamicInjection, getOrRefreshStaticPrefix } from '../src/compiler.js';
import { splitLedgerForTables, rehydrateLedgerFromTables } from '../src/storage/db.js';

const deferred = () => {
  let release;
  const done = new Promise(resolve => { release = resolve; });
  return { done, release };
};

for (const slow of ['local', 'remote']) {
  test('late ' + slow + ' write cannot replace a newer save', async () => {
    const started = deferred(), gate = deferred();
    const order = {local: [], remote: []};
    const record = async (side, number) => {
      if (number === 1 && side === slow) {
        started.release();
        await gate.done;
      }
      order[side].push(number);
    };
    const adapter = createStorageAdapter({
      idb: { set: (_, l) => record('local', l.lastArchivedFloor) },
      fetchImpl: async (_, req) => {
        const l = JSON.parse(Buffer.from(JSON.parse(req.body).data,'base64').toString());
        await record('remote', l.lastArchivedFloor);
        return {ok:true};
      },
    });
    const l = createEmptyLedger();
    const chatMetadata = {};
    const save = n => {
      l.lastArchivedFloor = n;
      return adapter.saveLedger(l, {immediate:true, chatMetadata});
    };
    const first = save(1);
    await started.done;
    const second = save(2);
    await new Promise(resolve => setImmediate(resolve));
    if (slow === 'remote') assert.deepEqual(order.local, [1,2]);
    gate.release();
    await Promise.all([first, second]);
    assert.deepEqual(order, {local:[1,2],remote:[1,2]});
    assert.equal(chatMetadata.arc_ledger_ref.lastArchivedFloor, 2);
  });
}

for (const mutation of ['edit','replace','delete','append']) {
  test('observer rechecks live input after ' + mutation, async () => {
    const ledger = createEmptyLedger();
    const live = [{mes:'The cup is empty.', name:'Amy', swipe_id:0}];
    const result = await runObserverBatch({
      ledger, chat:live.slice(), getLiveChat:()=>live, floors:[0],
      apiConfig:{ maxRetries:0, customTransport: async () => {
        if (mutation === 'edit') live[0].mes = 'The cup is full.';
        if (mutation === 'replace') live[0] = {...live[0], swipe_id:1, mes:'Different'};
        if (mutation === 'delete') live.pop();
        if (mutation === 'append') live.push({mes:'Next'});
        return JSON.stringify({frame:'present', observations:[{id:'obs_old',fact:'An empty cup',category:'event',knownBy:['user']}]});
      }},
    });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.processedFloors, mutation === 'append' ? [0] : []);
    assert.equal(ledger.observations.length, mutation === 'append' ? 1 : 0);
  });
}

test('voice anchors respect source visibility even after supersession', () => {
  const ledger = createEmptyLedger();
  ledger.lastArchivedFloor = 9;
  ledger.observations = [{id:'s',sourceFloor:1,frame:'present',fact:'private',visibility:'private_to_subset',knownBy:['user','bob'],supersededBy:'new'}];
  ledger.voiceCorpus = ['The secret is FOX713!', 'Public hello!'].map((text,i)=>({
    id:'v'+i, text, floor:i+1, speaker:'user', speakerVerified:true,
  }));
  for (const group of [['amy'],['amy','bob'],['bob']]) {
    ledger.worldState.sceneState.presentPeers = group;
    const {text} = compileDynamicInjection({ledger,currentChatLength:10});
    assert.ok(text.includes('Public hello'));
    assert.equal(text.includes('FOX713'), group.length === 1 && group[0] === 'bob');
  }
});

test('turning off director preview invalidates only incompatible frozen prefixes', () => {
  const l = createEmptyLedger();
  l.lastArchivedFloor = 30;
  l.worldState.clocks = [{name:'FOX713',status:'active',current:1,max:3}];
  const read = reveal => getOrRefreshStaticPrefix(l,{progressClocksEnabled:true,progressClocksRevealActive:reveal});
  assert.ok(read(true).snapshot.text.includes('FOX713'));
  assert.equal(read(true).rebuilt,false);
  assert.ok(!read(false).snapshot.text.includes('FOX713'));
  assert.equal(read(false).rebuilt,false);
});

test('split tables preserve original order when IndexedDB returns primary-key order', () => {
  const l = createEmptyLedger();
  l.voiceCorpus = [{id:'z',floor:3},{id:'a',floor:3}];
  const {coreRecord,voiceRecords} = splitLedgerForTables(l.ledgerId,l);
  const restored = rehydrateLedgerFromTables(coreRecord,[],voiceRecords.reverse());
  assert.deepEqual(restored.voiceCorpus,l.voiceCorpus);
});

function archiveFixture() {
  const ledger = createEmptyLedger();
  ledger.observations = ['OOC713','PRIVATE713','Public A','Public B','Public C'].map((fact,i)=>({
    id:'obs'+i, sourceFloor:i, category:'promise', fact, knownBy:['user'],
    visibility:i===1 ? 'private_to_subset':'spoken', frame:i===0 ? 'ooc':'present',
  }));
  return ledger;
}

test('range archive keeps OOC and private promises out of the public epoch', () => {
  const l = archiveFixture();
  applyEpochCompaction(l,{id:'ep',archiveRange:true,startFloor:0,endFloor:4});
  assert.deepEqual(l.epochs[0].foldedObservationIds,['obs2','obs3','obs4']);
});

test('the public compactor never receives out-of-character text', async () => {
  const ledger = archiveFixture();
  let prompt = '';
  await runStandaloneEpochCompaction({ledger,currentFloor:4,staticBudgetTokens:1,
    apiConfig:{customTransport:async({userPrompt})=>{
      prompt=userPrompt;
      return JSON.stringify({title:'public',summary:'summary'});
    }},
  });
  assert.match(prompt,/Public A/);
  assert.doesNotMatch(prompt,/OOC713|PRIVATE713/);
});

test('worldbook does not infer secret knowledge from involvement alone', () => {
  const l = createEmptyLedger();
  l.peers.amy = {id:'amy',name:'Amy'};
  l.threads = ['OOC713','PRIVATE713','PUBLIC713'].map((title,i)=>({
    id:'t'+i,title,status:'open',involvedPeers:['amy'],knownBy:[],
    frame:i===0?'ooc':'present',visibility:i===1?'private_to_subset':'spoken',
  }));
  const out = JSON.stringify(buildDynamicWorldbookData(l));
  assert.match(out,/PUBLIC713/);
  assert.doesNotMatch(out,/OOC713|PRIVATE713/);
});

test('voice ingestion ignores quoted text from explicit inner blocks', async () => {
  const ledger = createEmptyLedger();
  const chat = [{is_user:true,mes:'“请把茶杯递给我。”<ta_inner>“绝密暗号FOX713。”</ta_inner>'}];
  const result = await runObserverBatch({ledger,chat,floors:[0],apiConfig:{
    customTransport:async()=>JSON.stringify({frame:'present',observations:[]}),
  }});
  assert.deepEqual(result.processedFloors,[0]);
  const quotes = JSON.stringify([ledger.voiceCorpus,ledger.pendingVoiceQuotes]);
  assert.match(quotes,/茶杯/);
  assert.doesNotMatch(quotes,/FOX713/);
});

test('late cloud result cannot replace a newer save that completed during fetch', async () => {
  const l = createEmptyLedger();
  const remote = {...l, lastArchivedFloor:1, updatedAt:100};
  const started = deferred(), gate = deferred();
  let local;
  const adapter = createStorageAdapter({
    idb:{get:async()=>local,set:async(_,v)=>{local=v;}},
    fetchImpl:async(_,req)=>{
      if (req.method === 'GET') {
        started.release();
        await gate.done;
        return {ok:true,text:async()=>JSON.stringify(remote)};
      }
      return {ok:true};
    },
  });
  const loading = adapter.loadLedger({ledgerId:l.ledgerId});
  await started.done;
  l.lastArchivedFloor=3;
  await adapter.saveLedger(l,{immediate:true});
  gate.release();
  const loaded = await loading;
  assert.equal(local.lastArchivedFloor,3);
  assert.equal(loaded.ledger.lastArchivedFloor,3);
});

test('a local write failure does not poison subsequent saves', async () => {
  let attempts=0;
  const adapter = createStorageAdapter({
    idb:{set:async()=>{ if (++attempts===1) throw new Error('quota'); }},
    fetchImpl:null,
  });
  const l = createEmptyLedger();
  const first = adapter.saveLedger(l,{immediate:true});
  const second = adapter.saveLedger(l,{immediate:true});
  await assert.rejects(first,/quota/);
  assert.equal((await second).ledgerId,l.ledgerId);
});
