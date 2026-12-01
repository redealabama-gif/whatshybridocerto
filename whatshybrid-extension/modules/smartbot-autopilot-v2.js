/**
 * Vórtex Autopilot v7.6.0
 * Correção completa do sistema de resposta automática
 * + Integração com ConfidenceSystem
 * + Digitação humana aprimorada
 */
(function() {
  'use strict';

  const CONFIG = {
    enabled: false,
    delay: { min: 2000, max: 5000 },
    typingDelay: { min: 25, max: 65 },
    maxQueue: 50,
    processedKey: 'whl_autopilot_processed',
    useConfidenceSystem: true,  // Usar sistema de confiança
    // v9.5.4: Raised from 70→85. Autopilot decisions are unsupervised (no human curation),
    // so they need higher confidence than manual suggestions. 70 corresponded to "copilot" tier
    // (human-in-the-loop); 85 sits between copilot and autonomous (≥90), which is the right
    // band for "auto-send only when very confident, otherwise queue for review".
    minConfidence: 85,          // Confiança mínima para auto-send
    // FASE 4b — Gate por intenção: limiar MENOR para mensagens obviamente de
    // baixo risco (saudação/horário/agradecimento). Só reduz nesses casos e
    // nunca sobe acima de minConfidence. O backend (AutopilotGuard) ainda manda:
    // se recomendar revisão, não envia, independentemente da confiança.
    minConfidenceLowStakes: 70,
    requireCopilotMode: true,   // Requer modo copiloto ativo

    // Configuráveis via UI (autopilot-handlers.js)
    SKIP_GROUPS: true,
    MAX_RESPONSES_PER_HOUR: 30,
    DELAY_BETWEEN_CHATS: 10000, // ms
    WORKING_HOURS: { enabled: false, start: 8, end: 22 }
  };

  // v9.7.x — Persistência de config. Antes setConfig() só mutava CONFIG em
  // memória → ao recarregar a página, tudo resetava (só a blacklist sobrevivia).
  // Agora gravamos as chaves "Configuráveis via UI" em chrome.storage.local.
  const CONFIG_STORAGE_KEY = 'whl_autopilot_config';
  // Subset whitelist — só chaves seguras de persistir. Não persistimos `enabled`
  // (estado de runtime, não config) nem `processedKey` (interno).
  const PERSISTED_KEYS = [
    'SKIP_GROUPS',
    'MAX_RESPONSES_PER_HOUR',
    'DELAY_BETWEEN_CHATS',
    'WORKING_HOURS',
    'minConfidence',
    'minConfidenceLowStakes',
    'requireCopilotMode',
    'useConfidenceSystem',
  ];

  function persistConfig() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      const snapshot = {};
      for (const k of PERSISTED_KEYS) {
        if (k in CONFIG) snapshot[k] = CONFIG[k];
      }
      chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: snapshot });
    } catch (e) {
      console.warn('[Autopilot] persistConfig falhou:', e?.message);
    }
  }

  async function restoreConfig() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      const res = await new Promise(r => chrome.storage.local.get(CONFIG_STORAGE_KEY, r));
      const saved = res?.[CONFIG_STORAGE_KEY];
      if (!saved || typeof saved !== 'object') return;
      for (const k of PERSISTED_KEYS) {
        if (k in saved) CONFIG[k] = saved[k];
      }
      console.log('[Autopilot] ⚙️  Config restaurada de chrome.storage:', saved);
    } catch (e) {
      console.warn('[Autopilot] restoreConfig falhou:', e?.message);
    }
  }

  // Restaura assim que o módulo carrega — antes de qualquer scheduleProcess
  restoreConfig();

  const AUTOPILOT_LIMITS = {
    maxMessagesPerMinute: 3,
    maxMessagesPerHour: 30,
    minDelayBetweenChats: 10000 // 10s
  };

  const state = {
    running: false,
    paused: false,
    processing: false,
    processingLock: false, // MUTEX para evitar race conditions
    abortController: null, // PEND-MED-009: AbortController para kill switch instantâneo
    queue: [],
    processed: new Set(),
    blacklist: new Set(),
    blacklistOperationQueue: [], // Fila de operações de blacklist
    blacklistOperationRunning: false, // Lock para operações de blacklist
    currentChat: null,
    stats: {
      received: 0,
      replied: 0,
      repliedConfirmed: 0, // Novo: apenas após confirmação de envio
      failed: 0,
      skippedLowConfidence: 0,
      skippedEscalated: 0, // FASE 3b: backend recomendou humano (não auto-enviado)
      skippedGroups: 0,
      skippedBlacklisted: 0,
      skippedNoText: 0,
      skippedWorkingHours: 0,
      skippedRateLimit: 0
    },
    rateLimits: {
      perMinute: [],
      perHour: [],
      lastChatAt: 0
    }
  };

  // Referência do interval de binding para cleanup
  let eventBusBindingInterval = null;

  // Cache do próprio número para verificação fromMe
  let myOwnNumber = null;

  /**
   * Obtém o próprio número do usuário (para fallback fromMe)
   */
  async function getMyOwnNumber() {
    if (myOwnNumber) return myOwnNumber;

    try {
      // Método 1: Via Store.Me
      if (window.Store?.Me?.getMeContact) {
        const me = window.Store.Me.getMeContact();
        myOwnNumber = me?.id?.user || me?.id?._serialized?.split('@')[0];
        if (myOwnNumber) {
          console.log('[Autopilot] Próprio número detectado via Store.Me:', myOwnNumber);
          return myOwnNumber;
        }
      }

      // Método 2: Via Store.Conn
      if (window.Store?.Conn?.wid?.user) {
        myOwnNumber = window.Store.Conn.wid.user;
        console.log('[Autopilot] Próprio número detectado via Store.Conn:', myOwnNumber);
        return myOwnNumber;
      }

      // Método 3: Via WAPI
      if (window.WAPI?.getOwnNumber) {
        myOwnNumber = await window.WAPI.getOwnNumber();
        if (myOwnNumber) {
          console.log('[Autopilot] Próprio número detectado via WAPI:', myOwnNumber);
          return myOwnNumber;
        }
      }
    } catch (error) {
      console.warn('[Autopilot] Erro ao obter próprio número:', error);
    }

    return myOwnNumber;
  }

  // ============================================
  // AsyncMutex - Previne race conditions
  // ============================================
  class AsyncMutex {
    constructor() {
      this._locked = false;
      this._queue = [];
    }

    async acquire() {
      return new Promise((resolve) => {
        if (!this._locked) {
          this._locked = true;
          resolve();
        } else {
          this._queue.push(resolve);
        }
      });
    }

    release() {
      if (this._queue.length > 0) {
        const next = this._queue.shift();
        next();
      } else {
        this._locked = false;
      }
    }

    get isLocked() {
      return this._locked;
    }
  }

  // Mutex global para processamento
  const processingMutex = new AsyncMutex();
  
  // Mutex para operações de estado (start/stop/pause)
  const stateMutex = new AsyncMutex();

  // ============================================
  // StorageQueue - Operações atômicas de storage
  // ============================================
  class StorageQueue {
    constructor() {
      this._queue = [];
      this._processing = false;
    }

    async enqueue(operation) {
      return new Promise((resolve, reject) => {
        this._queue.push({ operation, resolve, reject });
        this._processNext();
      });
    }

    async _processNext() {
      if (this._processing || this._queue.length === 0) return;
      
      this._processing = true;
      const { operation, resolve, reject } = this._queue.shift();
      
      try {
        const result = await operation();
        resolve(result);
      } catch (error) {
        reject(error);
      } finally {
        this._processing = false;
        if (this._queue.length > 0) {
          this._processNext();
        }
      }
    }
  }

  // Queue para operações de blacklist (evita race conditions)
  const blacklistStorageQueue = new StorageQueue();

  // ============================================
  // Helpers de Storage Híbrido (Chrome + Local)
  // ============================================
  const storage = {
    get: (key) => {
      return new Promise((resolve) => {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.get(key, (res) => resolve(res[key]));
        } else {
          try {
            const item = localStorage.getItem(key);
            resolve(item ? JSON.parse(item) : null);
          } catch (e) {
            resolve(localStorage.getItem(key));
          }
        }
      });
    },
    set: (key, value) => {
      return new Promise((resolve) => {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ [key]: value }, resolve);
        } else {
          localStorage.setItem(key, JSON.stringify(value));
          resolve();
        }
      });
    }
  };

  const BLACKLIST_STORAGE_KEY = 'whl_autopilot_blacklist';

  /**
   * Carrega blacklist de forma thread-safe usando StorageQueue
   */
  async function loadBlacklist() {
    return blacklistStorageQueue.enqueue(async () => {
      try {
        const saved = await storage.get(BLACKLIST_STORAGE_KEY);
        if (saved) {
          const arr = Array.isArray(saved) ? saved : JSON.parse(saved);
          state.blacklist = new Set(arr);
          console.log('[Autopilot] ✅ Blacklist carregada:', state.blacklist.size, 'itens');
        }
        return state.blacklist;
      } catch (e) {
        console.error('[Autopilot] Erro ao carregar blacklist:', e);
        return state.blacklist;
      }
    });
  }

  /**
   * Adiciona item à blacklist de forma atômica
   * @param {string} chatId - ID do chat a adicionar
   */
  async function addToBlacklistAtomic(chatId) {
    return blacklistStorageQueue.enqueue(async () => {
      // Recarregar estado atual do storage
      const saved = await storage.get(BLACKLIST_STORAGE_KEY);
      const currentSet = new Set(Array.isArray(saved) ? saved : []);
      
      // Adicionar
      const normalized = normalizeChatId(chatId);
      if (!normalized) return false;
      
      currentSet.add(normalized);
      state.blacklist = currentSet;
      
      // Salvar
      await storage.set(BLACKLIST_STORAGE_KEY, [...currentSet]);
      console.log('[Autopilot] ✅ Adicionado à blacklist:', normalized);
      return true;
    });
  }

  /**
   * Remove item da blacklist de forma atômica
   * @param {string} chatId - ID do chat a remover
   */
  async function removeFromBlacklistAtomic(chatId) {
    return blacklistStorageQueue.enqueue(async () => {
      // Recarregar estado atual do storage
      const saved = await storage.get(BLACKLIST_STORAGE_KEY);
      const currentSet = new Set(Array.isArray(saved) ? saved : []);
      
      // Remover
      const normalized = normalizeChatId(chatId);
      if (!normalized) return false;
      
      const deleted = currentSet.delete(normalized);
      if (!deleted) return false;
      
      state.blacklist = currentSet;
      
      // Salvar
      await storage.set(BLACKLIST_STORAGE_KEY, [...currentSet]);
      console.log('[Autopilot] ✅ Removido da blacklist:', normalized);
      return true;
    });
  }
  
  // Alias para compatibilidade com código existente
  function enqueueBlacklistAdd(chatId) {
    addToBlacklistAtomic(chatId);
  }
  
  function enqueueBlacklistRemove(chatId) {
    removeFromBlacklistAtomic(chatId);
  }
  
  function saveBlacklist() {
    // Salvar estado atual
    storage.set(BLACKLIST_STORAGE_KEY, [...state.blacklist]);
  }

  // E3-10: lista negra e configuração que chegam por outro caminho (a
  // restauração traz o que o dono ajustou no outro computador) valem na hora.
  // Antes, o autopiloto seguia respondendo a conversa bloqueada lá até esta
  // página recarregar, e o próximo ajuste daqui desfazia o que tinha chegado.
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes[BLACKLIST_STORAGE_KEY]) {
        let lista = changes[BLACKLIST_STORAGE_KEY].newValue;
        if (typeof lista === 'string') {
          try { lista = JSON.parse(lista); } catch (_) { lista = []; }
        }
        state.blacklist = new Set(Array.isArray(lista) ? lista : []);
      }
      if (changes[CONFIG_STORAGE_KEY]) {
        const salvo = changes[CONFIG_STORAGE_KEY].newValue;
        if (salvo && typeof salvo === 'object') {
          for (const k of PERSISTED_KEYS) {
            if (k in salvo) CONFIG[k] = salvo[k];
          }
        }
      }
    });
  }

  async function loadRateLimits() {
    try {
      const saved = await storage.get('whl_autopilot_rate_limits');
      if (saved) {
        const parsed = typeof saved === 'string' ? JSON.parse(saved) : saved;
        state.rateLimits.perMinute = Array.isArray(parsed.perMinute) ? parsed.perMinute : [];
        state.rateLimits.perHour = Array.isArray(parsed.perHour) ? parsed.perHour : [];
        state.rateLimits.lastChatAt = parsed.lastChatAt || 0;
      }
    } catch (e) {
      console.warn('[Autopilot] Erro ao carregar rate limits:', e);
    }
  }

  function saveRateLimits() {
    try {
      storage.set('whl_autopilot_rate_limits', {
        perMinute: state.rateLimits.perMinute,
        perHour: state.rateLimits.perHour,
        lastChatAt: state.rateLimits.lastChatAt
      });
    } catch (e) {
      console.warn('[Autopilot] Erro ao salvar rate limits:', e);
    }
  }

  function isBlacklisted(chatIdOrPhone) {
    const raw = String(chatIdOrPhone || '');
    const phone = raw.replace(/\D/g, '');
    const fullId = phone ? `${phone}@c.us` : '';
    return state.blacklist.has(raw) || (phone && state.blacklist.has(phone)) || (fullId && state.blacklist.has(fullId));
  }

  // ============================================
  // 7.1 - Reutilizar openChatByPhone do disparo
  // ============================================
  async function openChatByPhone(phone) {
    const cleanPhone = phone.replace(/\D/g, '');
    
    // Método 1: Via Store.Cmd (mais confiável)
    if (window.Store?.Chat?.find && window.Store?.Cmd?.openChatAt) {
      try {
        const chat = await window.Store.Chat.find(cleanPhone + '@c.us');
        if (chat) {
          await window.Store.Cmd.openChatAt(chat);
          console.log('[Autopilot] ✅ Chat aberto via Store.Cmd');
          return true;
        }
      } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
    }
    
    // Método 2: Via Store.Chat
    if (window.Store?.Chat?.find) {
      try {
        const chat = await window.Store.Chat.find(cleanPhone + '@c.us');
        if (chat) {
          chat.open?.();
          console.log('[Autopilot] ✅ Chat aberto via Store.Chat');
          return true;
        }
      } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
    }
    
    // IA-44: sem "Método 3" por URL. Clicar em https://web.whatsapp.com/send?phone=…
    // recarrega o WhatsApp Web inteiro: a fila em memória se perde e o Autopilot
    // volta desligado. Sem conseguir abrir, ensureChatActive tenta de novo e,
    // por fim, manda para revisão humana (open_failed).
    return false;
  }

  // ============================================
  // 7.2 - Reutilizar sendMessageViaInput do disparo
  // ============================================
  async function sendMessageViaInput(text) {
    const inputSelectors = [
      'footer div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][role="textbox"]',
      '[data-testid="conversation-compose-box-input"]'
    ];
    
    let input = null;
    for (const sel of inputSelectors) {
      input = document.querySelector(sel);
      if (input) break;
    }
    
    if (!input) {
      console.error('[Autopilot] ❌ Campo de input não encontrado');
      return false;
    }
    
    // 7.3/7.11 - Usar digitação humana
    await simulateTyping(input, text);
    
    // 7.12 - Clicar no botão send
    await sleep(300);
    const sendBtn = document.querySelector('[data-testid="send"]') ||
                    document.querySelector('button[aria-label*="Enviar"]') ||
                    document.querySelector('span[data-icon="send"]')?.parentElement;
    
    if (sendBtn) {
      sendBtn.click();
      console.log('[Autopilot] ✅ Mensagem enviada');
      return true;
    }
    
    // Fallback: Enter
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
    return true;
  }

  // ============================================
  // 7.3/7.11 - Integrar humanTyping (aprimorado)
  // ============================================
  async function simulateTyping(input, text) {
    if (!text || !input) return;
    
    // Verificar rate limit antes de digitar
    if (window.HumanTyping?.checkRateLimit && !window.HumanTyping.checkRateLimit()) {
      console.warn('[Autopilot] ⚠️ Rate limit atingido, aguardando...');
      await sleep(5000);
    }
    
    // Pausas aleatórias antes de digitar (anti-ban)
    if (window.HumanTyping?.maybeRandomLongPause) {
      await window.HumanTyping.maybeRandomLongPause();
    }
    
    // Pausar um pouco para simular leitura
    await sleep(Math.random() * 1000 + 500);
    
    // Usar módulo HumanTyping se disponível
    if (window.HumanTyping?.type) {
      try {
        console.log('[Autopilot] ⌨️ Digitando com HumanTyping...');
        await window.HumanTyping.type(input, text, {
          minDelay: CONFIG.typingDelay.min,
          maxDelay: CONFIG.typingDelay.max,
          chunkSize: 2
        });
        
        // Registrar mensagem enviada
        if (window.HumanTyping.recordMessageSent) {
          window.HumanTyping.recordMessageSent();
        }
        return;
      } catch (e) {
        console.warn('[Autopilot] ⚠️ HumanTyping falhou, usando fallback:', e.message);
      }
    }
    
    // Fallback: digitação manual com variação humana
    console.log('[Autopilot] ⌨️ Digitando com fallback manual...');
    input.focus();
    await sleep(100);
    
    // Limpar campo antes de digitar
    input.textContent = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(50);
    
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      
      // Inserir caractere
      document.execCommand('insertText', false, char);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      
      // Delay variável baseado no caractere
      let delay = Math.random() * 40 + 20;
      
      // Pausas maiores após pontuação
      if ('.!?'.includes(char)) {
        delay += Math.random() * 200 + 100;
      } else if (',;:'.includes(char)) {
        delay += Math.random() * 100 + 50;
      } else if (char === ' ' && Math.random() > 0.8) {
        // Pausa ocasional entre palavras
        delay += Math.random() * 150;
      }
      
      // Simular "typo" ocasional (1% de chance)
      if (Math.random() < 0.01 && i < text.length - 1 && /[a-zA-Z]/.test(char)) {
        // Digita letra errada e corrige
        document.execCommand('insertText', false, 'x');
        await sleep(100);
        document.execCommand('delete', false, null);
        await sleep(80);
      }
      
      await sleep(delay);
    }
  }

  // ============================================
  // 7.14 - Verificar sistema de confiança
  // ============================================
  // FASE 4b — Detector LOCAL mínimo de mensagens de baixo risco (saudação,
  // agradecimento, despedida, "que horas/horário"). Usado SÓ para escolher o
  // limiar de confiança PRÉ-geração; a classificação autoritativa de intenção
  // continua no backend (AutopilotGuard). Conservador de propósito: casa só
  // aberturas óbvias, para não afrouxar o limiar de mensagens de verdade.
  // Padrão JÁ normalizado (minúsculo, sem acento) — \b do JS é ASCII e quebra
  // após letra acentuada, então normalizamos o texto antes de testar.
  const LOW_STAKES_MSG_RE = /^\s*(oi+|ola+|opa|e ai|eae|alo|hey|bom dia|boa tarde|boa noite|tudo bem|tudo certo|obrigad[oa]|obrigadissimo|valeu|vlw|brigad[oa]|tchau|ate (mais|logo|breve)|falou|que horas|qual (o |e o )?horario|horario de (atendimento|funcionamento))\b/;

  function isLowStakesMessage(text) {
    const t = String(text || '').trim();
    // Só aberturas curtas e óbvias. Mensagens longas (mesmo começando com
    // saudação) costumam carregar um pedido substantivo → mantêm o limiar normal.
    if (!t || t.length > 64) return false;
    const norm = t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    return LOW_STAKES_MSG_RE.test(norm);
  }

  // IA-04 — kill switch: módulo KillSwitch (status do backend, cacheado) ou
  // resposta 503 KILL_SWITCH do backend → o autopilot para e não usa IA local.
  function isKillSwitchActive() {
    try {
      const ks = window.KillSwitch;
      return !!(ks && typeof ks.isFeatureDisabled === 'function' &&
        (ks.isFeatureDisabled('autopilot') || ks.isFeatureDisabled('ai')));
    } catch (_) { return false; }
  }

  function isKillSwitchError(e) {
    return !!(e && (e.code === 'KILL_SWITCH' || (e.body && e.body.error === 'kill_switch')));
  }

  // IA-05 — reserva da mensagem no service worker: com duas abas abertas, só
  // a que reservar primeiro responde. Sem resposta do service worker (contexto
  // da extensão inválido, SW mudo) → não responde (fail-closed).
  function claimMessage(id) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (r) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(r && typeof r.granted === 'boolean' ? r : { granted: false, reason: 'no_response' });
      };
      timer = setTimeout(() => finish({ granted: false, reason: 'timeout' }), 3000);
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
          finish({ granted: false, reason: 'no_runtime' });
          return;
        }
        chrome.runtime.sendMessage({ type: 'WHL_AUTOPILOT_CLAIM', key: `autopilot:${id}` }, (resp) => {
          const err = chrome.runtime?.lastError;
          finish(err ? { granted: false, reason: 'runtime_error' } : resp);
        });
      } catch (_) {
        finish({ granted: false, reason: 'runtime_error' });
      }
    });
  }

  async function checkConfidenceSystem(item) {
    // Se desabilitado, permitir sempre
    if (!CONFIG.useConfidenceSystem) {
      return { canSend: true, reason: 'confidence_disabled', score: null };
    }
    
    // Verificar se ConfidenceSystem está disponível
    if (!window.confidenceSystem) {
      console.warn('[Autopilot] ⚠️ ConfidenceSystem não disponível');
      return { canSend: false, reason: 'no_confidence_system' };
    }
    
    // Garantir que está inicializado
    if (!window.confidenceSystem.initialized) {
      await window.confidenceSystem.init();
    }
    
    // Verificar se modo copiloto está ativo
    if (CONFIG.requireCopilotMode && !window.confidenceSystem.copilotEnabled) {
      console.log('[Autopilot] ⏸️ Modo copiloto desativado');
      return { canSend: false, reason: 'copilot_disabled' };
    }
    
    // Verificar score de confiança. FASE 4b: mensagens obviamente de baixo risco
    // (saudação/horário/agradecimento) usam um limiar MENOR — auto-enviam com
    // confiança menor. Nunca acima do limiar global (Math.min).
    const score = window.confidenceSystem.getScore?.() || window.confidenceSystem.score || 0;
    const lowStakes = isLowStakesMessage(item.message);
    const threshold = (lowStakes && Number.isFinite(CONFIG.minConfidenceLowStakes))
      ? Math.min(CONFIG.minConfidence, CONFIG.minConfidenceLowStakes)
      : CONFIG.minConfidence;
    if (score < threshold) {
      console.log(`[Autopilot] 📉 Confiança insuficiente: ${score}% < ${threshold}%${lowStakes ? ' (low-stakes)' : ''}`);
      return { canSend: false, reason: 'low_confidence', score, threshold };
    }
    
    // Usar decisão inteligente do ConfidenceSystem
    if (window.confidenceSystem.canAutoSendSmart) {
      const decision = await window.confidenceSystem.canAutoSendSmart(item.message);
      console.log('[Autopilot] 🎯 Decisão do ConfidenceSystem:', decision);
      return decision;
    }
    
    return { canSend: true, reason: 'confidence_ok', score };
  }

  // ============================================
  // 7.4/7.13 - Loop automático (com verificação de confiança)
  // ============================================

  function pruneRateLimits(now = Date.now()) {
    // Limpar janelas
    state.rateLimits.perMinute = state.rateLimits.perMinute.filter(t => now - t < 60 * 1000);
    state.rateLimits.perHour = state.rateLimits.perHour.filter(t => now - t < 60 * 60 * 1000);
  }

  function canSendRateLimited(now = Date.now()) {
    pruneRateLimits(now);

    const maxPerMinute = AUTOPILOT_LIMITS.maxMessagesPerMinute;
    const maxPerHour = Number(CONFIG.MAX_RESPONSES_PER_HOUR ?? AUTOPILOT_LIMITS.maxMessagesPerHour);
    const minDelayBetweenChats = Number(CONFIG.DELAY_BETWEEN_CHATS ?? AUTOPILOT_LIMITS.minDelayBetweenChats);

    if (state.rateLimits.perMinute.length >= maxPerMinute) {
      return { allowed: false, reason: 'rate_limit_minute', retryIn: 10000 };
    }

    if (state.rateLimits.perHour.length >= maxPerHour) {
      return { allowed: false, reason: 'rate_limit_hour', retryIn: 60 * 1000 };
    }

    if (now - state.rateLimits.lastChatAt < minDelayBetweenChats) {
      const retryIn = minDelayBetweenChats - (now - state.rateLimits.lastChatAt);
      return { allowed: false, reason: 'min_delay_between_chats', retryIn };
    }

    return { allowed: true };
  }

  function recordRateLimitSend(now = Date.now()) {
    pruneRateLimits(now);
    state.rateLimits.perMinute.push(now);
    state.rateLimits.perHour.push(now);
    state.rateLimits.lastChatAt = now;
    saveRateLimits();
  }
  
  // ============================================
  // Loop e ingestão (robusto + sem duplicação)
  // ============================================
  let processTimer = null;
  let listenersBound = false;

  function emitRuntimeEvent(event, detail) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'WHL_AUTOPILOT_EVENT', event, detail });
      }
    } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
  }

  function emitWindowEvent(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
  }

  function scheduleProcess(delayMs = 0, force = false) {
    if (!state.running) return;
    const ms = Math.max(0, Number(delayMs) || 0);
    if (processTimer && !force) return;
    // CORREÇÃO: sempre limpar timer anterior antes de criar um novo
    if (processTimer) {
      clearTimeout(processTimer);
      processTimer = null;
    }
    processTimer = setTimeout(() => {
      processTimer = null;
      processQueue().catch(err => {
        console.error('[Autopilot] ❌ Erro no loop:', err);
        emitRuntimeEvent('error', { error: err?.message || String(err) });
      });
    }, ms);
  }

  function stopScheduler() {
    if (processTimer) {
      clearTimeout(processTimer);
      processTimer = null;
    }
  }

  function safeText(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/\u0000/g, '').trim();
  }

  function normalizeChatId(raw) {
    const s = safeText(raw);
    if (!s) return '';
    if (s.includes('@')) return s;
    const phone = s.replace(/\D/g, '');
    return phone ? `${phone}@c.us` : s;
  }

  function isGroupChatId(chatId) {
    const id = safeText(chatId);
    return id.endsWith('@g.us');
  }

  function extractPhoneFromChatId(chatId) {
    const id = safeText(chatId);
    if (!id) return '';
    if (id.endsWith('@g.us')) return '';
    return id
      .replace('@c.us', '')
      .replace('@s.whatsapp.net', '')
      .replace('@lid', '')
      .replace(/\D/g, '');
  }

  function isWithinWorkingHours(date = new Date()) {
    const wh = CONFIG.WORKING_HOURS || {};
    if (!wh.enabled) return true;

    const start = Number(wh.start ?? 8);
    const end = Number(wh.end ?? 22);
    const h = date.getHours();

    if (!Number.isFinite(start) || !Number.isFinite(end)) return true;
    if (start === end) return true; // Sem restrição prática

    if (start < end) return h >= start && h < end;
    // Janela atravessa meia-noite
    return h >= start || h < end;
  }

  function msUntilWorkingHoursStart(date = new Date()) {
    const wh = CONFIG.WORKING_HOURS || {};
    if (!wh.enabled) return 0;
    if (isWithinWorkingHours(date)) return 0;

    const start = Number(wh.start ?? 8);
    if (!Number.isFinite(start)) return 0;

    const next = new Date(date);
    next.setMinutes(0, 0, 0);
    next.setHours(start);
    if (next <= date) next.setDate(next.getDate() + 1);
    return Math.max(0, next.getTime() - date.getTime());
  }

  async function openChatById(chatId) {
    const id = normalizeChatId(chatId);
    if (!id) return false;

    // Método 1: Store.Chat.find + Cmd.openChatAt
    if (window.Store?.Chat?.find && window.Store?.Cmd?.openChatAt) {
      try {
        const chat = await window.Store.Chat.find(id);
        if (chat) {
          await window.Store.Cmd.openChatAt(chat);
          console.log('[Autopilot] ✅ Chat aberto via Store.Cmd (id)');
          return true;
        }
      } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
    }

    // Método 2: chat.open (se existir)
    if (window.Store?.Chat?.find) {
      try {
        const chat = await window.Store.Chat.find(id);
        if (chat?.open) {
          chat.open();
          console.log('[Autopilot] ✅ Chat aberto via chat.open (id)');
          return true;
        }
      } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
    }

    return false;
  }

  async function openChatForItem(item) {
    const chatId = normalizeChatId(item?.chatId || '');
    const phone = safeText(item?.phone);

    if (isGroupChatId(chatId)) {
      return await openChatById(chatId);
    }

    const p = phone || extractPhoneFromChatId(chatId);
    if (!p) return false;

    // Preferir implementação robusta do content/content.js, se disponível
    if (typeof window.openChatByPhone === 'function') {
      try {
        return await window.openChatByPhone(p);
      } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
    }
    return await openChatByPhone(p);
  }

  async function processQueue() {
    if (!state.running || state.paused) return;
    if (state.queue.length === 0) return;

    // v9.4.2 BUG #107: respeita leader election entre múltiplas abas WhatsApp Web.
    // Sem isso, cliente com 2 abas abertas tinha 2 autopilots processando a
    // MESMA fila → respostas IA duplicadas, custo de tokens 2x, mensagens
    // duplicadas no chat (cliente recebia 2x a mesma resposta).
    // Apenas o leader processa; followers ficam idle e são acordados se virarem leader.
    if (window.TabCoordinator?.isLeader && !window.TabCoordinator.isLeader()) {
      // Não é leader — pula processamento desta tab
      return;
    }

    if (isKillSwitchActive()) {
      console.warn('[Autopilot] ✋ Kill switch ligado — parando sem responder');
      emitRuntimeEvent('stopped', { reason: 'kill_switch' });
      stopAutopilot().catch(() => {});
      return;
    }

    // PEND-MED-009: Verificar se foi abortado
    if (state.abortController?.signal.aborted) {
      console.log('[Autopilot] ✋ Operação abortada pelo kill switch');
      return;
    }

    // CORREÇÃO v7.9.13: Usar AsyncMutex para prevenir race conditions
    if (processingMutex.isLocked) {
      console.log('[Autopilot] ⏳ Processamento já em andamento');
      return;
    }

    await processingMutex.acquire();
    state.processing = true;

    let nextDelayOverride = null;
    const item = state.queue.shift();
    // IA-55: o controlador DESTA execução. stopAutopilot() aborta e zera
    // state.abortController — perguntar state.abortController?.signal.aborted
    // depois disso dava undefined e a resposta em andamento era enviada mesmo
    // com o Autopilot parado.
    const runAbort = state.abortController;
    const aborted = () => !state.running || !!runAbort?.signal.aborted;

    try {
      if (!item || !item.id) return;
      if (state.processed.has(item.id)) return;

      // PEND-MED-009: Verificar abort antes de processar
      if (aborted()) {
        console.log('[Autopilot] ✋ Operação abortada - item não processado');
        return;
      }

      // Garantir chatId no item (necessário para blacklist e contexto)
      item.chatId = normalizeChatId(item.chatId || (item.phone ? `${item.phone}@c.us` : ''));

      // Blacklist
      if (state.blacklist && isBlacklisted(item.chatId || item.phone)) {
        console.log(`[Autopilot] 🚫 Chat ${item.chatId || item.phone} está na blacklist. Ignorando.`);
        state.stats.skippedBlacklisted++;
        emitRuntimeEvent('skipped', { reason: 'blacklist', chatId: item.chatId, phone: item.phone });
        return;
      }

      // Horário de trabalho
      if (!isWithinWorkingHours()) {
        // FIX CRÍTICO: msUntilWorkingHoursStart() pode retornar NaN quando
        // wh.start não é número válido → setTimeout(fn, NaN) dispara imediatamente
        // causando processamento em frenesi. Garante mínimo de 60s.
        const rawRetryIn = msUntilWorkingHoursStart();
        const retryIn = Number.isFinite(rawRetryIn) && rawRetryIn > 0
          ? Math.max(60_000, rawRetryIn)
          : 60_000;
        state.stats.skippedWorkingHours++;
        state.queue.unshift(item);
        nextDelayOverride = retryIn;
        emitRuntimeEvent('paused', { reason: 'working_hours', retryIn });
        return;
      }

      console.log('[Autopilot] 🔄 Processando:', item.chatId || item.phone);

      // IA-05 — só a aba que reservar a mensagem responde (antes de gerar, para
      // não pagar a IA duas vezes).
      const claim = await claimMessage(item.id);
      if (!claim.granted) {
        if (claim.reason === 'claimed_by_other_tab') {
          console.log('[Autopilot] 👥 Outra aba já está respondendo:', item.chatId || item.phone);
          state.processed.add(item.id);
          saveProcessed();
          emitRuntimeEvent('skipped', { reason: 'claimed_by_other_tab', chatId: item.chatId });
          return;
        }
        console.warn(`[Autopilot] 🧑‍💼 Sem a trava entre abas (${claim.reason}) → revisão humana`);
        state.stats.skippedEscalated++;
        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', { item, reason: 'claim_unavailable' });
        }
        emitRuntimeEvent('suggestion-only', { chatId: item.chatId, phone: item.phone, reason: 'claim_unavailable' });
        return;
      }

      // Confiança
      const confidenceCheck = await checkConfidenceSystem(item);
      if (!confidenceCheck.canSend) {
        console.log(`[Autopilot] ⏭️ Pulando mensagem: ${confidenceCheck.reason}`);
        state.stats.skippedLowConfidence++;

        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', {
            item,
            reason: confidenceCheck.reason,
            score: confidenceCheck.score
          });
        }

        emitRuntimeEvent('suggestion-only', {
          chatId: item.chatId,
          phone: item.phone,
          reason: confidenceCheck.reason,
          score: confidenceCheck.score
        });

        nextDelayOverride = Math.random() * 1000 + 500;
        return;
      }

      // Rate limit
      const rateCheck = canSendRateLimited();
      if (!rateCheck.allowed) {
        console.warn(`[Autopilot] ⏸️ Aguardando por limites (${rateCheck.reason})`);
        state.stats.skippedRateLimit++;
        state.queue.unshift(item);
        nextDelayOverride = rateCheck.retryIn || 5000;
        emitRuntimeEvent('limitReached', { reason: rateCheck.reason, retryIn: nextDelayOverride });
        return;
      }

      // Abrir chat — e CONFIRMAR que ele ficou ATIVO na tela. Nunca seguir às
      // cegas: se o WhatsApp demora a trocar de conversa (ou o operador clicou
      // em outra), o alvo visível pode ser outro chat → resposta no chat errado.
      // Roda ANTES de gerar, pois o histórico é lido do chat ATIVO.
      const ready = await ensureChatActive(item);
      if (!ready) {
        item.__openAttempts = (item.__openAttempts || 0) + 1;
        if (item.__openAttempts < 3) {
          // Transitório (WA ainda carregando): devolve pra fila e tenta de novo.
          // A mensagem NÃO se perde.
          state.queue.unshift(item);
          nextDelayOverride = 1500 * item.__openAttempts;
          emitRuntimeEvent('skipped', { reason: 'open_unconfirmed', chatId: item.chatId, attempt: item.__openAttempts });
        } else {
          // Não dá pra abrir com segurança → escala pra revisão humana em vez
          // de perder a mensagem OU arriscar enviar no chat errado.
          state.stats.skippedEscalated++;
          if (window.EventBus) {
            window.EventBus.emit('autopilot:suggestion-only', { item, reason: 'open_failed' });
          }
          emitRuntimeEvent('suggestion-only', { chatId: item.chatId, phone: item.phone, reason: 'open_failed' });
        }
        return;
      }

      // PEND-MED-009: Verificar abort antes de gerar resposta
      if (aborted()) {
        console.log('[Autopilot] ✋ Operação abortada após abrir chat');
        return;
      }

      // Gerar resposta (backend soberano via CopilotEngine)
      // IA-02 — resposta pronta do ConfidenceSystem (FAQ / resposta rápida)
      // também passa pela guarda do backend: o orquestrador avalia a MENSAGEM do
      // cliente (pedido de humano, reclamação, tema sensível...). A chamada
      // preenche item.__aiGuard / __responseTier; se a guarda liberar, envia a
      // resposta pronta (texto exato cadastrado), senão vai para revisão.
      let response;
      if (confidenceCheck.answer) {
        await generateResponse(item);
        response = confidenceCheck.answer;
      } else {
        response = await generateResponse(item);
      }
      if (!response) throw new Error('Falha ao gerar resposta');

      // SEGURANÇA — fallback local NÃO é auto-enviado. Quando o Tier 0
      // (orquestrador / "inteligência avançada") cai, a resposta vem do CopilotEngine
      // local, que NÃO traz a guarda de segurança do backend (tema sensível, PII,
      // cliente irritado, alto valor, resposta sem base) nem o treinamento do
      // workspace. Decisão de produto: nesse caso o autopilot NÃO envia sozinho —
      // roteia pra revisão humana com a resposta já gerada (o operador aprova/edita).
      // Assim o autopilot só auto-envia o que a IA avançada de fato aprovou.
      if (item.__responseTier === 'fallback') {
        console.warn(`[Autopilot] 🧑‍💼 Fallback local sem guarda do backend → revisão humana: ${item.chatId || item.phone}`);
        state.stats.skippedEscalated++;
        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', {
            item,
            reason: 'fallback_no_guard',
            suggestion: response,
          });
        }
        emitRuntimeEvent('suggestion-only', {
          chatId: item.chatId,
          phone: item.phone,
          reason: 'fallback_no_guard',
        });
        nextDelayOverride = Math.random() * 1000 + 500;
        return;
      }

      // FASE 3b — Honra a guarda de segurança do backend. Mesmo com confiança
      // alta no cliente, NÃO auto-enviar quando o backend recomenda humano
      // (tema sensível, PII, cliente irritado/reclamação, pedido explícito de
      // atendente, transação de alto valor, ou resposta sem base). Roteia pra
      // sugestão — o humano revisa a resposta já gerada.
      // IA-01 — fail-closed: guarda ausente (backend antigo, resposta que não
      // passou pelo orquestrador, erro de serialização) → revisão humana. O
      // autopilot só envia sozinho o que a guarda do backend liberou.
      const guard = item.__aiGuard;
      if (!guard || typeof guard.allowAutoSend !== 'boolean') {
        console.warn(`[Autopilot] 🧑‍💼 Sem guarda do backend → revisão humana: ${item.chatId || item.phone}`);
        state.stats.skippedEscalated++;
        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', {
            item,
            reason: 'no_backend_guard',
            suggestion: response,
          });
        }
        emitRuntimeEvent('suggestion-only', {
          chatId: item.chatId,
          phone: item.phone,
          reason: 'no_backend_guard',
        });
        nextDelayOverride = Math.random() * 1000 + 500;
        return;
      }
      if (guard.allowAutoSend === false) {
        console.log(`[Autopilot] 🧑‍💼 Escalando p/ humano (backend): ${(guard.reasons || []).join(', ') || guard.primaryReason || 'escalation'}`);
        state.stats.skippedEscalated++;

        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', {
            item,
            reason: 'backend_escalation',
            escalation: guard.reasons || [],
            primaryReason: guard.primaryReason || null,
            suggestion: response, // resposta já gerada — humano aprova/edita
          });
        }
        emitRuntimeEvent('suggestion-only', {
          chatId: item.chatId,
          phone: item.phone,
          reason: 'backend_escalation',
          escalation: guard.reasons || [],
          primaryReason: guard.primaryReason || null,
        });

        nextDelayOverride = Math.random() * 1000 + 500;
        return;
      }

      // FASE 4b — Limiar de confiança por INTENÇÃO (autoritativo do backend).
      // Mesmo liberado pela guarda, exige a confiança mínima do tier: baixo risco
      // passa com menos, normal exige mais. Pega o caso em que o detector local
      // achou "baixo risco" mas o backend classificou como normal → prevalece o
      // limiar do backend e vai pra revisão.
      // IA-01 — fail-closed: a confiança vem em `score` (caminhos internos) ou em
      // `confidence` (formato do ConfidenceSystem.canAutoSendSmart); desconhecida
      // → revisão. Guarda sem minConfidence (WHL_AUTOPILOT_GUARD=0 no backend) →
      // vale o limiar global do cliente (CONFIG.minConfidence).
      const apScore = Number.isFinite(confidenceCheck.score) ? confidenceCheck.score : confidenceCheck.confidence;
      const tierMin = Number.isFinite(guard.minConfidence) ? guard.minConfidence : CONFIG.minConfidence;
      if (!Number.isFinite(apScore) || apScore < tierMin) {
        console.log(`[Autopilot] 🧑‍💼 Confiança ${apScore}% < limiar do tier ${tierMin}% (${guard.riskTier || 'tier'}) → revisão`);
        state.stats.skippedLowConfidence++;
        if (window.EventBus) {
          window.EventBus.emit('autopilot:suggestion-only', {
            item,
            reason: 'tier_confidence',
            riskTier: guard.riskTier || null,
            minConfidence: tierMin,
            score: apScore,
            suggestion: response,
          });
        }
        emitRuntimeEvent('suggestion-only', {
          chatId: item.chatId,
          phone: item.phone,
          reason: 'tier_confidence',
          riskTier: guard.riskTier || null,
          score: apScore,
        });
        nextDelayOverride = Math.random() * 1000 + 500;
        return;
      }

      // PEND-MED-009: Verificar abort antes de enviar
      if (aborted()) {
        console.log('[Autopilot] ✋ Operação abortada antes de enviar mensagem');
        return;
      }

      // Reconfirma o chat ANTES de digitar: gerar a resposta no backend pode
      // ter levado até 30s, tempo de sobra pro operador clicar em outra
      // conversa (ou outra mensagem roubar o foco). Se mudou, reabre; não
      // conseguindo, devolve pra fila — JAMAIS envia no chat errado.
      const stillTarget = await ensureChatActive(item, { retries: 1 });
      if (!stillTarget) {
        console.warn('[Autopilot] ↪️ Chat ativo mudou antes do envio — re-enfileirando:', item.chatId);
        state.queue.unshift(item);
        nextDelayOverride = 1200;
        emitRuntimeEvent('skipped', { reason: 'chat_changed_before_send', chatId: item.chatId });
        return;
      }

      // IA-55: reabrir o chat pode levar segundos — confere de novo antes de digitar.
      if (aborted()) {
        console.log('[Autopilot] ✋ Operação abortada antes de enviar mensagem');
        return;
      }

      // Enviar
      const sent = await sendMessageViaInput(response);
      if (!sent) throw new Error('Falha ao enviar');

      // Confirmação visual (melhor esforço) antes de contar como "confirmado"
      const confirmed = await confirmMessageSent(6000);

      // Registrar envio (rate limit só após sucesso)
      recordRateLimitSend();

      state.processed.add(item.id);
      state.stats.replied++; // Tentativa
      if (confirmed) {
        state.stats.repliedConfirmed++; // Apenas se confirmar ícone/check
      }
      saveProcessed();

      if (window.confidenceSystem?.recordAutoSend) {
        window.confidenceSystem.recordAutoSend();
      }

      if (window.EventBus) {
        window.EventBus.emit('autopilot:auto-responded', {
          chatId: item.chatId,
          phone: item.phone,
          response,
          confidence: confidenceCheck.score || confidenceCheck.confidence,
          confirmed
        });
      }

      emitWindowEvent('autopilot:messageSent', { chatId: item.chatId, phone: item.phone, response });
      emitRuntimeEvent('messageSent', { chatId: item.chatId, phone: item.phone, response });

      updateUI();
    } catch (error) {
      state.stats.failed++;
      console.error('[Autopilot] ❌ Erro:', error);
      emitWindowEvent('autopilot:error', { error: error?.message || String(error) });
      emitRuntimeEvent('error', {
        error: error?.message || String(error),
        chatId: item?.chatId,
        phone: item?.phone
      });
    } finally {
      // CORREÇÃO v7.9.13: Liberar AsyncMutex
      state.processing = false;
      processingMutex.release();

      if (!state.running || state.paused) return;
      if (state.queue.length === 0) return;

      const rawDelay =
        nextDelayOverride !== null && nextDelayOverride !== undefined
          ? nextDelayOverride
          : (Math.random() * (CONFIG.delay.max - CONFIG.delay.min) + CONFIG.delay.min);

      // FIX CRÍTICO: garante que delay nunca é NaN/Infinity antes de passar ao setTimeout
      const delay = Number.isFinite(rawDelay) && rawDelay >= 0
        ? rawDelay
        : CONFIG.delay.min || 1000;

      scheduleProcess(delay, true);
    }
  }

  function setupMessageListener() {
    if (listenersBound) return;
    listenersBound = true;

    const tryBind = () => {
      if (window.EventBus?.on) {
        window.EventBus.on('message:received', handleNewMessage);
        return true;
      }
      return false;
    };

    if (tryBind()) return;

    // Fallback: EventBus pode carregar depois
    let attempts = 0;
    if (eventBusBindingInterval) clearInterval(eventBusBindingInterval);
    eventBusBindingInterval = setInterval(() => {
      attempts++;
      if (tryBind() || attempts >= 20) {
        clearInterval(eventBusBindingInterval);
        eventBusBindingInterval = null;
      }
    }, 500);
  }

  async function handleNewMessage(msg) {
    if (!CONFIG.enabled) return;
    if (!msg) return;

    // FIX CRÍTICO: o `!!` converte undefined/null para false imediatamente,
    // portanto o check `if (fromMe === undefined || fromMe === null)` abaixo
    // nunca era verdadeiro — o fallback nunca rodava quando fromMe faltava.
    // Agora verificamos o valor ANTES de aplicar a coerção boolean.
    const rawFromMe = msg.fromMe ?? msg.id?.fromMe;
    let fromMe = rawFromMe === true; // coerção explícita e segura

    // Fallback: comparar com próprio número quando fromMe não está definido no payload.
    // Previne loop de auto-resposta quando Store ainda não está pronto.
    if (rawFromMe === undefined || rawFromMe === null) {
      const myNumber = await getMyOwnNumber();
      if (myNumber) {
        const senderNumber =
          msg.from?.split('@')[0] ||
          msg.id?.remote?.split('@')[0] ||
          msg.id?.participant?.split('@')[0];

        if (senderNumber && senderNumber === myNumber) {
          fromMe = true;
          console.warn('[Autopilot] ⚠️ Mensagem própria detectada via fallback fromMe (número:', senderNumber, ')');
        }
      }
    }

    // Se é mensagem própria, ignorar
    if (fromMe) return;

    const rawChatId =
      msg.chatId?._serialized ||
      msg.chatId ||
      msg.id?.remote?._serialized ||
      msg.id?.remote ||
      msg.from?._serialized ||
      msg.from ||
      '';

    const chatId = normalizeChatId(rawChatId);
    if (!chatId) return;

    // Grupos
    if (isGroupChatId(chatId) && CONFIG.SKIP_GROUPS) {
      state.stats.skippedGroups++;
      emitRuntimeEvent('skipped', { reason: 'group', chatId });
      return;
    }

    // Blacklist (mais cedo possível)
    if (state.blacklist && isBlacklisted(chatId)) {
      state.stats.skippedBlacklisted++;
      emitRuntimeEvent('skipped', { reason: 'blacklist', chatId });
      return;
    }

    const messageText = safeText(msg.message ?? msg.body ?? msg.text ?? msg.caption ?? '');
    if (!messageText) {
      state.stats.skippedNoText++;
      emitRuntimeEvent('skipped', { reason: 'no_text', chatId });
      return;
    }

    const msgId =
      safeText(msg.messageId) ||
      safeText(msg.id?._serialized) ||
      safeText(msg.id) ||
      safeText(msg.key?._serialized) ||
      '';

    const timestamp = Number(msg.timestamp ?? msg.t ?? Date.now()) || Date.now();
    const stableId = msgId || `${chatId}:${timestamp}:${messageText.slice(0, 64)}`;

    if (state.processed.has(stableId)) return;
    if (state.queue.some(i => i.id === stableId)) return;

    const phone = extractPhoneFromChatId(chatId);

    state.stats.received++;
    state.queue.push({
      id: stableId,
      chatId,
      phone,
      message: messageText,
      type: msg.type || 'chat',
      timestamp
    });

    // Limitar tamanho da fila. O teto existe de propósito (não dá para
    // acumular mensagem sem fim na memória da aba), mas o corte joga fora as
    // MAIS ANTIGAS — ou seja, quem esperou mais é quem fica sem resposta.
    // Antes isso acontecia em silêncio absoluto: nenhum log, nenhuma
    // estatística, nada na interface. Numa rajada o dono nunca ficava sabendo
    // que conversas foram ignoradas.
    // O teto continua igual; o que muda é que o descarte agora aparece.
    if (state.queue.length > CONFIG.maxQueue) {
      const descartadas = state.queue.slice(0, state.queue.length - CONFIG.maxQueue);
      state.queue = state.queue.slice(-CONFIG.maxQueue);
      state.stats.droppedQueueOverflow = (state.stats.droppedQueueOverflow || 0) + descartadas.length;
      console.warn(
        `[Autopilot] ⚠️ Fila cheia (teto ${CONFIG.maxQueue}): ${descartadas.length} mensagem(ns) mais ` +
        `antiga(s) descartada(s) sem resposta — ${descartadas.map((d) => d.chatId).join(', ')}`
      );
      if (window.EventBus) {
        window.EventBus.emit('autopilot:queue-overflow', {
          dropped: descartadas.length,
          chatIds: descartadas.map((d) => d.chatId),
          maxQueue: CONFIG.maxQueue,
        });
      }
      emitRuntimeEvent('queue-overflow', { dropped: descartadas.length, maxQueue: CONFIG.maxQueue });
    }

    console.log('[Autopilot] 📩 Nova mensagem na fila:', chatId);
    updateUI();

    // Acordar loop
    scheduleProcess(Math.random() * 800 + 200, true);
  }

  // ============================================
  // 7.10 - Gerar resposta via AI ou template
  // UNIFICADO: Usa CopilotEngine para mesma lógica e complexidade
  // Garante uso de: memória, exemplos, knowledge base, contexto híbrido do servidor
  // 
  // v7.9.13: BACKEND SOBERANO - Sem fallback silencioso para templates
  // ============================================
  
  // Configuração: Backend é obrigatório
  const FORCE_BACKEND = true;
  const DISABLE_LOCAL_FALLBACK = false; // R-002 FIX: Enable local fallback for graceful degradation
  const SHOW_BACKEND_ERRORS = true;

  // Antes esta função disparava toast pro usuário avisando que o autopilot
  // estava em modo degradado (Tier 1 local em vez de Tier 0 backend).
  // Decisão de produto: cliente final NÃO vê estado do backend — é problema
  // operacional do dono. Mantemos o evento no EventBus + log no console
  // pra diagnóstico do dev, mas zero ruído visual pro cliente.
  function notifyAutopilotDegraded(chatId) {
    console.warn(`[Autopilot] tier degradado (Tier 1 local) chatId=${chatId} — UI silenciada`);

    if (window.EventBus) {
      window.EventBus.emit('autopilot:tier:degraded', { chatId, silent: true });
    }
    emitRuntimeEvent('tier-degraded', { chatId, silent: true });
  }

  // Monta o histórico recente do chat ATIVO para enviar ao orquestrador.
  // Reaproveita a leitura INVISÍVEL (Store API / loadEarlierMsgs) do CopilotEngine.
  // O autopilot abre e foca o chat (openChatForItem) antes de gerar, então o chat
  // ativo é o alvo correto. Sem isto o autopilot mandava só a última mensagem.
  function buildAutopilotHistory(limit = 30) {
    try {
      if (typeof window.CopilotEngine?.extractMessagesFromDOM !== 'function') return [];
      const raw = window.CopilotEngine.extractMessagesFromDOM(limit);
      if (!Array.isArray(raw) || !raw.length) return [];
      const out = [];
      for (const m of raw) {
        const content = (m && typeof m.content === 'string') ? m.content.trim() : '';
        if (!content) continue;
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        out.push({ role: m.role, content });
      }
      return out.slice(-limit);
    } catch (_) {
      return [];
    }
  }

  async function generateResponse(item) {
    const chatId = item.chatId || (item.phone ? `${String(item.phone).replace(/\D/g, '')}@c.us` : '');
    const messageText = item.message || item.text || '';

    // Marca de qual camada veio a resposta. 'tier0' = orquestrador (com guarda de
    // segurança + treinamento do workspace). 'fallback' = CopilotEngine local
    // (SEM guarda nem treinamento). O processQueue usa isto pra decidir auto-enviar
    // vs. escalar pra revisão humana — o autopilot só envia sozinho o que a IA
    // avançada aprovou. Resetado por mensagem pra não herdar valor de item reusado.
    item.__responseTier = null;

    console.log(`[Autopilot] 🚀 [MOTOR: ORCHESTRATOR] Gerando resposta para: ${chatId}`);

    // v9.7.x — FIX CRÍTICO: o autopilot agora usa o MESMO caminho da sugestão manual
    // (BackendClient.ai.process → POST /api/v2/ai/process → AIOrchestrator completo)
    // ao invés do antigo CopilotEngine.generateResponse, que roteava por
    // /api/v1/ai/complete (proxy de LLM cru, sem RAG/memória/quality/learning).
    //
    // Justificativa: o autopilot atua de forma autônoma sem revisão humana —
    // portanto NÃO PODE ser menos inteligente que a sugestão manual. Os comentários
    // antigos diziam "mesma lógica robusta", mas era enganoso: era outro endpoint.
    //
    // v9.X — rastreia se o Tier 0 foi tentado. Usado pra alertar o usuário
    // quando o autopilot manda resposta de Tier 1 (sem treinamento do
    // backend) — risco real, porque o autopilot envia sem confirmação
    // humana e o cliente final pode receber resposta degradada sem ninguém
    // perceber.
    let tier0Attempted = false;
    let tier0Failed = false;

    // Persona ativa (tom/estilo). A geração roda no orquestrador do backend —
    // que não conhece as personas da extensão. Igual à sugestão manual, enviamos
    // o objeto da persona para o backend injetar no system prompt; sem isto,
    // trocar de persona não mudava a resposta do autopilot.
    let personaPayload = null;
    try {
      const ap = window.CopilotEngine?.getActivePersona?.();
      if (ap && typeof ap.systemPrompt === 'string' && ap.systemPrompt.trim()) {
        personaPayload = {
          id: ap.id || '',
          name: ap.name || '',
          description: ap.description || '',
          systemPrompt: ap.systemPrompt,
        };
      }
    } catch (_) { /* persona é opcional */ }

    // PRIORIDADE 1: BackendClient.ai.process — orchestrator completo
    if (window.BackendClient?.ai?.process) {
      tier0Attempted = true;
      try {
        // Histórico recente da conversa (você + contato), lido invisivelmente.
        // Dá ao orquestrador o contexto anterior à última mensagem — igual à
        // sugestão manual. Vazio → backend usa só a memória do banco (como antes).
        const history = buildAutopilotHistory();

        // Rede de segurança, não o prazo principal. O prazo de verdade é o do
        // BackendClient (CONFIG.AI_REQUEST_TIMEOUT, 40 s), alinhado ao teto de
        // 35 s do servidor — ver routes/ai-v2.js.
        //
        // Estava em 30 s, ABAIXO do que o servidor podia demorar: resposta boa
        // que chegasse entre 30 s e 40 s era descartada aqui e a conversa ia
        // para revisão humana à toa, com os tokens já gastos. Agora fica acima
        // do prazo do cliente, então quem corta é o cliente (com erro claro) e
        // isto só pega um travamento de verdade.
        //
        // A razão original de existir — até 3 retries podiam travar a fila por
        // ~90 s — deixou de valer: ai.process agora vai com retryOnTimeout:false.
        // Timer cancelável: sem o clearTimeout, o setTimeout perdedor da race
        // continuava pendente mesmo quando o backend respondia na hora —
        // vazando um timer por mensagem (e mantendo o event loop vivo à toa).
        let __toId = null;
        const TETO_AUTOPILOT_MS = 45000;
        const result = await Promise.race([
          window.BackendClient.ai.process(chatId, messageText, {
            language: 'pt-BR',
            persona: personaPayload,
            history,
          }),
          new Promise((_, rej) => { __toId = setTimeout(() => rej(new Error('orchestrator_timeout')), TETO_AUTOPILOT_MS); }),
        ]).finally(() => { if (__toId) clearTimeout(__toId); });

        // backend retorna { success, response, metadata, intelligence }
        if (result && result.success && (result.response || result.content)) {
          const text = result.response || result.content;
          // FASE 3b — guarda de auto-envio do backend (advisory). Anexa ao item
          // pra o processQueue decidir enviar vs. escalar pra humano. Fail-safe:
          // ausente (backend antigo / WHL_AUTOPILOT_GUARD=0) → não bloqueia.
          try { item.__aiGuard = result.metadata && result.metadata.autopilot ? result.metadata.autopilot : null; } catch (_) {}
          // Veio do orquestrador → tem guarda + treinamento → pode auto-enviar.
          item.__responseTier = 'tier0';
          console.log(`[Autopilot] ✅ [MOTOR: ORCHESTRATOR] Resposta gerada` +
            (result.metadata?.qualityScore != null ? ` | quality=${result.metadata.qualityScore}` : '') +
            (result.intelligence?.responseGoal ? ` | goal=${result.intelligence.responseGoal}` : ''));
          return text;
        }
        console.warn('[Autopilot] ⚠️ ai.process devolveu resposta vazia', result);
        tier0Failed = true;
      } catch (e) {
        tier0Failed = true;
        console.error('[Autopilot] ❌ ai.process falhou:', e.message);

        if (isKillSwitchError(e)) {
          console.warn('[Autopilot] ✋ Kill switch do backend — parando (sem fallback local)');
          emitRuntimeEvent('stopped', { reason: 'kill_switch' });
          stopAutopilot().catch(() => {});
          throw e;
        }

        // FORCE_BACKEND + DISABLE_LOCAL_FALLBACK → propaga erro (cliente NÃO recebe template)
        if (FORCE_BACKEND && DISABLE_LOCAL_FALLBACK) {
          if (SHOW_BACKEND_ERRORS && window.EventBus) {
            window.EventBus.emit('autopilot:backend:error', {
              error: e.message, chatId, reason: 'Orchestrator falhou'
            });
          }
          emitRuntimeEvent('backend-error', {
            error: e.message, chatId, reason: 'Orchestrator falhou'
          });
          throw new Error(`❌ Orchestrator falhou: ${e.message}`);
        }
        // senão, cai pra fallback abaixo
      }
    }

    // PRIORIDADE 2 (fallback): CopilotEngine — caminho antigo via /ai/complete.
    // Mantemos como degradação graciosa quando ai.process não está disponível
    // (ex: backend muito antigo ou rede que só permite v1).
    if (window.CopilotEngine && typeof window.CopilotEngine.generateResponse === 'function') {
      try {
        console.warn('[Autopilot] ⚠️ [MOTOR: FALLBACK/CopilotEngine] usando caminho v1');
        if (window.CopilotEngine.loadConversationContext) {
          await window.CopilotEngine.loadConversationContext(chatId, true);
        }
        const analysis = await window.CopilotEngine.analyzeMessage(messageText, chatId);
        const result = await window.CopilotEngine.generateResponse(chatId, analysis);
        if (result && result.content) {
          // v9.X — Tier 0 foi tentado e falhou; estamos servindo resposta
          // do Tier 1 (CopilotEngine local, sem treinamento do banco).
          // Sinaliza pro usuário porque o autopilot envia automaticamente
          // sem revisão humana — risco real de cliente final receber resposta
          // degradada e ninguém perceber.
          if (tier0Attempted && tier0Failed) {
            notifyAutopilotDegraded(chatId);
          }
          // Resposta local SEM a guarda de segurança do backend nem o treinamento
          // do workspace. O processQueue vai rotear isto pra revisão humana em vez
          // de auto-enviar (decisão de produto: o autopilot só envia sozinho o que
          // a IA avançada aprovou).
          item.__responseTier = 'fallback';
          return result.content;
        }
      } catch (e) {
        console.error('[Autopilot] ❌ CopilotEngine fallback falhou:', e.message);
      }
    }

    // v9.7.x — Sem template autônomo. Antes mandávamos ao cliente final
    // "⚠️ Sistema de IA temporariamente indisponível…" — péssima UX e pode
    // queimar a marca. Agora: lança erro, o caller marca como `failed` na
    // stats e PULA a mensagem. Cliente vai notar o silêncio e o operador
    // verá no painel.
    if (window.EventBus) {
      window.EventBus.emit('autopilot:backend:error', {
        chatId,
        reason: 'Todos os caminhos de IA falharam — mensagem pulada (sem auto-template)',
      });
    }
    emitRuntimeEvent('backend-error', {
      chatId,
      reason: 'Todos os caminhos de IA falharam — mensagem pulada (sem auto-template)',
    });
    throw new Error('❌ IA indisponível — autopilot pulou esta mensagem (não envia template autônomo)');
  }

  // ============================================
  // 7.5/7.6 - UI apenas no painel lateral (com confiança)
  // ============================================
  function updateUI() {
    const statusEl = document.getElementById('autopilot_status');
    const queueEl = document.getElementById('autopilot_queue');
    const statsEl = document.getElementById('autopilot_stats');
    const confidenceEl = document.getElementById('autopilot_confidence');
    
    if (statusEl) {
      const copilotActive = window.confidenceSystem?.copilotEnabled;
      const score = Number(window.confidenceSystem?.score || 0) || 0;
      
      if (!state.running) {
        statusEl.innerHTML = '<span class="wh-badge wh-badge-warning">⏸️ Pausado</span>';
      } else if (!copilotActive) {
        statusEl.innerHTML = '<span class="wh-badge wh-badge-info">👀 Modo Sugestão</span>';
      } else if (score >= CONFIG.minConfidence) {
        statusEl.innerHTML = '<span class="wh-badge wh-badge-success">🤖 Auto-Resposta Ativa</span>';
      } else {
        statusEl.innerHTML = `<span class="wh-badge wh-badge-warning">📈 Treinando (${score}%)</span>`;
      }
    }
    
    if (queueEl) {
      queueEl.textContent = state.queue.length;
    }
    
    if (statsEl) {
      const skipped = state.stats.skippedLowConfidence > 0 ? ` | ⏭️ ${state.stats.skippedLowConfidence}` : '';
      statsEl.innerHTML = `📩 ${state.stats.received} | ✅ ${state.stats.replied} | ❌ ${state.stats.failed}${skipped}`;
    }
    
    // Mostrar nível de confiança se disponível
    if (confidenceEl && window.confidenceSystem) {
      const level = window.confidenceSystem.level || 'beginner';
      // SECURITY FIX (PARTIAL-006): Prevent XSS via type coercion
      const score = Number(window.confidenceSystem.score || 0) || 0;
      const emoji = { autonomous: '🔵', copilot: '🟢', assisted: '🟡', learning: '🟠', beginner: '🔴' }[level] || '⚪';
      // SECURITY FIX (PARTIAL-006): Use textContent instead of innerHTML
      confidenceEl.textContent = `${emoji} ${score}%`;
    }
  }

  // ============================================
  // Persistência
  // ============================================
  function saveProcessed() {
    try {
      const data = [...state.processed].slice(-500);
      storage.set(CONFIG.processedKey, data);
    } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
  }

  function loadProcessed() {
    try {
      storage.get(CONFIG.processedKey).then(data => {
        if (data) state.processed = new Set(Array.isArray(data) ? data : JSON.parse(data));
      });
    } catch (error) { try { globalThis.WHLLogger?.debug?.('[Suppressed]', error); } catch (_) {} }
  }

  // ============================================
  // Utilitários
  // ============================================
  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  /**
   * Verifica se a última mensagem enviada já aparece com ícone de status no DOM.
   * Observação: é "melhor esforço" (não garante entrega, apenas que o WA aceitou o envio).
   */
  async function confirmMessageSent(timeoutMs = 5000) {
    const start = Date.now();

    const hasAnyStatusIcon = (el) => {
      try {
        return !!el.querySelector?.(
          '[data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-icon="msg-time"], [data-testid="msg-check"], [data-testid="msg-dblcheck"]'
        );
      } catch (_) {
        return false;
      }
    };

    while (Date.now() - start < timeoutMs) {
      const lastOut = document.querySelector('.message-out:last-child');
      if (lastOut && hasAnyStatusIcon(lastOut)) return true;
      // IA-19 — DOM atual: sem .message-out; a última mensagem é a última raiz
      // [data-id] da conversa (um data-id dentro de outro é citação).
      const roots = document.querySelectorAll('#main [data-id]');
      for (let i = roots.length - 1; i >= 0; i--) {
        const el = roots[i];
        if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-id]')) continue;
        if (hasAnyStatusIcon(el)) return true;
        break;
      }
      await sleep(200);
    }
    return false;
  }

  // ============================================
  // Controle de estado com mutex (start/pause/resume/stop)
  // ============================================

  async function startAutopilot() {
    await stateMutex.acquire();
    try {
      if (state.running && CONFIG.enabled) return { success: false, reason: 'already_running' };
      if (isKillSwitchActive()) {
        console.warn('[Autopilot] ✋ Kill switch ligado — não inicia');
        emitRuntimeEvent('blocked', { reason: 'kill_switch' });
        return { success: false, reason: 'kill_switch' };
      }

      // PEND-MED-009: Criar novo AbortController para esta sessão
      state.abortController = new AbortController();

      CONFIG.enabled = true;
      state.paused = false;
      state.running = true;
      console.log('[Autopilot] ▶️ Iniciado');
      updateUI();
      emitWindowEvent('autopilot:started');
      emitRuntimeEvent('started', { timestamp: Date.now() });
      scheduleProcess(0, true);
      return { success: true };
    } finally {
      stateMutex.release();
    }
  }

  async function pauseAutopilot() {
    await stateMutex.acquire();
    try {
      if (!CONFIG.enabled || state.paused) return { success: false, reason: state.paused ? 'already_paused' : 'not_running' };
      state.running = false;
      state.paused = true;
      stopScheduler();
      console.log('[Autopilot] ⏸️ Pausado');
      updateUI();
      emitWindowEvent('autopilot:paused');
      emitRuntimeEvent('paused', { timestamp: Date.now() });
      return { success: true };
    } finally {
      stateMutex.release();
    }
  }

  async function resumeAutopilot() {
    await stateMutex.acquire();
    try {
      if (!CONFIG.enabled || !state.paused) return { success: false, reason: !CONFIG.enabled ? 'not_running' : 'not_paused' };
      state.paused = false;
      state.running = true;
      console.log('[Autopilot] ▶️ Retomado');
      updateUI();
      emitWindowEvent('autopilot:resumed');
      emitRuntimeEvent('resumed', { timestamp: Date.now() });
      scheduleProcess(0, true);
      return { success: true };
    } finally {
      stateMutex.release();
    }
  }

  async function stopAutopilot() {
    await stateMutex.acquire();
    try {
      if (!CONFIG.enabled && !state.running) return { success: false, reason: 'not_running' };

      // PEND-MED-009: Abortar operações em andamento instantaneamente
      if (state.abortController) {
        state.abortController.abort();
        state.abortController = null;
        console.log('[Autopilot] ✋ Kill switch ativado - operações abortadas');
      }

      CONFIG.enabled = false;
      state.running = false;
      state.paused = false;
      stopScheduler();
      console.log('[Autopilot] ⏹️ Parado');
      updateUI();
      emitWindowEvent('autopilot:stopped');
      emitRuntimeEvent('stopped', { timestamp: Date.now() });
      return { success: true };
    } finally {
      stateMutex.release();
    }
  }

  // ============================================
  // API Pública
  // ============================================
  window.AutopilotV2 = {
    start: () => startAutopilot(),
    stop: () => stopAutopilot(),
    pause: () => pauseAutopilot(),
    resume: () => resumeAutopilot(),
    getStats: () => {
      const now = Date.now();
      pruneRateLimits(now);

      const totalSkipped =
        (state.stats.skippedLowConfidence || 0) +
        (state.stats.skippedEscalated || 0) +
        (state.stats.skippedGroups || 0) +
        (state.stats.skippedBlacklisted || 0) +
        (state.stats.skippedNoText || 0) +
        (state.stats.skippedWorkingHours || 0) +
        (state.stats.skippedRateLimit || 0);

      return {
        ...state.stats,
        isRunning: !!CONFIG.enabled,
        isPaused: !!CONFIG.enabled && !!state.paused,
        pendingChats: state.queue.length,
        totalSent: state.stats.replied || 0,
        totalSentConfirmed: state.stats.repliedConfirmed || 0, // NOVO: Apenas confirmados
        totalSkipped,
        totalErrors: state.stats.failed || 0,
        responsesThisHour: state.rateLimits.perHour.length
      };
    },
    getQueue: () => [...state.queue],
    clearQueue: () => {
      state.queue = [];
      updateUI();
    },
    isRunning: () => !!CONFIG.enabled,
    isPaused: () => !!CONFIG.enabled && !!state.paused,
    setConfig: (configOrKey, value) => {
      // Aceita tanto setConfig(key, value) quanto setConfig({key: value})
      if (typeof configOrKey === 'object') {
        Object.entries(configOrKey).forEach(([k, v]) => {
          if (k in CONFIG) CONFIG[k] = v;
        });
      } else if (typeof configOrKey === 'string' && configOrKey in CONFIG) {
        CONFIG[configOrKey] = value;
      }
      persistConfig(); // v9.7.x — sobrevive a reload da página
      updateUI();
    },
    
    // Blacklist management (via fila para evitar race conditions)
    addToBlacklist: (chatId) => {
      if (!state.blacklist) state.blacklist = new Set();
      enqueueBlacklistAdd(chatId);
      console.log('[Autopilot] 🚫 Adicionado à blacklist (via fila):', chatId);
    },
    removeFromBlacklist: (chatId) => {
      if (!state.blacklist) return;
      enqueueBlacklistRemove(chatId);
      console.log('[Autopilot] ✅ Removido da blacklist (via fila):', chatId);
    },
    getBlacklist: () => {
      return state.blacklist ? [...state.blacklist] : [];
    },
    
    // Novos métodos para integração com ConfidenceSystem
    getConfidence: () => {
      return {
        score: window.confidenceSystem?.score || 0,
        level: window.confidenceSystem?.level || 'beginner',
        copilotEnabled: window.confidenceSystem?.copilotEnabled || false,
        minRequired: CONFIG.minConfidence
      };
    },
    setMinConfidence: (value) => {
      CONFIG.minConfidence = Math.max(0, Math.min(100, value));
      persistConfig(); // v9.7.x
      console.log('[Autopilot] 📊 Confiança mínima:', CONFIG.minConfidence);
    },
    enableCopilot: () => {
      if (window.confidenceSystem?.toggleCopilot) {
        window.confidenceSystem.toggleCopilot(true);
        console.log('[Autopilot] 🤖 Modo copiloto ativado');
        updateUI();
      }
    },
    disableCopilot: () => {
      if (window.confidenceSystem?.toggleCopilot) {
        window.confidenceSystem.toggleCopilot(false);
        console.log('[Autopilot] 👀 Modo copiloto desativado (apenas sugestões)');
        updateUI();
      }
    },
    getConfig: () => ({ ...CONFIG })
  };

  // Alias legado para compatibilidade com KillSwitch e handlers antigos
  if (!window.SmartBotAutopilot) window.SmartBotAutopilot = window.AutopilotV2;


  // Aliases para compatibilidade com handlers e outros módulos
  window.Autopilot = window.AutopilotV2;
  window.AutoPilot = window.AutopilotV2; // Alias para autopilot-handlers.js
  window.autoPilot = window.AutopilotV2; // Alias minúsculo

  // ============================================
  // RPC (Sidepanel/UI -> Content Script)
  // Permite que o sidepanel controle o Autopilot que roda em web.whatsapp.com
  // ============================================
  // Cache curto do active chat resolvido via bridge. Antes lia
  // window.Store.Chat.getActive() — esse objeto sumiu em WA 2.3000.x. Resultado:
  // "Adicionar chat atual" sempre retornava null e o sidepanel mostrava
  // "Nenhum chat ativo detectado" mesmo com chat aberto.
  let _activeChatCache = { id: null, ts: 0 };

  function _bridgeRequestActiveChat() {
    return new Promise((resolve) => {
      const requestId = `whl_ap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const onMsg = (e) => {
        if (e.source !== window) return;
        const d = e.data;
        if (!d || d.source !== 'WHL_PAGE_BRIDGE' || d.type !== 'RESPONSE' || d.requestId !== requestId) return;
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve(d.data || null);
      };
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve(null);
      }, 2000);
      window.addEventListener('message', onMsg);
      try {
        window.postMessage({ source: 'WHL_ISOLATED', type: 'getActiveChat', requestId, payload: {} }, window.location.origin);
      } catch (_) {
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  async function getActiveChatInfo({ force = false } = {}) {
    let chatId = null;
    // Caminho moderno: bridge. `force` ignora o cache de 1,5s — usado pela
    // verificação de chat ativo, que precisa do estado REAL agora, não do
    // último lido (senão confirmaríamos o chat errado por cache velho).
    const fresh = !force && (Date.now() - _activeChatCache.ts) < 1500;
    if (fresh && _activeChatCache.id) {
      chatId = _activeChatCache.id;
    } else {
      try {
        const resp = await _bridgeRequestActiveChat();
        if (resp?.id) {
          chatId = resp.id;
          _activeChatCache = { id: chatId, ts: Date.now() };
        }
      } catch (_) {}
    }
    // Fallback legado (pré-2.3000.x).
    if (!chatId) {
      try { chatId = window.Store?.Chat?.getActive?.()?.id?._serialized || null; } catch (_) {}
    }

    let name = '';
    try {
      // Cabeçalho do chat aberto. WA 2.3000.x: span[title] em #main header.
      const headerSpan = document.querySelector('#main header span[title]')
        || document.querySelector('header span[title]');
      if (headerSpan) name = headerSpan.getAttribute('title') || headerSpan.textContent || '';
    } catch (_) {}

    const phone = chatId ? extractPhoneFromChatId(chatId) : '';
    return { chatId, phone, name: safeText(name) };
  }

  // Leitura SÍNCRONA e rápida do chat aberto, direto do DOM (sem esperar o
  // bridge, que tem timeout de 2s e não compõe bem com polling apertado).
  // As rows de mensagem do #main carregam data-id no formato
  // `{fromMe}_{chatId}_{msgId}` (ex.: false_5511...@c.us_3EB0...), então o
  // chatId sai de dentro dele. Mesmo padrão já usado pelo crm-badge-injector.
  function getActiveChatIdFromDom() {
    try {
      if (typeof document === 'undefined' || !document.querySelector) return '';
      const el = document.querySelector('#main [data-id]') ||
                 document.querySelector('#main header [data-id]');
      const dataId = (el && el.getAttribute) ? (el.getAttribute('data-id') || '') : '';
      const m = dataId.match(/(\d+)@([cg])\.us/);
      if (m) return normalizeChatId(`${m[1]}@${m[2]}.us`);
    } catch (_) {}
    return '';
  }

  // Garante que o chat do `item` é o que está ABERTO na tela antes de ler o
  // histórico / digitar / enviar. Sem isto, numa rajada de várias conversas
  // (ou se o operador clicou em outra), o autopilot leria o histórico errado e
  // digitaria a resposta no chat ERRADO. Retorna true só quando o chat ativo
  // (lido fresco) bate com o alvo — abrindo o chat e re-checando até `retries`.
  async function ensureChatActive(item, { retries = 2 } = {}) {
    const target = normalizeChatId(
      item?.chatId || (item?.phone ? `${String(item.phone).replace(/\D/g, '')}@c.us` : '')
    );
    if (!target) return false;

    // "Estou no chat certo?" — DOM rápido primeiro; bridge canônico se o DOM
    // não bater (cobre layouts onde a row ainda não renderizou).
    const isActive = async () => {
      if (getActiveChatIdFromDom() === target) return true;
      const info = await getActiveChatInfo({ force: true });
      return normalizeChatId(info?.chatId || '') === target;
    };

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (await isActive()) return true;

      await openChatForItem(item);
      // Dá tempo do DOM/Store trocarem de conversa, re-checando rápido via DOM.
      for (let i = 0; i < 8; i++) {
        await sleep(250);
        if (getActiveChatIdFromDom() === target) return true;
      }
      // Confirmação canônica (bridge) ao fim da tentativa.
      if (await isActive()) return true;
      await sleep(300 * (attempt + 1));
    }
    return false;
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg?.action !== 'WHL_AUTOPILOT_CMD') return;

        (async () => {
          const cmd = msg.command;
          const payload = msg.payload || {};

          switch (cmd) {
            case 'start':
              window.AutopilotV2.start();
              return { stats: window.AutopilotV2.getStats(), config: window.AutopilotV2.getConfig(), blacklist: window.AutopilotV2.getBlacklist() };

            case 'pause':
              window.AutopilotV2.pause();
              return { stats: window.AutopilotV2.getStats(), config: window.AutopilotV2.getConfig(), blacklist: window.AutopilotV2.getBlacklist() };

            case 'resume':
              window.AutopilotV2.resume();
              return { stats: window.AutopilotV2.getStats(), config: window.AutopilotV2.getConfig(), blacklist: window.AutopilotV2.getBlacklist() };

            case 'stop':
              window.AutopilotV2.stop();
              return { stats: window.AutopilotV2.getStats(), config: window.AutopilotV2.getConfig(), blacklist: window.AutopilotV2.getBlacklist() };

            case 'getState':
              return { stats: window.AutopilotV2.getStats(), config: window.AutopilotV2.getConfig(), blacklist: window.AutopilotV2.getBlacklist() };

            case 'getStats':
              return { stats: window.AutopilotV2.getStats() };

            case 'getConfig':
              return { config: window.AutopilotV2.getConfig() };

            case 'setConfig':
              window.AutopilotV2.setConfig(payload.config || {});
              return { config: window.AutopilotV2.getConfig() };

            case 'getBlacklist':
              return { blacklist: window.AutopilotV2.getBlacklist() };

            case 'addToBlacklist': {
              const id = safeText(payload.chatId || payload.id);
              if (id) window.AutopilotV2.addToBlacklist(id);
              return { blacklist: window.AutopilotV2.getBlacklist() };
            }

            case 'removeFromBlacklist': {
              const id = safeText(payload.chatId || payload.id);
              if (id) window.AutopilotV2.removeFromBlacklist(id);
              return { blacklist: window.AutopilotV2.getBlacklist() };
            }

            case 'clearQueue':
              window.AutopilotV2.clearQueue();
              return { stats: window.AutopilotV2.getStats(), queueSize: window.AutopilotV2.getQueue().length };

            case 'getActiveChat':
              return { activeChat: await getActiveChatInfo() };

            default:
              return { error: 'Comando desconhecido' };
          }
        })()
          .then(result => sendResponse({ success: true, ...(result || {}) }))
          .catch(err => sendResponse({ success: false, error: err?.message || String(err) }));

        return true;
      });
    }
  } catch (e) {
    console.warn('[Autopilot] Falha ao registrar RPC handler:', e?.message || e);
  }

  // Inicializar
  loadProcessed();
  loadBlacklist();
  loadRateLimits();
  setupMessageListener();
  console.log('[Autopilot v7.5.0] ✅ Módulo carregado com blacklist');

  // Cleanup ao descarregar — múltiplos eventos para garantir limpeza em todas as situações
  // FIX CRÍTICO: múltiplas tabs acumulam loops paralelos porque eventBusBindingInterval
  // não era limpo em recarregamentos abruptos. Adicionado pagehide como fallback.
  function _autopilotCleanup() {
    if (eventBusBindingInterval) {
      clearInterval(eventBusBindingInterval);
      eventBusBindingInterval = null;
    }
    // Reset flag para permitir rebind correto em próximo carregamento
    listenersBound = false;
    // Para o processador de fila se estiver rodando
    if (typeof stop === 'function') {
      try { stop(); } catch (_) {}
    }
  }

  window.addEventListener('beforeunload', _autopilotCleanup);
  window.addEventListener('pagehide', _autopilotCleanup);

})();
