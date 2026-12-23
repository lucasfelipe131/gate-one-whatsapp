import test from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppBot } from '../src/bot.js';
import { isAcquisitionCommand, isContactOptOutCommand } from '../src/conversation.js';
import { validateAutonomousTurn } from '../src/autonomous-operations.js';

const phone = '5511999999001';
function incoming(id, text) {
  return { key: { id, remoteJid: `${phone}@s.whatsapp.net`, fromMe: false },
    message: { conversation: text } };
}
function boundary(outcome = 'GLOBAL_PAUSE') {
  return { contract: 'GateConversationTurn.v1', handled: true, response_text: '',
    suppress_reply: true, outcome, conversation_state: null, response_facts: {},
    customer_id: null, context_snapshot_id: null, proposed_action: null,
    tool_calls: [], policy_result: 'DENY', response_status: 'SAFE_FALLBACK' };
}
function growth(text, step = 'NAME', overrides = {}) {
  return { contract: 'GateConversationTurn.v1', handled: true, response_text: text,
    suppress_reply: false, outcome: 'GROWTH_QUALIFYING', conversation_state: `growth_${step.toLowerCase()}`,
    response_facts: { growth_lead_id: 'synthetic-lead', growth_stage: 'QUALIFYING',
      growth_step: step, growth_reply: text }, response_status: 'VALIDATED', ...overrides };
}
function harness(answer, context = {}, { growthCoreEnabled = true } = {}) {
  const sent = [], core = [], portal = [], registration = [], sessions = [];
  const bot = new WhatsAppBot({ logger: { info() {}, warn() {} }, growthCoreEnabled });
  bot.socket = { sendMessage: async (jid, content) => {
    sent.push({ jid, ...content }); return { key: { id: `sent:${sent.length}` } };
  } };
  bot.status = 'connected';
  bot.registerInbound = async () => ({ sessionState: 'idle', ...context });
  bot.gateCore = { configured: true, processConversation: async input => {
    core.push(input); return { status: 'SUCCESS', data: await answer(input) };
  } };
  bot.customerPortalLink = async (...args) => {
    portal.push(args); return 'https://example.test/cliente#synthetic';
  };
  bot.runSelfRegistration = async input => { registration.push(input); return { handled: false }; };
  bot.setSession = async (_phone, state) => { sessions.push(state); };
  bot.logOutbound = async () => {};
  return { bot, sent, core, portal, registration, sessions };
}

test('only the explicit Core pause and withdrawal boundaries permit empty silent control turns', () => {
  for (const outcome of ['GLOBAL_PAUSE', 'GROWTH_OPTED_OUT_SILENT']) {
    const safe = boundary(outcome);
    assert.equal(validateAutonomousTurn(safe).valid, true);
    for (const change of [
      { contract: 'other' }, { handled: false }, { response_text: 'Pagamento confirmado' },
      { response_text: ' ' }, { response_facts: { payment_status: 'CONFIRMED' } },
      { response_facts: [] }, { conversation_state: 'waiting_payment' },
      { customer_id: 'customer' }, { context_snapshot_id: 'snapshot' },
      { proposed_action: 'createPaymentRequest' }, { policy_result: 'ALLOW' },
      { response_status: 'VALIDATED' }, { tool_calls: [{ tool: 'createPaymentRequest' }] },
      { outcome: 'PAYMENT_PENDING' }
    ]) assert.equal(validateAutonomousTurn({ ...safe, ...change }).valid, false, JSON.stringify(change));
  }
});

test('persisted opt-out replies and their duplicates stay silent without accepting financial suppression', async () => {
  const silent = growth('', 'COMPLETE', { outcome: 'GROWTH_OPTED_OUT_SILENT', suppress_reply: true,
    proposed_action: 'GrowthAgent', tool_calls: [{ tool: 'resolveCustomer' }] });
  silent.response_facts.growth_stage = 'OPTED_OUT';
  assert.equal(validateAutonomousTurn(silent).valid, true);
  assert.equal(validateAutonomousTurn({ ...silent, duplicate: true, proposed_action: undefined, tool_calls: undefined }).valid, true);
  for (const change of [
    { outcome: 'PAYMENT_PENDING' }, { proposed_action: 'createPaymentRequest' },
    { tool_calls: [{ tool: 'requestRenewal' }] },
    { response_facts: { ...silent.response_facts, checkout_url: 'https://example.test/pay' } },
    { response_facts: { ...silent.response_facts, payment_status: 'CONFIRMED' } },
    { response_facts: { ...silent.response_facts, growth_stage: 'QUALIFIED' } }
  ]) assert.equal(validateAutonomousTurn({ ...silent, ...change }).valid, false);
  const h = harness(() => silent);
  await h.bot.handleMessage(incoming('after-opt-out', 'oi'));
  assert.equal(h.core.length, 1);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.sessions, []);
});

