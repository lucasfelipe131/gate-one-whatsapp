import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import P from 'pino';
import QRCode from 'qrcode';
import { rm } from 'node:fs/promises';
import { detectPlanCode } from './plans.js';
import {
  customerPortalRequest,
  isAcquisitionCommand,
  isContactOptOutCommand,
  isExplicitMenuCommand,
  isGreetingCommand,
  isHumanSupportCommand,
  isPaymentOptionsCommand,
  isProbableName,
  normalizeCommand,
  phoneFromWhatsAppJid,
  resolveCustomerJid
} from './conversation.js';
import {
  buildMediaLogText,
  inspectInboundMessage,
  isLikelyReceipt,
  isMediaMessage
} from './media.js';
import { GateCoreClient } from './gate-core-client.js';
import { processAutonomousOperation } from './autonomous-operations.js';
import {
  buildContextAccountMessage,
  buildContextGreeting,
  buildPaidContextReply,
  buildPendingOperationReply,
  buildRenewalStatusReply,
  contextPurposeForCommand,
  customer360FromResponse
} from './customer-context.js';

const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const OFFLINE_MESSAGE_MAX_AGE_MS = 15 * 60 * 1000;
const OFFLINE_START_LOOKBACK_MS = 5 * 60 * 1000;
const MESSAGE_CLOCK_SKEW_MS = 60 * 1000;

const menu = `Claro! Estas são as opções do *${process.env.BRAND_NAME || 'Gate One Pro'}*:

*1* Área do cliente — usuário, senha, DNS, planos e renovação
*2* Guias de instalação na TV
*3* Avisos e novidades
*4* Falar com a equipe

Você também pode pedir *PIX*, *CARTÃO*, *BOLETO* ou consultar *PAGUEI*, por texto ou áudio.`;

const naturalWelcome =
  'Pode me contar do seu jeito o que você precisa — por texto, áudio, foto ou PDF.';

function withTimeout(promise, timeoutMs, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
    })
  ]);
}

