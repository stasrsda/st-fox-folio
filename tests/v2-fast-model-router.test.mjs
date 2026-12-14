import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  sanitizeJsonStringAware,
  parseRobustJson,
  FOXFOLIO_ENVELOPE_OPEN,
  FOXFOLIO_ENVELOPE_CLOSE,
  FOXFOLIO_ENVELOPE_RULE,
} from '../src/llm-agents.js';
import {
  DEFAULT_DECISION_ROUTER_CONFIG,
  DEFAULT_DECISION_ROUTING_PROMPT,
  DEFAULT_DECISION_AUDIT_PROMPT,
  DEFAULT_DECISION_RERANK_PROMPT,
  createDecisionRouter,
  extractNativeDecisionsPayload,
} from '../src/decision-router.js';
import { createArcLedgerController } from '../index.js';

function makeJsonResponse(body, { status = 200 } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    async text() {
      return raw;
    },
    async json() {
      return JSON.parse(raw);
    },
  };
}

describe('Task 5: String-Literal-Aware JSON Sanitizer & Fast-Model Decision Router', () => {
  it('1. sanitizeJsonStringAware & parseRobustJson recover raw newlines, invalid escapes, outer full-width punctuation, and trailing commas while preserving Chinese quotes verbatim', () => {
    // Raw newline, raw tab, control char \x07, invalid escapes (\s, \', \ ), valid escapes (\", \\, \n, \u4e2d),
    // Chinese quotes 「」『』“” and Chinese punctuation ，： inside string values,
    // plus outer full-width ： / ， and trailing commas.
    const dirty = [
      '{',
      '  "fact"： "第一行',
      '第二行\t含控制符\x07，她说：「你好」，又问：『真的吗？』，“绝对不改”\\s测试\\\'保留\\ 空格\\\\斜杠\\"引号\\u4e2d"，',
      '  "tags"： ["旧约"， "密室"， ]，',
      '  "note"： "逗号和右括号在字符串里不受影响, } ]"，',
      '}',
    ].join('\n');

    const sanitized = sanitizeJsonStringAware(dirty);
    const parsedFromSanitizer = JSON.parse(sanitized);
    assert.equal(
      parsedFromSanitizer.fact,
      '第一行\n第二行\t含控制符\x07，她说：「你好」，又问：『真的吗？』，“绝对不改”s测试\'保留 空格\\斜杠"引号中',
    );
    assert.deepEqual(parsedFromSanitizer.tags, ['旧约', '密室']);
    assert.equal(parsedFromSanitizer.note, '逗号和右括号在字符串里不受影响, } ]');

    // Also verify end-to-end through parseRobustJson with <foxfolio_json> envelope
    const wrapped = `<foxfolio_json>\n${dirty}\n</foxfolio_json>`;
    const parsedRobust = parseRobustJson(wrapped, { requireEnvelope: true });
    assert.equal(parsedRobust.fact, parsedFromSanitizer.fact);
    assert.deepEqual(parsedRobust.tags, ['旧约', '密室']);
    assert.equal(parsedRobust.note, parsedFromSanitizer.note);

    // Outer stray full-width quotes around structural key/value are normalized
    const fwOuter = '{“ok”： true， “label”： "她说：“保留中文引号”"， }';
    const parsedFw = parseRobustJson(fwOuter);
    assert.equal(parsedFw.ok, true);
    assert.equal(parsedFw.label, '她说：“保留中文引号”');
  });

  it('2. Truncation safety (Review Focus #5): unclosed string and unclosed object still throw LLM_OUTPUT_TRUNCATED and are never auto-closed', () => {
    const unclosedStr = '{"fact":"她说...';
    const unclosedObj = '{"a":{"b":1}';

    // sanitizeJsonStringAware itself must NEVER auto-close unclosed strings or braces
    assert.equal(sanitizeJsonStringAware(unclosedStr), unclosedStr);
    assert.equal(sanitizeJsonStringAware(unclosedObj), unclosedObj);

    // parseRobustJson must ALWAYS throw LLM_OUTPUT_TRUNCATED
    assert.throws(() => parseRobustJson(unclosedStr), /LLM_OUTPUT_TRUNCATED/);
    assert.throws(() => parseRobustJson(unclosedObj), /LLM_OUTPUT_TRUNCATED/);
    assert.throws(
      () => parseRobustJson(`<foxfolio_json>${unclosedStr}</foxfolio_json>`, { requireEnvelope: true }),
      /LLM_OUTPUT_TRUNCATED/,
    );
    assert.throws(
      () => parseRobustJson(`<foxfolio_json>${unclosedObj}</foxfolio_json>`, { requireEnvelope: true }),
      /LLM_OUTPUT_TRUNCATED/,
    );
  });

  it('3. OpenAI Decision Router omits response_format by default, accepts <foxfolio_json>, applies customPrompts, and omits raw floorText in auditWriteDraft unless sendFloorTextInAudit is true', async () => {
    // Default prompts & config defaults
    assert.equal(DEFAULT_DECISION_ROUTER_CONFIG.useJsonResponseFormat, false);
    assert.equal(DEFAULT_DECISION_ROUTER_CONFIG.sendFloorTextInAudit, false);
    for (const p of [
      DEFAULT_DECISION_ROUTING_PROMPT,
      DEFAULT_DECISION_AUDIT_PROMPT,
      DEFAULT_DECISION_RERANK_PROMPT,
    ]) {
      assert.equal(typeof p, 'string');
      assert.ok(p.includes(FOXFOLIO_ENVELOPE_OPEN), 'default decision prompt must include <foxfolio_json>');
      assert.ok(p.includes(FOXFOLIO_ENVELOPE_CLOSE), 'default decision prompt must include </foxfolio_json>');
      assert.ok(p.endsWith(FOXFOLIO_ENVELOPE_RULE), 'default decision prompt must end with FOXFOLIO_ENVELOPE_RULE');
    }

    // 3a. Default OpenAI-compatible router: no response_format, max_tokens >= 1200, accepts <foxfolio_json>, applies customPrompts
    const captured = [];
    const openAiRouter = createDecisionRouter(
      {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://fast-proxy.local/v1',
        apiKey: 'sk-fast',
        model: 'qwen-turbo',
        customPrompts: {
          routing: 'CUSTOM_ROUTING_SYSTEM_PROMPT',
          audit: 'CUSTOM_AUDIT_SYSTEM_PROMPT',
          rerank: 'CUSTOM_RERANK_SYSTEM_PROMPT',
        },
      },
      {
        fetchImpl: async (url, init) => {
          const body = JSON.parse(init.body);
          captured.push({ url, body });
          const sys = body.messages[0].content;
          if (sys === 'CUSTOM_ROUTING_SYSTEM_PROMPT') {
            return makeJsonResponse({
              choices: [
                {
                  message: {
                    content: `<foxfolio_json>\n{"trigger_deep_recall"： true， "scene_changed"： false， "cand_o1"： 0.25， "cand_o2"： 0.92， }\n</foxfolio_json>`,
                  },
                },
              ],
            });
          }
          if (sys === 'CUSTOM_AUDIT_SYSTEM_PROMPT') {
            return makeJsonResponse({
              choices: [
                {
                  message: {
                    content: `<foxfolio_json>{"ok": true, "frame": "present"}</foxfolio_json>`,
                  },
                },
              ],
            });
          }
          return makeJsonResponse({
            choices: [
              {
                message: {
                  content: `<foxfolio_json>{"cand_a1": 0.4, "cand_a2": 0.95}</foxfolio_json>`,
                },
              },
            ],
          });
        },
      },
    );

    const routeRes = await openAiRouter.evaluateTurnRouting({
      contextText: '她指了指柜子顶上的铁盒。',
      candidates: [
        { id: 'o1', text: '今天下了小雨' },
        { id: 'o2', text: '铁盒里藏着旧信' },
      ],
    });
    assert.equal(routeRes.triggerDeepRecall, true);
    assert.equal(routeRes.sceneChanged, false);
    assert.deepEqual(routeRes.rankedCandidateIds, ['o2', 'o1']);
    assert.equal(captured[0].body.response_format, undefined);
    assert.equal(captured[0].body.max_tokens, 1200);
    assert.equal(captured[0].body.messages[0].content, 'CUSTOM_ROUTING_SYSTEM_PROMPT');

    const sensitiveFloorText = 'RAW_FLOOR_SECRET_TEXT_SHOULD_NOT_BE_SENT_BY_DEFAULT';
    const auditDefaultRes = await openAiRouter.auditWriteDraft({
      floorText: sensitiveFloorText,
      draft: { observations: [{ id: 'o9', fact: '她打开了铁盒', knownBy: ['user'] }] },
      presentPeers: ['user', 'peer_a'],
    });
    assert.equal(auditDefaultRes.ok, true);
    assert.equal(captured[1].body.messages[0].content, 'CUSTOM_AUDIT_SYSTEM_PROMPT');
    assert.equal(captured[1].body.response_format, undefined);
    const wireAuditDefault = JSON.stringify(captured[1].body);
    assert.equal(wireAuditDefault.includes(sensitiveFloorText), false, 'raw floorText must NOT be sent when sendFloorTextInAudit is false');
    assert.ok(wireAuditDefault.includes('presentPeers'));
    assert.ok(wireAuditDefault.includes('她打开了铁盒'));

    const rerankRes = await openAiRouter.rerankArchived({
      queryText: '铁盒',
      candidates: [
        { id: 'a1', text: '无关琐事' },
        { id: 'a2', text: '铁盒里的旧信' },
      ],
    });
    assert.deepEqual(rerankRes.rankedIds, ['a2', 'a1']);
    assert.equal(captured[2].body.messages[0].content, 'CUSTOM_RERANK_SYSTEM_PROMPT');

    // 3b. Opt-in flags: useJsonResponseFormat: true AND sendFloorTextInAudit: true
    const optInCaptured = [];
    const optInRouter = createDecisionRouter(
      {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://fast-proxy.local/v1',
        apiKey: 'sk-fast',
        model: 'gpt-4o-mini',
        useJsonResponseFormat: true,
        sendFloorTextInAudit: true,
      },
      {
        fetchImpl: async (url, init) => {
          const body = JSON.parse(init.body);
          optInCaptured.push({ url, body });
          return makeJsonResponse({
            choices: [{ message: { content: '<foxfolio_json>{"ok": true, "frame": "present"}</foxfolio_json>' } }],
          });
        },
      },
    );

    const auditOptInRes = await optInRouter.auditWriteDraft({
      floorText: sensitiveFloorText,
      draft: { observations: [{ id: 'o9', fact: '她打开了铁盒' }] },
      presentPeers: ['user'],
    });
    assert.equal(auditOptInRes.ok, true);
    assert.deepEqual(optInCaptured[0].body.response_format, { type: 'json_object' });
    assert.ok(
      JSON.stringify(optInCaptured[0].body).includes(sensitiveFloorText),
      'raw floorText MUST be included when sendFloorTextInAudit is true',
    );
    assert.equal(optInCaptured[0].body.messages[0].content, DEFAULT_DECISION_AUDIT_PROMPT);

    // 3c. Native Decisions API transport also respects sendFloorTextInAudit default (false)
    const nativeCaptured = [];
    const nativeRouter = createDecisionRouter(
      {
        enabled: true,
        apiKey: 'gk-test',
        model: 'gemini-decision-1',
      },
      {
        fetchImpl: async (url, init) => {
          nativeCaptured.push({ url, body: JSON.parse(init.body) });
          return makeJsonResponse({
            answers: { ok: { noul: 0.9 }, frame: { choice: 'present' } },
          });
        },
      },
    );
    await nativeRouter.auditWriteDraft({
      floorText: sensitiveFloorText,
      draft: { observations: [{ id: 'o9', fact: '结构化草稿' }] },
      presentPeers: ['user'],
    });
    assert.equal(
      String(nativeCaptured[0].body.input).includes(sensitiveFloorText),
      false,
      'native Decisions API auditWriteDraft must also omit raw floorText by default',
    );
    assert.equal(
      nativeCaptured[0].body.questions.ok.instructions,
      'Is this structured memory write draft internally consistent with presentPeers, properly framed, and free of hallucination or melodramatic purple prose?',
      'native Decisions audit ok question must NOT claim floor text grounding when sendFloorTextInAudit is false',
    );

    // 3d. Native Decisions API with sendFloorTextInAudit: true uses floor-text-grounded wording
    const nativeWithFloorCaptured = [];
    const nativeWithFloorRouter = createDecisionRouter(
      {
        enabled: true,
        apiKey: 'gk-test',
        model: 'gemini-decision-1',
        sendFloorTextInAudit: true,
      },
      {
        fetchImpl: async (url, init) => {
          nativeWithFloorCaptured.push({ url, body: JSON.parse(init.body) });
          return makeJsonResponse({
            answers: { ok: { noul: 0.9 }, frame: { choice: 'present' } },
          });
        },
      },
    );
    await nativeWithFloorRouter.auditWriteDraft({
      floorText: sensitiveFloorText,
      draft: { observations: [{ id: 'o9', fact: '结构化草稿' }] },
      presentPeers: ['user'],
    });
    assert.equal(
      nativeWithFloorCaptured[0].body.questions.ok.instructions,
      'Is this memory write draft factual, grounded in the floor text, and free of hallucination or melodramatic purple prose?',
      'native Decisions audit ok question must reference floor text when sendFloorTextInAudit is true',
    );

    // 3e. extractNativeDecisionsPayload safely handles null / non-object / array inputs without throwing
    assert.deepEqual(extractNativeDecisionsPayload(null), { ok: true, payload: { decisions: {} } });
    assert.deepEqual(extractNativeDecisionsPayload(undefined), { ok: true, payload: { decisions: {} } });
    assert.deepEqual(extractNativeDecisionsPayload([]), { ok: true, payload: { decisions: {} } });
  });

  it('4. Native Decisions API degrades single-question refusal ({ refused: true } / { type: "refusal" }) gracefully without failing the turn, while all-refused falls back', async () => {
    const partialErrors = [];
    const partialRouter = createDecisionRouter(
      {
        enabled: true,
        apiKey: 'gk-test',
        model: 'gemini-decision-1',
        strictHaltOnError: true,
      },
      {
        onError: d => partialErrors.push(d),
        fetchImpl: async () =>
          makeJsonResponse({
            answers: {
              trigger_deep_recall: { noul: 0.88 },
              scene_changed: { type: 'refusal', reason: 'safety' },
              cand_obs_1: { refused: true },
              cand_obs_2: { score: 0.91 },
              cand_obs_3: { score: 0.35 },
            },
          }),
      },
    );

    const resPartial = await partialRouter.evaluateTurnRouting({
      contextText: '她冷笑着提起那桩旧案。',
      candidates: [
        { id: 'obs_1', text: '敏感候选记忆' },
        { id: 'obs_2', text: '关键旧案线索' },
        { id: 'obs_3', text: '普通日常' },
      ],
    });
    assert.equal(partialErrors.length, 0, 'single-question refusal must not emit slot error');
    assert.equal(resPartial.fallback, undefined);
    assert.equal(resPartial.triggerDeepRecall, true);
    assert.equal(resPartial.sceneChanged, false);
    assert.equal(resPartial.scores.obs_1, 0);
    assert.equal(resPartial.scores.obs_2, 0.91);
    assert.deepEqual(resPartial.rankedCandidateIds, ['obs_2', 'obs_3', 'obs_1']);

    // When ALL answers are refused, keep normal fallback behavior (and emit safety_refusal diagnostic)
    const allRefusedErrors = [];
    const allRefusedRouter = createDecisionRouter(
      {
        enabled: true,
        apiKey: 'gk-test',
        model: 'gemini-decision-1',
        strictHaltOnError: false,
      },
      {
        onError: d => allRefusedErrors.push(d),
        fetchImpl: async () =>
          makeJsonResponse({
            answers: {
              trigger_deep_recall: { refused: true },
              scene_changed: { type: 'refusal' },
              cand_obs_1: { refused: true },
            },
          }),
      },
    );

    const resAllRefused = await allRefusedRouter.evaluateTurnRouting({
      contextText: '高危文本',
      candidates: [{ id: 'obs_1', text: '候选1' }],
    });
    assert.equal(resAllRefused.fallback, true);
    assert.equal(resAllRefused.error?.category, 'safety_refusal');
    assert.equal(allRefusedErrors.length, 1);
  });

  it('5. index.js default settings & buildEnhancementSlots expose decision customPrompts and sendFloorTextInAudit', async () => {
    const extensionSettings = {};
    const capturedBodies = [];
    const mockCtx = {
      chatId: 'chat_task5_host',
      characterId: 0,
      characters: [{ name: '测试角色', description: 'desc' }],
      chat: [
        { name: '主角', is_user: true, mes: '你好' },
        { name: '测试角色', is_user: false, mes: '你好呀' },
      ],
      chatMetadata: {},
      extensionSettings,
      saveSettingsDebounced: () => {},
      saveMetadataDebounced: () => {},
      setExtensionPrompt: () => {},
      registerFunctionTool: () => {},
      unregisterFunctionTool: () => {},
      eventSource: { on: () => {}, off: () => {} },
    };

    const controller = createArcLedgerController({
      getContext: () => mockCtx,
      fetchImpl: async (url, init) => {
        if (init?.body) capturedBodies.push({ url, body: JSON.parse(init.body) });
        return makeJsonResponse({
          choices: [
            {
              message: {
                content: '<foxfolio_json>{"trigger_deep_recall":false,"scene_changed":false}</foxfolio_json>',
              },
            },
          ],
        });
      },
      storageAdapter: {
        loadLedger: async () => ({ status: 'missing', ledger: null }),
        saveLedger: async () => ({ ok: true }),
      },
    });

    const defaults = controller.getSettings();
    assert.equal(defaults.decisionRouterConfig.useJsonResponseFormat, false);
    assert.equal(defaults.decisionRouterConfig.sendFloorTextInAudit, false);
    assert.equal(defaults.customPrompts.decisionRouting, '');
    assert.equal(defaults.customPrompts.decisionAudit, '');
    assert.equal(defaults.customPrompts.decisionRerank, '');

    controller.updateSettings({
      readMode: 'hybrid_subagent',
      subagentGateMode: 'auto',
      apiConfig: { channel: 'direct', baseUrl: 'https://main.local/v1', apiKey: 'k', model: 'm' },
      decisionRouterConfig: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://router.local/v1',
        apiKey: 'rk',
        model: 'fast-model',
      },
      customPrompts: {
        decisionRouting: 'HOST_CUSTOM_DECISION_ROUTING_PROMPT',
        decisionAudit: 'HOST_CUSTOM_DECISION_AUDIT_PROMPT',
        decisionRerank: 'HOST_CUSTOM_DECISION_RERANK_PROMPT',
      },
    });

    await controller.onChatChanged();
    await controller.onGenerateInterceptor(mockCtx.chat, 32000, () => {}, 'normal');
    const routerCall = capturedBodies.find(c => String(c.url).includes('router.local'));
    assert.ok(routerCall, 'onGenerateInterceptor should invoke enabled decisionRouter');
    assert.equal(routerCall.body.messages[0].content, 'HOST_CUSTOM_DECISION_ROUTING_PROMPT');
    assert.equal(routerCall.body.response_format, undefined);
  });
});