test('global pause and withdrawal during a human handoff produce no gateway replies or registration steps', async () => {
  const paused = harness(() => boundary());
  await paused.bot.handleMessage(incoming('globally-paused', 'oi'));
  assert.equal(paused.core.length, 1);
  assert.equal(paused.sent.length, 0);
  assert.deepEqual(paused.sessions, []);

  const handoff = harness(() => boundary('GROWTH_OPTED_OUT_SILENT'),
    { automationPaused: true, sessionState: 'awaiting_name' });
  await handoff.bot.handleMessage(incoming('withdraw-handoff', 'SAIR'));
  await handoff.bot.handleMessage(incoming('still-human', 'QUERO ASSINAR'));
  assert.equal(handoff.core.length, 1);
  assert.equal(handoff.core[0].message.id, 'withdraw-handoff');
  assert.equal(handoff.core[0].message.text, 'SAIR');
  assert.equal(handoff.core[0].identity.value, phone);
  assert.equal(handoff.sent.length, 0);
  assert.equal(handoff.registration.length, 0);
  assert.equal(handoff.portal.length, 0);
  assert.deepEqual(handoff.sessions, []);

  const draft = harness(() => boundary('GROWTH_OPTED_OUT_SILENT'), { sessionState: 'awaiting_name' });
  draft.bot.runSelfRegistration = async () => { throw new Error('must not consume withdrawal as a name'); };
  await draft.bot.handleMessage(incoming('withdraw-draft', 'não quero mais mensagens'));
  assert.equal(draft.core.length, 1);
  assert.equal(draft.sent.length, 0);
});

test('an unknown prospect completes Core qualification before legacy portal routing, retaining provider IDs', async () => {
  const replies = [growth('Como posso te chamar?'), growth('Qual aparelho você vai usar?', 'DEVICE'),
    growth('Plano atual: R$ 39,90. Qual você prefere?', 'PLAN'),
    growth('Confira o plano no checkout: https://example.test/captacao?plan=monthly', 'COMPLETE', { outcome: 'GROWTH_QUALIFIED' })];
  const h = harness(() => replies.shift());
  for (const [index, text] of ['QUERO ASSINAR', 'Ana', 'Samsung', 'mensal'].entries()) {
    await h.bot.handleMessage(incoming(`prospect:${index}`, text));
  }
  assert.deepEqual(h.core.map(input => input.message.id), ['prospect:0', 'prospect:1', 'prospect:2', 'prospect:3']);
  assert.ok(h.core.every(input => input.conversation_id === `whatsapp:${phone}` && input.identity.value === phone));
  assert.equal(h.portal.length, 0);
  assert.equal(h.registration.length, 3);
  assert.equal(h.sent.length, 4);
  assert.match(h.sent[3].text, /captacao\?plan=monthly/);
  await h.bot.handleMessage(incoming('prospect:3', 'mensal'));
  assert.equal(h.core.length, 4);
  assert.equal(h.sent.length, 4);
});

test('control recognition is narrow and private customer portal requests keep their existing route', async () => {
  for (const value of ['quero assinar', 'QUERO CONTRATAR', 'ainda não sou cliente']) assert.equal(isAcquisitionCommand(value), true);
  for (const value of ['MINHA CONTA', 'PORTAL', 'RENOVAR', 'MEUS PAGAMENTOS', 'não quero contratar', 'quanto custa assinar?']) {
    assert.equal(isAcquisitionCommand(value), false);
  }
  for (const value of ['SAIR', 'pare!', 'não quero mais mensagens', 'cancelar mensagens']) assert.equal(isContactOptOutCommand(value), true);
  for (const value of ['sair do cadastro', 'como sair?', 'não sair', 'quero renovar']) assert.equal(isContactOptOutCommand(value), false);
  const h = harness(() => { throw new Error('private portal must keep its authorized route'); });
  await h.bot.handleMessage(incoming('private-portal', 'MINHA CONTA'));
  assert.equal(h.core.length, 0);
  assert.equal(h.portal.length, 1);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /área do cliente/i);
});

test('new entry priorities are disabled by default and require an explicit true rollout flag', async () => {
  const previous = process.env.GATE_GROWTH_CORE_ENABLED;
  try {
    delete process.env.GATE_GROWTH_CORE_ENABLED;
    assert.equal(new WhatsAppBot().growthCoreEnabled, false);
    for (const value of ['false', '1', 'TRUE', '']) {
      process.env.GATE_GROWTH_CORE_ENABLED = value;
      assert.equal(new WhatsAppBot().growthCoreEnabled, false);
    }
    process.env.GATE_GROWTH_CORE_ENABLED = 'true';
    assert.equal(new WhatsAppBot().growthCoreEnabled, true);
    assert.equal(new WhatsAppBot({ growthCoreEnabled: false }).growthCoreEnabled, false);
  } finally {
    if (previous === undefined) delete process.env.GATE_GROWTH_CORE_ENABLED;
    else process.env.GATE_GROWTH_CORE_ENABLED = previous;
  }
  const legacy = harness(() => { throw new Error('disabled priority must keep the portal first'); },
    {}, { growthCoreEnabled: false });
  await legacy.bot.handleMessage(incoming('legacy-acquisition', 'QUERO ASSINAR'));
  assert.equal(legacy.core.length, 0);
  assert.equal(legacy.portal.length, 1);
  assert.equal(legacy.sent.length, 1);

  const handoff = harness(() => { throw new Error('disabled priority must preserve the handoff'); },
    { automationPaused: true }, { growthCoreEnabled: false });
  await handoff.bot.handleMessage(incoming('legacy-withdrawal', 'SAIR'));
  assert.equal(handoff.core.length, 0);
  assert.equal(handoff.sent.length, 0);
});