function wait(delayMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

function firstName(value) {
  return String(value || '').trim().split(/\s+/)[0] || 'cliente';
}

function normalizeGateOnePhone(value) {
  const fromJid = phoneFromWhatsAppJid(value);
  if (fromJid) return fromJid;
  let digits = String(value || '')
    .replace(/@.+$/, '')
    .replace(/:\d+$/, '')
    .replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  return digits.startsWith('55') && [12, 13].includes(digits.length) ? digits : null;
}

export class WhatsAppBot {
  constructor({ logger = console, growthCoreEnabled = process.env.GATE_GROWTH_CORE_ENABLED === 'true' } = {}) {
    this.logger = logger;
    this.growthCoreEnabled = growthCoreEnabled === true;
    this.socket = null;
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.me = null;
    this.lastError = null;
    this.connecting = null;
    this.reconnectTimer = null;
    this.manualDisconnect = false;
    this.connectionGeneration = 0;
    this.reconnectAttempts = 0;
    this.connectedAt = null;
    this.lastDisconnectAt = null;
    this.phoneByLid = new Map();
    this.processedMessageIds = new Map();
    this.botSentMessageIds = new Map();
    this.humanActivityMessageIds = new Map();
    this.messageQueues = new Map();
    this.messageRecoveryStartedAt = Date.now();
    this.gateCore = new GateCoreClient({
      baseUrl: process.env.GATE_ONE_URL,
      secret: process.env.GATE_ONE_SHARED_SECRET
    });
  }

  snapshot() {
    return {
      status: this.status,
      connected: this.status === 'connected',
      qr: this.qrDataUrl,
      account: this.me?.id || null,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      connectedAt: this.connectedAt,
      lastDisconnectAt: this.lastDisconnectAt
    };
  }

  async connect() {
    if (this.socket && ['connecting', 'awaiting_qr', 'connected'].includes(this.status)) {
      return this.snapshot();
    }
    if (this.connecting) return this.connecting;
    this.connecting = this.#connect()
      .catch((error) => {
        this.status = 'disconnected';
        this.lastError = `Não foi possível conectar: ${error.message}`;
        throw error;
      })
      .finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async disconnect() {
    this.manualDisconnect = true;
    this.connectionGeneration += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.socket) {
      this.socket.end(new Error('Desconectado pelo administrador'));
      this.socket = null;
    }
    await this.#clearAuth();
    this.status = 'disconnected';
    this.me = null;
    this.qrDataUrl = null;
    this.connectedAt = null;
    this.reconnectAttempts = 0;
    this.lastError = 'Sessão removida. Gere um novo QR Code.';
  }

  async #clearAuth() {
    const authDir = process.env.AUTH_DIR || '/data/whatsapp-auth';
    await rm(authDir, { recursive: true, force: true });
  }

  async #connect() {
    this.manualDisconnect = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const generation = ++this.connectionGeneration;
    this.status = 'connecting';
    this.lastError = null;
    const authDir = process.env.AUTH_DIR || '/data/whatsapp-auth';
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    let version;
    try {
      ({ version } = await withTimeout(
        fetchLatestBaileysVersion(),
        8000,
        'a consulta da versão do WhatsApp demorou demais'
      ));
    } catch {
      // Baileys possui uma versão compatível embutida. O serviço não deve
      // ficar preso em "Conectando" quando a consulta externa oscilar.
      version = undefined;
    }
    const socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, P({ level: 'silent' })) },
      logger: P({ level: 'silent' }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      browser: ['Gate One Pro', 'Chrome', '1.0.0']
    });
    this.socket = socket;
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      // A socket replaced during a reconnect may still emit a late "close".
      // Ignore it so it cannot tear down the current healthy connection.
      if (generation !== this.connectionGeneration || socket !== this.socket) return;
      if (qr) {
        this.status = 'awaiting_qr';
        this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 360 });
      }
      if (connection === 'open') {
        this.status = 'connected';
        this.qrDataUrl = null;
        this.me = socket.user;
        this.connectedAt = new Date().toISOString();
        this.reconnectAttempts = 0;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (connection === 'close') {
        if (generation !== this.connectionGeneration || socket !== this.socket) return;
        this.socket = null;
        this.me = null;
        this.connectedAt = null;
        this.lastDisconnectAt = new Date().toISOString();
        this.qrDataUrl = null;
        const code =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.data?.statusCode ??
          lastDisconnect?.error?.statusCode;
        if (this.manualDisconnect) {
          this.status = 'disconnected';
          this.qrDataUrl = null;
          this.lastError = 'Sessão removida. Gere um novo QR Code.';
          return;
        }
        if (code === DisconnectReason.loggedOut) {
          await this.#clearAuth();
          this.status = 'disconnected';
          this.qrDataUrl = null;
          this.lastError = 'A sessão anterior foi removida. Gerando um QR Code novo…';
          this.reconnectAttempts = 0;
          this.#scheduleReconnect(1000);
          return;
        }
        this.status = 'disconnected';
        this.lastError = 'Conexão interrompida. Tentando reconectar…';
        this.reconnectAttempts += 1;
        const delay = Math.min(30000, 2000 * (2 ** Math.min(this.reconnectAttempts - 1, 4)));
        this.#scheduleReconnect(delay);
      }
    });
    socket.ev.on('messages.upsert', (event) =>
      this.handleMessagesUpsert(event, { socket, generation }));
  }

  async handleMessagesUpsert({ messages, type }, {
    socket = this.socket,
    generation = this.connectionGeneration,
    receivedAt = Date.now()
  } = {}) {
    if (!socket || generation !== this.connectionGeneration || socket !== this.socket) return;
    if (!['notify', 'append'].includes(type) || !Array.isArray(messages)) return;
    for (const message of messages) {
      if (generation !== this.connectionGeneration || socket !== this.socket) return;
      const jid = message?.key?.remoteJid;
      if (!message?.message ||
          !(/@(s\.whatsapp\.net|lid)$/.test(jid || ''))) continue;
      const inbound = inspectInboundMessage(message);
      if (inbound.kind === 'ignored') continue;
      if (message.key.fromMe) {
        if (inbound.kind !== 'unknown' && (inbound.kind !== 'text' || inbound.text)) {
          await this.handleHumanMessage(message, receivedAt);
        }
        continue;
      }
      if (type === 'append' &&
          (!message.key?.id || inbound.kind === 'unknown' ||
           (inbound.kind === 'text' && !inbound.text) ||
           !this.#isRecentOfflineMessage(message, receivedAt))) continue;
      try {
        await this.handleMessage(message);
      } catch (error) {
        this.lastError = `Falha ao atender uma mensagem: ${error.message}`;
        this.logger?.error?.(
          {
            error: error.message,
            messageId: String(message.key?.id || '').slice(0, 120)
          },
          'Falha ao atender mensagem do WhatsApp'
        );
        if (generation === this.connectionGeneration && socket === this.socket) {
          await this.reply(
            jid,
            'Tive uma instabilidade ao consultar seu cadastro, mas sua mensagem ficou registrada. Tente novamente em instantes ou digite *ATENDENTE* para falar com a equipe.'
          ).catch(() => {});
        }
      }
    }
  }

  #messageTimestampMs(message) {
    const value = message.messageTimestamp;
    try {
      return (typeof value?.toNumber === 'function' ? value.toNumber() : Number(value)) * 1000;
    } catch {
      return NaN;
    }
  }

  #isRecentOfflineMessage(message, receivedAt, includeStartupLookback = true) {
    // Baileys emits offline inbound messages as append, not notify. Recover a
    // short outage/deploy window without answering old history after startup.
    const timestamp = this.#messageTimestampMs(message);
    const earliest = Math.max(
      receivedAt - OFFLINE_MESSAGE_MAX_AGE_MS,
      this.messageRecoveryStartedAt - (includeStartupLookback ? OFFLINE_START_LOOKBACK_MS : 0)
    );
    return Number.isFinite(timestamp) && timestamp >= earliest &&
      timestamp <= receivedAt + MESSAGE_CLOCK_SKEW_MS;
  }

  async handleHumanMessage(message, receivedAt = Date.now()) {
    const messageId = String(message.key?.id || '');
    if (!messageId || this.botSentMessageIds.has(messageId) ||
        !this.#isRecentOfflineMessage(message, receivedAt, false)) return;
    const customerJid = await resolveCustomerJid(message.key, this.phoneByLid,
      (lidJid) => this.socket?.signalRepository?.lidMapping?.getPNForLID(lidJid));
    const customerPhone = phoneFromWhatsAppJid(customerJid);
    if (!customerPhone) return;
    const previous = this.messageQueues.get(customerJid) || Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      if (this.botSentMessageIds.has(messageId) || this.humanActivityMessageIds.has(messageId)) return;
      const result = await this.recordHumanActivity(customerPhone, messageId,
        new Date(this.#messageTimestampMs(message)).toISOString());
      if (result?.ok !== true) throw new Error('HUMAN_ACTIVITY_RESPONSE_INVALID');
      this.#rememberMessageId(this.humanActivityMessageIds, messageId);
    });
    this.messageQueues.set(customerJid, current);
    try {
      await current;
    } catch (error) {
      this.lastError = `Falha ao registrar atividade humana: ${error.message}`;
      this.logger?.warn?.({ messageId, code: error.code || null },
        'Atividade humana do WhatsApp não registrada; nova entrega poderá tentar novamente');
    } finally {
      if (this.messageQueues.get(customerJid) === current) this.messageQueues.delete(customerJid);
    }
  }

  #rememberMessageId(cache, messageId) {
    const now = Date.now();
    for (const [id, timestamp] of cache) {
      if (now - timestamp > 60 * 60 * 1000) cache.delete(id);
    }
    cache.set(messageId, now);
    if (cache.size > 10_000) cache.delete(cache.keys().next().value);
  }

  async #sendBotMessage(jid, content) {
    if (!this.socket) return;
    const messageId = generateMessageIDV2(this.socket.user?.id || this.me?.id);
    // Own append echoes can arrive before sendMessage returns. Reserve first.
    this.#rememberMessageId(this.botSentMessageIds, messageId);
    const sent = await this.socket.sendMessage(jid, content, { messageId });
    if (sent?.key?.id) this.#rememberMessageId(this.botSentMessageIds, sent.key.id);
    return sent;
  }

  #scheduleReconnect(delay) {
    if (this.manualDisconnect || this.reconnectTimer) return;
    const generation = this.connectionGeneration;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect || generation !== this.connectionGeneration) return;
      this.connect().catch((error) => { this.lastError = error.message; });
    }, delay);
  }

  async #downloadInboundMedia(message) {
    const buffer = await withTimeout(
      downloadMediaMessage(
        message,
        'buffer',
        {},
        {
          logger: P({ level: 'silent' }),
          reuploadRequest: this.socket?.updateMediaMessage
        }
      ),
      30_000,
      'o download da mídia demorou demais'
    );
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error('O WhatsApp não entregou o conteúdo da mídia.');
    }
    if (buffer.length > MAX_MEDIA_BYTES) {
      throw new Error('A mídia excede o limite de 12 MB do atendimento automático.');
    }
    return buffer;
  }

  #reviewPhone() {
    return normalizeGateOnePhone(
      process.env.RECEIPT_REVIEW_WHATSAPP || process.env.SUPPORT_WHATSAPP
    );
  }

  async #forwardMediaForReview({ buffer, inbound, customerPhone, displayName }) {
    const reviewPhone = this.#reviewPhone();
    if (!reviewPhone || !this.socket || this.status !== 'connected') return false;
    const reviewJid = `${reviewPhone}@s.whatsapp.net`;
    const label = isLikelyReceipt(inbound) ? 'Possível comprovante' : 'Mídia de atendimento';
    const caption = [
      `📎 *${label} — Gate One Pro*`,
      `Cliente: ${String(displayName || 'não informado').slice(0, 120)}`,
      `WhatsApp: ${customerPhone}`,
      inbound.text ? `Legenda: ${String(inbound.text).slice(0, 500)}` : ''
    ].filter(Boolean).join('\n');
    if (inbound.kind === 'image') {
      await this.#sendBotMessage(reviewJid, { image: buffer, caption });
      return true;
    }
    if (inbound.kind === 'video') {
      await this.#sendBotMessage(reviewJid, {
        video: buffer,
        mimetype: inbound.media?.mimetype || 'video/mp4',
        caption
      });
      return true;
    }
    if (inbound.kind === 'audio') {
      await this.#sendBotMessage(reviewJid, { text: caption });
      await this.#sendBotMessage(reviewJid, {
        audio: buffer,
        mimetype: inbound.media?.mimetype || 'audio/ogg',
        ptt: Boolean(inbound.media?.ptt)
      });
      return true;
    }
    if (inbound.kind === 'pdf' || inbound.kind === 'document') {
      await this.#sendBotMessage(reviewJid, {
        document: buffer,
        mimetype: inbound.media?.mimetype || 'application/octet-stream',
        fileName: inbound.media?.fileName || 'arquivo-whatsapp',
        caption
      });
      return true;
    }
    return false;
  }

  async #handleAttachment({ message, inbound, jid, customerPhone, messageId }) {
    const logText = buildMediaLogText(inbound);
    const context = await this.registerInbound(
      customerPhone,
      message.pushName,
      logText,
      messageId || undefined
    );
    if (context?.duplicate) return;
    if (!context?.automationPaused) await this.loadCustomerContext(customerPhone, 'SUPPORT', { messageId });

    let forwarded = false;
    try {
      const buffer = await this.#downloadInboundMedia(message);
      forwarded = await this.#forwardMediaForReview({
        buffer,
        inbound,
        customerPhone,
        displayName: context?.customer?.name || message.pushName
      });
    } catch (error) {
      this.logger?.warn?.(
        { error: error.message, mediaKind: inbound.kind, messageId },
        'Mídia registrada, mas não encaminhada ao atendimento'
      );
    }

    if (context?.automationPaused) return;
    await this.setSession(customerPhone, 'support_media');
    const forwardingText = forwarded
      ? 'encaminhei para a equipe conferir'
      : 'registrei para a equipe conferir';

    if (isLikelyReceipt(inbound)) {
      const autonomous = await this.runAutonomousConversation({
        phone: customerPhone,
        text: inbound.text || 'Enviei um comprovante de pagamento.',
        contentType: inbound.kind === 'image' ? 'IMAGE' : inbound.kind === 'pdf' ? 'PDF' : 'DOCUMENT',
        messageId
      });
      if (autonomous?.handled) {
        return this.replyAutonomous(jid, autonomous, customerPhone);
      }
      return this.reply(
        jid,
        `✅ Recebi seu comprovante/arquivo e ${forwardingText}. A renovação só será feita depois da confirmação oficial do pagamento.`,
        customerPhone
      );
    }
    return this.reply(
      jid,
      `✅ Recebi sua ${inbound.kind === 'image' ? 'imagem' : inbound.kind === 'video' ? 'vídeo' : 'arquivo'} e ${forwardingText}.`,
      customerPhone
    );
  }

  async handleMessage(message) {
    if (!this.socket || message.key.fromMe || message.key.remoteJid?.endsWith('@g.us')) return;
    const customerJid = await resolveCustomerJid(message.key, this.phoneByLid,
      (lidJid) => this.socket?.signalRepository?.lidMapping?.getPNForLID(lidJid));
    const key = customerJid || message.key.remoteJid;
    const previous = this.messageQueues.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => this.#handleMessage(message));
    this.messageQueues.set(key, current);
    try { return await current; }
    finally { if (this.messageQueues.get(key) === current) this.messageQueues.delete(key); }
  }

  async #handleMessage(message) {
    if (!this.socket || message.key.fromMe || message.key.remoteJid?.endsWith('@g.us')) return;
    const jid = message.key.remoteJid;
    const messageId = String(message.key.id || '');
    if (messageId && this.#alreadyProcessed(messageId)) return;
    const customerJid = await resolveCustomerJid(
      message.key,
      this.phoneByLid,
      (lidJid) => this.socket?.signalRepository?.lidMapping?.getPNForLID(lidJid)
    );
    if (!customerJid) {
      return this.reply(
        jid,
        'Não consegui confirmar seu número nesta mensagem. Envie uma nova mensagem de texto ou digite *ATENDENTE*.'
      );
    }
    const customerPhone = phoneFromWhatsAppJid(customerJid);
    if (!customerPhone) {
      return this.reply(
        jid,
        'Não consegui confirmar seu número nesta mensagem. Envie uma nova mensagem de texto ou digite *ATENDENTE*.'
      );
    }
    const inbound = inspectInboundMessage(message);
    if (inbound.kind === 'ignored') return;
    if (isMediaMessage(inbound) && inbound.kind !== 'audio') {
      return this.#handleAttachment({ message, inbound, jid, customerPhone, messageId });
    }

    let text = inbound.text;
    let inboundLogText = text;
    if (inbound.kind === 'audio') {
      let buffer;
      try {
        buffer = await this.#downloadInboundMedia(message);
        const transcription = await this.transcribeAudio(customerPhone, buffer, inbound.media);
        text = String(transcription?.text || '').trim();
      } catch (error) {
        this.logger?.warn?.(
          { error: error.message, messageId },
          'Áudio recebido, mas a transcrição não foi concluída'
        );
      }
      inboundLogText = buildMediaLogText(inbound, text);
      if (!text) {
        const context = await this.registerInbound(
          customerPhone,
          message.pushName,
          inboundLogText,
          messageId || undefined
        );
        if (context?.duplicate) return;
        if (!context?.automationPaused) await this.loadCustomerContext(customerPhone, 'SUPPORT', { messageId });
        let forwarded = false;
        if (buffer) {
          forwarded = await this.#forwardMediaForReview({
            buffer,
            inbound,
            customerPhone,
            displayName: context?.customer?.name || message.pushName
          }).catch(() => false);
        }
        if (context?.automationPaused) return;
        await this.setSession(customerPhone, 'support_media');
        return this.reply(
          jid,
          `🎧 Recebi seu áudio. Não consegui transcrevê-lo agora, mas ${forwarded ? 'encaminhei' : 'registrei'} para o atendimento humano.`,
          customerPhone
        );
      }
    }

    if (!text) {
      const unknownText = `[Mensagem do WhatsApp recebida: ${inbound.type}]`;
      const context = await this.registerInbound(
        customerPhone,
        message.pushName,
        unknownText,
        messageId || undefined
      );
      if (context?.duplicate || context?.automationPaused) return;
      return this.reply(
        jid,
        'Recebi sua mensagem, mas este formato não permite leitura automática. Envie em *texto*, *áudio*, *imagem* ou *PDF*, ou digite *ATENDENTE*.',
        customerPhone
      );
    }
    const context = await this.registerInbound(
      customerPhone,
      message.pushName,
      inboundLogText,
      messageId || undefined
    );
    if (context?.duplicate) return;
    // Withdrawal must reach the durable Core boundary even during a human
    // handoff or a registration draft. It never resumes automatic replies.
    if (this.growthCoreEnabled && isContactOptOutCommand(text)) {
      await this.runAutonomousConversation({
        phone: customerPhone, text,
        contentType: inbound.kind === 'audio' ? 'AUDIO' : 'TEXT', messageId
      });
      return;
    }
    if (context?.automationPaused) return;
    const respond = (content) => this.reply(jid, content, customerPhone);
    const command = normalizeCommand(text);

    if (this.growthCoreEnabled && isAcquisitionCommand(command)) {
      const acquisition = await this.runAutonomousConversation({
        phone: customerPhone, text,
        contentType: inbound.kind === 'audio' ? 'AUDIO' : 'TEXT', messageId
      });
      if (acquisition?.handled) return this.replyAutonomous(jid, acquisition, customerPhone);
    }

    const portalRequest = customerPortalRequest(text,{sessionState:context?.sessionState});
    if (portalRequest) {
      const portalSection=portalRequest.section;
      const link=await this.customerPortalLink(customerPhone,messageId,portalSection);
      const description=({guias:'Guias, aplicativos e vídeos para instalar na sua TV.',avisos:'Avisos do serviço e acesso às novidades.',novidades:'Novidades e publicações do canal do Telegram.',pagamentos:'Escolha seu plano e acompanhe seus pagamentos.'})[portalSection] || 'Seu usuário, senha, DNS, renovação e cadastro básico sem CPF ficam na área do cliente.';
      if(link) return respond(`Sua área do cliente Gate One Pro:\n${link}\n\n${description} Link pessoal de uso único, válido por 15 minutos. Não compartilhe.`);
      return respond('Não consegui abrir sua área do cliente agora. Tente novamente enviando PORTAL ou digite ATENDENTE.');
    }

    const registration = await this.runSelfRegistration({ phone: customerPhone, text, messageId });
    if (registration?.handled) return respond(registration.response_text);

    if (isExplicitMenuCommand(command)) {
      await this.setSession(customerPhone, 'menu');
      return respond(menu);
    }

    if (isHumanSupportCommand(command) || isPaymentOptionsCommand(command) ||
        (context?.sessionState === 'awaiting_plan' && detectPlanCode(command)) ||
        !['awaiting_login', 'awaiting_name', 'awaiting_plan'].includes(context?.sessionState)) {
      const autonomous = await this.runAutonomousConversation({
        phone: customerPhone,
        text,
        contentType: inbound.kind === 'audio' ? 'AUDIO' : 'TEXT',
        messageId,
        planCode: detectPlanCode(command)
      });
      if (autonomous?.handled) {
        if (autonomous.response_facts?.checkout_url && !autonomous.suppress_reply) {
          const link=await this.customerPortalLink(customerPhone,`${messageId}:payment`,'pagamentos');
          if(link) autonomous.response_text+=`\n\nAcompanhe seus pagamentos e dados na área do cliente:\n${link}\nLink pessoal, válido por 15 minutos. Para obter outro, envie PORTAL.`;
        }
        return this.replyAutonomous(jid, autonomous, customerPhone);
      }
    }

    const customer360 = await this.loadCustomerContext(
      customerPhone,
      contextPurposeForCommand(command),
      { messageId }
    );

    if (isHumanSupportCommand(command)) {
      const support = process.env.SUPPORT_WHATSAPP;
      await this.setSession(customerPhone, 'support');
      return respond(
        support
          ? `Certo. Deixei o histórico organizado para a equipe continuar por aqui. Se a espera demorar, digite MENU para voltar às opções automáticas. Se preferir, você também pode chamar: https://wa.me/${support}`
          : 'Certo. Deixei o histórico organizado e a equipe vai continuar por aqui. Se a espera demorar, digite MENU para voltar às opções automáticas.'
      );
    }

    if (['1', 'PLANOS', 'PLANO', 'VALORES'].includes(command)) {
      const plans = await this.listPlans();
      return respond(
        plans ||
          '*Planos Gate One Pro*\n\n• Mensal — R$ 30,00\n• Trimestral — R$ 85,00\n• Semestral — R$ 150,00\n• Anual — R$ 270,00\n\nSe quiser renovar, basta me dizer o nome do plano.'
      );
    }

    if (isGreetingCommand(command)) {
      const contextGreeting = buildContextGreeting(customer360);
      if (contextGreeting) return respond(contextGreeting);
      if (context?.sessionState === 'awaiting_login') {
        return respond(
          'Oi! Para concluir a identificação e recuperar seu plano, qual é o seu *login/ID do Gate One*?'
        );
      }
      if (context?.sessionState === 'awaiting_name') {
        return respond(
          'Oi! Para localizar sua assinatura e continuar de onde paramos, qual é o seu *nome completo*?'
        );
      }
      const greeting = await this.lookupCustomer(customerPhone, message.pushName, 'greeting');
      return respond(
        greeting || `Oi, ${firstName(message.pushName)}! 👋\n${naturalWelcome}`
      );
    }

    if (context?.sessionState === 'awaiting_login') {
      const confirmation = await this.confirmLogin(customerPhone, text);
      if (confirmation?.matched) {
        const resumed = await this.resumePendingIntent(customerPhone, confirmation.name, confirmation);
        return respond(
          resumed ||
            `Cadastro confirmado, ${firstName(confirmation.name)}! Recuperei seu plano e o histórico dos atendimentos. Como posso ajudar?`
        );
      }
      if (confirmation?.needsReview) {
        await this.setSession(customerPhone, 'support');
        return respond(
          'Encontrei o login, mas ele já está ligado a outro número. Preservei os dois cadastros e encaminhei a confirmação para a equipe — você não precisa repetir seus dados.'
        );
      }
      return respond(
        'Não encontrei esse login. Confira exatamente como ele aparece no seu acesso e envie mais uma vez, ou digite *ATENDENTE*.'
      );
    }

    if (context?.sessionState === 'awaiting_name') {
      if (isProbableName(text)) {
        const confirmation = await this.confirmName(customerPhone, text);
        if (confirmation?.needsLogin) {
          return respond(
            `Obrigado, ${firstName(confirmation.name)}. Encontrei um cadastro com esse nome. Para confirmar que ele é seu, qual é o seu *login/ID do Gate One*?`
          );
        }
        if (confirmation?.name) {
          const resumed = await this.resumePendingIntent(customerPhone, confirmation.name, confirmation);
          return respond(
            resumed || `Obrigado, ${firstName(confirmation.name)}! Seu cadastro foi identificado. Como posso ajudar?`
          );
        }
        return respond(
          'Recebi seu nome, mas não consegui salvá-lo agora. Aguarde alguns segundos e envie o nome novamente.'
        );
      }
      return respond(
        'Para localizar sua assinatura com segurança, preciso de uma informação por vez. Qual é o seu *nome completo*?'
      );
    }

    if (['2', 'MINHA CONTA', 'VENCIMENTO', 'CONTA'].includes(command)) {
      const contextAccount = buildContextAccountMessage(customer360);
      if (contextAccount) return respond(contextAccount);
      const account = await this.lookupCustomer(customerPhone, message.pushName);
      if (account) return respond(account);
      await this.setSession(customerPhone, 'awaiting_login', { intent: 'account' });
      return respond(
        'Não localizei a assinatura neste número. Para vincular com segurança, qual é o seu *login/ID do Gate One*?'
      );
    }
    if (['PAGUEI', 'COMPROVANTE'].includes(command)) {
      if (customer360?.customer_id && this.gateCore.configured) {
        const status = await this.gateCore.getRenewalStatus(customer360.customer_id, {}, {
          correlationId: customer360.renewal?.correlation_id || undefined
        }).catch(() => null);
        if (status?.data?.decision && status.data.decision !== 'PAYMENT_REQUIRED') {
          return respond(buildRenewalStatusReply(status));
        }
      }
      return respond(buildPaidContextReply(customer360));
    }
    if (['3', 'RENOVAR', 'PIX', 'PAGAMENTO'].includes(command)) {
      const pending = buildPendingOperationReply(customer360);
      if (pending) return respond(pending);
      if (customer360?.customer_id && this.gateCore.configured) {
        const requested = await this.gateCore.requestRenewal(customer360.customer_id, {
          ...(customer360.subscription?.subscription_id
            ? { subscription_id: customer360.subscription.subscription_id }
            : {})
        }).catch(() => null);
        if (requested?.data?.decision && requested.data.decision !== 'PAYMENT_REQUIRED') {
          return respond(buildRenewalStatusReply(requested));
        }
      }
      await this.setSession(customerPhone, 'awaiting_plan');
      const plans = await this.listPlans();
      return respond(
        `Perfeito! Escolha o plano que deseja renovar:\n\n${plans || '• *MENSAL* — R$ 30,00\n• *TRIMESTRAL* — R$ 85,00\n• *SEMESTRAL* — R$ 150,00\n• *ANUAL* — R$ 270,00'}`
      );
    }
    const planCode = detectPlanCode(command);
    if (planCode) {
      const pending = buildPendingOperationReply(customer360);
      if (pending) return respond(pending);
      const link = await this.createPayment(customerPhone, message.pushName, planCode);
      if (link) return respond(link);
      await this.setSession(customerPhone, 'awaiting_login', {
        intent: 'payment',
        planCode
      });
      return respond(
        'Para localizar sua assinatura e gerar o link correto, qual é o seu *login/ID do Gate One*?'
      );
    }
    if (['HISTORICO', 'MEUS PROBLEMAS', 'PROBLEMAS', 'ATENDIMENTOS'].includes(command)) {
      const history = await this.customerHistory(customerPhone);
      return respond(history || 'Ainda não encontrei atendimentos anteriores vinculados a este número.');
    }
    const assistant = await this.askAssistant(customerPhone, text);
    if (assistant) return respond(assistant);
    if (context?.supportMessage) return respond(context.supportMessage);
    return respond(
      'Não consegui entender bem o que aconteceu. Pode me explicar em uma frase? Se preferir ver as opções, escreva *MENU*.'
    );
  }

  async resumePendingIntent(phone, name, confirmation = {}) {
    if (confirmation.pendingIntent === 'payment' && confirmation.pendingPlanCode) {
      return this.createPayment(phone, name, confirmation.pendingPlanCode);
    }
    if (confirmation.pendingIntent === 'account') {
      return this.lookupCustomer(phone, name);
    }
    return null;
  }

  async replyAutonomous(jid, turn, phone) {
    if (turn.suppress_reply === true) return;
    if (turn.conversation_state) await this.setSession(phone, turn.conversation_state);
    return this.reply(jid, turn.response_text, phone);
  }

  async reply(jid, text, customerJid = jid) {
    if (typeof text !== 'string' || !text.trim()) return;
    const sent = await this.#sendBotMessage(jid, { text });
    this.logOutbound(customerJid, text, sent?.key?.id).catch(() => {});
    return sent;
  }

  #alreadyProcessed(messageId) {
    const now = Date.now();
    for (const [id, timestamp] of this.processedMessageIds) {
      if (now - timestamp > 30 * 60 * 1000) this.processedMessageIds.delete(id);
    }
    if (this.processedMessageIds.has(messageId)) return true;
    this.processedMessageIds.set(messageId, now);
    if (this.processedMessageIds.size > 2000) {
      const oldest = this.processedMessageIds.keys().next().value;
      if (oldest) this.processedMessageIds.delete(oldest);
    }
    return false;
  }

  async sendTo(phone, text) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits || !this.socket || this.status !== 'connected') return null;
    return this.#sendBotMessage(`${digits}@s.whatsapp.net`, { text: String(text) });
  }

  async gateOne(
    path,
    body,
    { required = false, timeoutMs = 12_000, attempts = 3 } = {}
  ) {
    if (!this.gateCore.configured) {
      if (required) throw new Error('Integração interna com o Gate One não configurada.');
      return null;
    }
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const data = await withTimeout(
          this.gateCore.postLegacy(path, body),
          timeoutMs,
          'a consulta ao cadastro demorou demais'
        );
        return data;
      } catch (error) {
        lastError = error;
        if (error.retryable === false) break;
      }
      if (attempt < attempts - 1) await wait(300 * (attempt + 1));
    }
    this.lastError = `Falha na integração ${path}: ${lastError?.message || 'erro desconhecido'}`;
    if (required) throw lastError || new Error('Gate One indisponível.');
    return null;
  }

  async loadCustomerContext(phone, purpose = 'CONVERSATION', { messageId = null } = {}) {
    if (!this.gateCore.configured) return null;
    try {
      const response = await withTimeout(
        this.gateCore.getCustomerContextByIdentity({
          type: 'WHATSAPP',
          provider: 'whatsapp',
          value: phone
        }, {
          purpose,
          channel: 'WHATSAPP',
          recentMessageLimit: 12,
          memoryLimit: 6
        }),
        12_000,
        'a resolução do contexto demorou demais'
      );
      const customer360 = customer360FromResponse(response);
      this.logger?.info?.({
        message_id: messageId,
        customer_id: customer360?.customer_id || null,
        context_snapshot_id: response?.data?.context_snapshot_id || null,
        correlation_id: response?.correlation_id || null,
        purpose,
        result: customer360?.context_status || response?.error?.code || 'UNAVAILABLE'
      }, 'Contexto do cliente consultado');
      return customer360;
    } catch (error) {
      this.logger?.warn?.({
        message_id: messageId,
        purpose,
        code: error.code || null
      }, 'Contexto do cliente indisponível; fallback legado preservado');
      return null;
    }
  }

  async runAutonomousConversation({ phone, text, contentType = 'TEXT', messageId, planCode = null }) {
    try {
      const turn = await withTimeout(processAutonomousOperation(this.gateCore, {
        conversationId: `whatsapp:${phone}`,
        messageId: messageId || `local:${phone}:${Date.now()}`,
        phone,
        text,
        contentType,
        planCode
      }), 15_000, 'o agente de conversação demorou demais');
      this.logger?.info?.({
        message_id: messageId || null,
        customer_id: turn?.customer_id || null,
        context_snapshot_id: turn?.context_snapshot_id || null,
        correlation_id: turn?.correlation_id || null,
        intent: turn?.intent || null,
        confidence: turn?.confidence || null,
        policy: turn?.policy_result || null,
        tool: turn?.proposed_action || null,
        result: turn?.outcome || 'UNAVAILABLE',
        response_status: turn?.response_status || null
      }, 'Turno autônomo consultado');
      return turn;
    } catch (error) {
      this.logger?.warn?.({
        message_id: messageId || null,
        code: error.code || null
      }, 'GateConversationAgent indisponível; compatibility adapter preservado');
      return null;
    }
  }

  async runSelfRegistration({ phone, text, messageId }) {
    const result = await this.gateOne('/api/integrations/whatsapp/registration', {
      whatsapp: phone, text, messageId: messageId || `local:${phone}:${Date.now()}`
    }, { required: true, attempts: 1, timeoutMs: 8000 });
    if (typeof result?.handled !== 'boolean' || (result.handled &&
        (typeof result.response_text !== 'string' || !result.response_text.trim()))) {
      throw new Error('REGISTRATION_RESPONSE_INVALID');
    }
    return result;
  }

  async customerPortalLink(phone,messageId,section) {
    if(section!==undefined && section!==null && !['guias','avisos','novidades','pagamentos'].includes(section)) return null;
    try {
      const result=await this.gateOne('/api/integrations/whatsapp/portal',{whatsapp:phone,messageId:messageId || `portal:${phone}:${Date.now()}`},{required:true,attempts:1,timeoutMs:8000});
      const url=new URL(result?.portalUrl);
      const expected=new URL(process.env.GATE_ONE_BASE_URL || process.env.GATE_ONE_URL || this.baseUrl || 'https://gateoneserver-production.up.railway.app');
      if(url.protocol!=='https:' || url.origin!==expected.origin || url.username || url.password || url.search || url.pathname!=='/cliente' || !/^#[A-Za-z0-9_-]{32,100}$/.test(url.hash)) return null;
      if(section)url.searchParams.set('aba',section);
      return url.href;
    } catch(error) { this.logger?.warn?.({code:'PORTAL_LINK_UNAVAILABLE'},'Área do cliente indisponível'); return null; }
  }

  async registerInbound(phone, displayName, text, messageId) {
    return this.gateOne('/api/integrations/whatsapp/inbound', {
      whatsapp: phone,
      displayName,
      text,
      messageId
    }, { required: true });
  }

  async recordHumanActivity(phone, messageId, occurredAt) {
    return this.gateOne('/api/integrations/whatsapp/human-activity', {
      whatsapp: phone, messageId, occurredAt
    }, { required: true, attempts: 2, timeoutMs: 8000 });
  }

  async transcribeAudio(phone, buffer, media = {}) {
    return this.gateOne('/api/integrations/whatsapp/transcribe', {
      whatsapp: phone,
      audioBase64: buffer.toString('base64'),
      mimetype: media.mimetype || 'audio/ogg',
      fileName: media.fileName || 'audio-whatsapp.ogg'
    }, {
      required: true,
      timeoutMs: 50_000,
      // A resposta pode se perder depois de a transcrição ter sido cobrada.
      // Não repetimos automaticamente esta chamada.
      attempts: 1
    });
  }

  async confirmName(phone, name) {
    return this.gateOne('/api/integrations/whatsapp/name', {
      whatsapp: phone,
      name
    }, { required: true });
  }

  async confirmLogin(phone, login) {
    return this.gateOne('/api/integrations/whatsapp/login', {
      whatsapp: phone,
      login
    }, { required: true });
  }

  async setSession(phone, state, data = {}) {
    return this.gateOne('/api/integrations/whatsapp/session', {
      whatsapp: phone,
      state,
      data
    });
  }

  async logOutbound(phone, text, messageId) {
    const normalizedPhone = normalizeGateOnePhone(phone);
    if (!normalizedPhone) return null;
    return this.gateOne('/api/integrations/whatsapp/outbound', {
      whatsapp: normalizedPhone,
      text,
      ...(messageId ? { messageId } : {})
    });
  }

  async lookupCustomer(phone, name, mode = 'full') {
    const data = await this.gateOne('/api/integrations/whatsapp/customer', { whatsapp: phone, name });
    return (mode === 'greeting' ? data?.greeting : data?.message) || null;
  }

  async listPlans() {
    const data = await this.gateOne('/api/integrations/whatsapp/plans', {});
    return data?.message || null;
  }

  async createPayment(phone, name, planCode = null) {
    const data = await this.gateOne('/api/integrations/whatsapp/payment', {
      whatsapp: phone,
      name,
      ...(planCode ? { planCode } : {})
    });
    return data?.message || null;
  }

  async latestContent() {
    const data = await this.gateOne('/api/integrations/whatsapp/content', {});
    return data?.message || null;
  }

  async customerHistory(phone) {
    const data = await this.gateOne('/api/integrations/whatsapp/history', {
      whatsapp: phone
    });
    return data?.message || null;
  }

  async askAssistant(phone, question) {
    const data = await this.gateOne('/api/integrations/whatsapp/assistant', {
      whatsapp: phone,
      question
    });
    return data?.message || null;
  }
}
