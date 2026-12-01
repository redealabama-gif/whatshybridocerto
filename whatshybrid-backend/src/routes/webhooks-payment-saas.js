/**
 * SaaS Payment Webhook - v8.3.0
 *
 * Webhook que recebe confirmação de pagamento do MercadoPago para
 * o modelo SaaS B2B (workspace + plano + recorrência mensal).
 *
 * Diferente de webhooks-payment.js (modelo antigo de "código de ativação"),
 * este handler ativa workspaces direto, atualiza next_billing_at, cria
 * billing_invoice e mantém histórico.
 *
 * Caminho: POST /api/v1/webhooks/payment/mercadopago-saas
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');

const db = require('../utils/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { v4: uuidv4 } = require('../utils/uuid-wrapper');
const mpService = require('../services/MercadoPagoService');

// Gera um código de assinatura no formato WHL-XXXX-XXXX-XXXX. Inline aqui
// (em vez de importar de routes/subscription) pra manter o webhook
// desacoplado do módulo de rotas — webhook roda no startup mesmo que
// a rota não esteja montada (ex.: workers separados).
function generateSubscriptionCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  const pick = (offset, n) => {
    let out = '';
    for (let i = 0; i < n; i++) out += alphabet[bytes[offset + i] % alphabet.length];
    return out;
  };
  return `WHL-${pick(0, 4)}-${pick(4, 4)}-${pick(8, 4)}`;
}

/**
 * Garante que o workspace tenha um código de assinatura ativo.
 *
 * - Se já existir um código não-revogado: estende expires_at e atualiza plan
 *   (caso o cliente tenha trocado de plano). Não mexe em device_id_hash —
 *   ativação prévia continua válida no mesmo dispositivo.
 * - Se não existir: gera novo código com status='unused', expirando em
 *   expiresAt. Cliente cola o código na extensão pra ativar.
 *
 * Retorna { code, isNew } pra que o webhook saiba se deve enfatizar
 * "novo código" ou "renovação" no email.
 */
function ensureSubscriptionCode({ workspaceId, plan, expiresAt, paymentId }) {
  const existing = db.get(
    `SELECT code, status, device_id_hash FROM subscription_codes
     WHERE workspace_id = ? AND status != 'revoked'
     ORDER BY created_at DESC LIMIT 1`,
    [workspaceId]
  );

  if (existing) {
    db.run(
      `UPDATE subscription_codes
         SET plan = ?, expires_at = ?, notes = ?
         WHERE code = ?`,
      [plan, expiresAt, `payment:${paymentId}`, existing.code]
    );
    return { code: existing.code, isNew: false };
  }

  // Tenta até 3x evitar colisão (probabilidade ínfima, defensivo)
  let code = null;
  for (let i = 0; i < 3; i++) {
    const candidate = generateSubscriptionCode();
    const collision = db.get('SELECT code FROM subscription_codes WHERE code = ?', [candidate]);
    if (!collision) { code = candidate; break; }
  }
  if (!code) throw new Error('Falha ao gerar código único de assinatura');

  db.run(
    `INSERT INTO subscription_codes (code, workspace_id, plan, status, expires_at, notes)
     VALUES (?, ?, ?, 'unused', ?, ?)`,
    [code, workspaceId, plan, expiresAt, `payment:${paymentId}`]
  );
  logger.info(`[WebhookSaaS] Subscription code generated: ${code} → workspace=${workspaceId} plan=${plan}`);
  return { code, isNew: true };
}

// v9.3.9: o backend valida que o amount recebido do gateway bate com o preço
// esperado. Sem isso, atacante (ou bug do gateway) ativava plano por R$ 0,01.
//
// E1-4: a faixa agora é DERIVADA da tabela oficial (MercadoPagoService
// .precoDoPlano), por plano E por ciclo. Antes era fixa — só starter (12–60)
// e pro (24–110), anterior ao Business e ao anual:
//   - Starter/Pro ANUAL pago certo (R$ 499 / R$ 999) caía fora da faixa e era
//     RECUSADO depois de pago;
//   - Business não estava na tabela → "não mapeado" → qualquer valor passava.
// A regra da faixa é a mesma de antes, e reproduz exatamente os números
// antigos do mensal (12–60, 24–110):
//   - piso: até 75% de desconto (BLACKFRIDAY etc.; EXIT50 está dentro);
//   - teto: preço cheio + R$ 10 (taxas/conversão do gateway).
const DESCONTO_MAXIMO_ACEITO = 0.75;
const FOLGA_ACIMA_DO_PRECO = 10;

function faixaAceita(plan, ciclo = 'monthly') {
  const mpService = require('../services/MercadoPagoService');
  if (typeof (mpService.PLAN_PRICES || {})[plan] !== 'number') return null;
  const cheio = mpService.precoDoPlano(plan, ciclo);
  return {
    min: Math.floor(cheio * (1 - DESCONTO_MAXIMO_ACEITO)),
    max: Math.ceil(cheio + FOLGA_ACIMA_DO_PRECO),
  };
}

function validatePaymentAmount(plan, amount, currency = 'BRL', ciclo = 'monthly') {
  if (currency !== 'BRL') {
    // Aceita outras moedas mas com warning (não validamos conversão)
    logger.warn(`[Billing] Plan=${plan} pago em ${currency}, validação amount pulada`);
    return { valid: true };
  }
  const range = faixaAceita(plan, ciclo);
  if (!range) {
    logger.warn(`[Billing] Plano não mapeado pra validação: ${plan}`);
    return { valid: true }; // não bloqueia plano novo, mas alerta
  }
  if (amount < range.min || amount > range.max) {
    return {
      valid: false,
      reason: `Amount R$ ${amount} fora da faixa esperada R$ ${range.min}-${range.max} pra plano ${plan}`,
    };
  }
  return { valid: true };
}

/**
 * Atualiza workspace e cria invoice quando pagamento é aprovado.
 */
async function activateWorkspaceSubscription({ workspaceId, plan, paymentId, amount, currency = 'BRL', ciclo = 'monthly' }) {
  // v9.3.9 BILLING FIX: valida amount contra preço esperado do plano.
  // Antes: backend confiava cegamente no amount do webhook → ativar agency
  // por R$ 0.01 era possível se gateway retornasse valor errado.
  // E1-4: contra o preço do CICLO comprado (anual = 10 meses).
  const validation = validatePaymentAmount(plan, amount, currency, ciclo);
  if (!validation.valid) {
    logger.error(`[WebhookSaaS] Amount inválido pra ${plan}: ${validation.reason}`);
    // Persiste o evento mas NÃO ativa workspace
    try {
      const alertManager = require('../observability/alertManager');
      alertManager.send('warning', '🚨 Pagamento com valor suspeito', {
        workspace_id: workspaceId, plan, amount, currency, payment_id: paymentId,
        reason: validation.reason,
      });
    } catch (_) {}
    return { rejected: true, reason: validation.reason };
  }

  // Verifica se essa cobrança já foi processada (idempotência)
  const existing = db.get(
    `SELECT id FROM billing_invoices WHERE provider = 'mercadopago' AND provider_ref = ?`,
    [paymentId]
  );
  if (existing) {
    logger.info(`[WebhookSaaS] Pagamento ${paymentId} já processado, ignorando`);
    return { duplicate: true };
  }

  const now = new Date();

  // Fase 3 — next_billing_at cumulativo:
  // Antes: nextBilling = now + 30d (sempre). Problema: se o webhook chega
  // com 1-3 dias de atraso (retry MP, congestionamento, etc), o ciclo
  // mensal "desliza" pra frente todo mês — cliente que assinou dia 5
  // acaba sendo cobrado dia 8, depois 10, etc.
  // Agora: base = max(current_next_billing_at, now); next = base + 30d.
  // Assim o ciclo mantém o dia do mês original mesmo com atrasos pontuais.
  let baseForNext = now;
  try {
    const wsRow = db.get(
      'SELECT next_billing_at FROM workspaces WHERE id = ?',
      [workspaceId]
    );
    if (wsRow?.next_billing_at) {
      const current = new Date(wsRow.next_billing_at);
      if (current.getTime() > now.getTime()) {
        // ainda no futuro (pagamento adiantado) → estende a partir dele
        baseForNext = current;
      }
      // se já passou: usa now (atraso já existia; recomeçar daqui)
    }
  } catch (_) {}
  const nextBilling = new Date(baseForNext);
  // E1-5: o anual paga 12 meses de uma vez. Com +30 dias para todo ciclo, a
  // fatura e o código da extensão venciam em 30 dias e, no dia 30, o cron de
  // cobrança marcava o cliente anual como inadimplente.
  if (ciclo === 'annual') nextBilling.setUTCMonth(nextBilling.getUTCMonth() + 12);
  else nextBilling.setDate(nextBilling.getDate() + 30);

  // invoiceId pré-gerado pra que recordRedemption (fora da transaction
  // principal) consiga referenciar a invoice criada aqui.
  const invoiceId = uuidv4();

  db.transaction(() => {
    // Atualiza workspace. Fase 3: zera past_due_since + dunning_attempts
    // quando ativar pra não carregar "antiguidade fantasma" no próximo
    // ciclo. Se esse workspace cair past_due de novo daqui 30d, o
    // dunning começa em dia 1, não em dia ∞.
    db.run(
      `UPDATE workspaces SET
         plan = ?,
         subscription_status = 'active',
         payment_provider = 'mercadopago',
         next_billing_at = ?,
         past_due_since = NULL,
         dunning_attempts = 0,
         last_dunning_at = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [plan, nextBilling.toISOString(), workspaceId]
    );

    // Atualiza intent (se existir)
    db.run(
      `UPDATE billing_intents SET status = 'completed', completed_at = CURRENT_TIMESTAMP
       WHERE provider = 'mercadopago' AND provider_ref = ?`,
      [paymentId]
    );

    // Cria invoice
    db.run(
      `INSERT INTO billing_invoices (
        id, workspace_id, plan, provider, provider_ref, status,
        amount, currency, period_start, period_end, paid_at
      ) VALUES (?, ?, ?, 'mercadopago', ?, 'paid', ?, ?, ?, ?, ?)`,
      [
        invoiceId,
        workspaceId,
        plan,
        paymentId,
        amount,
        currency,
        now.toISOString(),
        nextBilling.toISOString(),
        now.toISOString(),
      ]
    );
  });

  // Fase 1 cupons: se workspace tinha cupom pendente, registra redenção
  // como 'paid'. Idempotente — recordRedemption checa first_invoice_only
  // e marca workspaces.coupon_first_invoice_used_at, então cobrar de novo
  // mais tarde não dispara nova redenção. Fora da transação principal
  // pra não acoplar (cupom é auditoria; pagamento é dado primário).
  try {
    const wsRow = db.get(
      `SELECT coupon_code, coupon_first_invoice_used_at FROM workspaces WHERE id = ?`,
      [workspaceId]
    );
    if (wsRow?.coupon_code && !wsRow.coupon_first_invoice_used_at) {
      const couponService = require('../services/CouponService');
      const couponSnap = couponService.validate(wsRow.coupon_code, plan);
      if (couponSnap.valid) {
        const c = couponSnap.coupon;
        const expectedFull = (mpService.PLAN_PRICES || {})[plan];
        const original = (typeof expectedFull === 'number') ? expectedFull : Number(amount);
        const discount = Math.max(0, Math.round((original - Number(amount)) * 100) / 100);
        couponService.recordRedemption({
          couponCode: c.code,
          workspaceId,
          plan,
          originalAmount: original,
          discountAmount: discount,
          finalAmount: Number(amount),
          invoiceId,
          status: 'paid',
        });
      }
    }
  } catch (err) {
    logger.warn(`[WebhookSaaS] Coupon redemption record failed: ${err.message}`);
    // não falha o webhook — pagamento já foi processado
  }

  // Marketing server-side: Meta CAPI (Subscribe) + GA4 MP (purchase).
  // ID determinístico mp_<paymentId> garante idempotência se webhook
  // for re-entregue.
  try {
    const capi = require('../services/MetaCapiService');
    await capi.sendSubscribeForWorkspace({
      workspaceId, plan,
      amount: Number(amount),
      currency: currency || 'BRL',
      eventId: `mp_${paymentId}`,
      provider: 'mercadopago',
      db,
    });
  } catch (e) {
    logger.warn(`[WebhookSaaS] CAPI Subscribe failed: ${e.message}`);
  }

  try {
    const ga4 = require('../services/GoogleAnalyticsMpService');
    await ga4.sendPurchaseForWorkspace({
      workspaceId, plan,
      amount: Number(amount),
      currency: currency || 'BRL',
      transactionId: `mp_${paymentId}`,
      provider: 'mercadopago',
      db,
    });
  } catch (e) {
    logger.warn(`[WebhookSaaS] GA4 MP purchase failed: ${e.message}`);
  }

  logger.info(`[WebhookSaaS] Workspace ${workspaceId} ativado: plano ${plan}, próxima cobrança ${nextBilling.toISOString()}`);

  // Gera (ou reusa) o código de assinatura pra que o cliente possa ativar
  // a extensão. Fora da transação principal: falha aqui não deve reverter
  // o pagamento — o webhook fica logado e o admin pode recriar o código
  // via POST /api/v1/subscription/codes se necessário.
  let subscriptionCode = null;
  let isNewCode = false;
  try {
    const result = ensureSubscriptionCode({
      workspaceId,
      plan,
      expiresAt: nextBilling.toISOString(),
      paymentId,
    });
    subscriptionCode = result.code;
    isNewCode = result.isNew;
  } catch (err) {
    logger.error(`[WebhookSaaS] Falha ao gerar código de assinatura pra ws=${workspaceId}:`, err.message);
    try {
      const alertManager = require('../observability/alertManager');
      alertManager.send('error', '🔑 Falha ao gerar código de assinatura', {
        workspace_id: workspaceId,
        plan,
        payment_id: paymentId,
        error: err.message,
      });
    } catch (_) {}
  }

  // Alerta ao owner do SaaS
  try {
    const alertManager = require('../observability/alertManager');
    alertManager.send('info', '💰 Pagamento aprovado', {
      workspace_id: workspaceId,
      plan,
      amount,
      currency,
      payment_id: paymentId,
      subscription_code: subscriptionCode,
    });
  } catch (_) {}

  // v8.4.0 — emite evento para email transacional. Inclui o código pra
  // que o emailListener consiga montar a mensagem com instrução de
  // ativação. Sem code, o email continua válido mas sem a seção de
  // ativação (fallback gracioso pra caso ensureSubscriptionCode tenha
  // falhado e o admin precise gerar manualmente).
  try {
    const events = require('../utils/events');
    events.emit('subscription.activated', {
      workspace_id: workspaceId,
      plan,
      amount,
      currency,
      payment_id: paymentId,
      subscription_code: subscriptionCode,
      is_new_code: isNewCode,
    });
  } catch (_) {}

  return { activated: true, subscription_code: subscriptionCode };
}

/**
 * Refund/Chargeback → revoga acesso. Espelha handleRefundOrDispute do
 * webhooks-stripe.js: um pagamento JÁ aprovado que é estornado (refunded) ou
 * sofre chargeback (charged_back) precisa SUSPENDER o workspace e zerar tokens
 * — senão o cliente paga, estorna e mantém acesso + IA grátis. O webhook do MP
 * só marcava a billing_intent como failed e deixava o workspace 'active'.
 * Mantenha em sincronia com a versão do Stripe.
 *
 * Idempotente: se a invoice já está 'refunded' (webhook do MP re-entregue em
 * retry), não re-suspende, não re-zera tokens e não duplica auditoria/alerta.
 */
function revokeWorkspaceForRefund(paymentId, status) {
  const invoice = db.get(
    `SELECT id, workspace_id, status FROM billing_invoices
     WHERE provider = 'mercadopago' AND provider_ref = ?`,
    [paymentId]
  );
  if (!invoice) {
    logger.warn(`[WebhookSaaS] ${status}: invoice não encontrada para ref=${paymentId} (nada a revogar)`);
    return { skipped: true };
  }
  if (invoice.status === 'refunded') {
    logger.info(`[WebhookSaaS] ${status} ${paymentId} já revogado, ignorando`);
    return { duplicate: true };
  }

  const wsId = invoice.workspace_id;

  db.transaction(() => {
    // Marca invoice como refunded
    db.run(`UPDATE billing_invoices SET status = 'refunded' WHERE id = ?`, [invoice.id]);

    // Suspende workspace (cancelled + desliga auto-renovação)
    db.run(
      `UPDATE workspaces SET subscription_status = 'cancelled', auto_renew_enabled = 0,
                              updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [wsId]
    );

    // Zera saldo de tokens (cliente perdeu o que comprou)
    db.run(
      `UPDATE workspace_credits SET tokens_total = tokens_used, updated_at = CURRENT_TIMESTAMP
       WHERE workspace_id = ?`,
      [wsId]
    );

    // Registra na auditoria
    db.run(
      `INSERT INTO token_transactions
        (id, workspace_id, type, amount, balance_after, invoice_id, description, metadata)
       VALUES (?, ?, 'adjustment', 0, 0, ?, ?, ?)`,
      [
        uuidv4(),
        wsId,
        invoice.id,
        `Saldo zerado: ${status}`,
        JSON.stringify({ mp_status: status, payment_ref: paymentId }),
      ]
    );
  });

  logger.warn(`[WebhookSaaS] ${status}: workspace=${wsId} suspenso, tokens revogados`);

  // Alerta crítico ao owner do SaaS
  try {
    const alertManager = require('../observability/alertManager');
    alertManager.send('warning', `🚨 ${status === 'charged_back' ? 'Chargeback' : 'Refund'} processado`, {
      workspace_id: wsId,
      invoice_id: invoice.id,
      payment_ref: paymentId,
      action: 'workspace_suspended_tokens_zeroed',
    });
  } catch (_) {}

  return { revoked: true, workspace_id: wsId };
}

/**
 * POST /api/v1/webhooks/payment/mercadopago-saas
 * Webhook principal - recebe notification do MP, consulta pagamento, ativa assinatura.
 */
async function handleMercadoPagoWebhook(req, res) {
  // 1. Validar assinatura
  const valid = mpService.validateWebhookSignature({
    headers: req.headers,
    query: req.query,
  });

  if (!valid) {
    logger.warn('[WebhookSaaS] Assinatura inválida');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const { type, data } = req.body || {};
  const paymentId = data?.id || req.query?.['data.id'] || req.query?.id;

  // ── v8.5.0: OUTBOX/INBOX PATTERN ──
  // Persiste o webhook bruto ANTES de processar. Garante:
  // 1. Replay seguro se backend cair durante processamento
  // 2. Auditoria completa de todos os eventos recebidos
  // 3. Idempotência por (provider + provider_event_id)
  let inboxId = null;
  try {
    inboxId = uuidv4();
    db.run(
      `INSERT INTO webhook_inbox (id, provider, event_type, provider_event_id, signature, raw_payload, status)
       VALUES (?, 'mercadopago', ?, ?, ?, ?, 'received')`,
      [
        inboxId,
        type || 'unknown',
        paymentId || null,
        req.headers['x-signature'] || null,
        JSON.stringify({ body: req.body, query: req.query }),
      ]
    );
  } catch (inboxErr) {
    // Erro de UNIQUE indica replay → tudo bem, ignora
    if (!String(inboxErr.message).includes('UNIQUE')) {
      logger.error(`[WebhookSaaS] Inbox insert failed: ${inboxErr.message}`);
    }
  }

  // O MP responde com 200 rapidamente; processamento detalhado após
  res.status(200).json({ received: true });

  // Só nos importam events de tipo 'payment', 'preapproval' ou 'subscription_authorized_payment'
  const acceptedTypes = ['payment', 'preapproval', 'subscription_authorized_payment', 'subscription_preapproval'];
  if (!acceptedTypes.includes(type) || !paymentId) {
    logger.debug(`[WebhookSaaS] Ignored event type=${type} id=${paymentId}`);
    if (inboxId) {
      db.run(`UPDATE webhook_inbox SET status = 'ignored', processed_at = CURRENT_TIMESTAMP WHERE id = ?`, [inboxId]);
    }
    return;
  }

  // Marcar como processing — útil para replay
  if (inboxId) {
    db.run(`UPDATE webhook_inbox SET status = 'processing', attempts = attempts + 1 WHERE id = ?`, [inboxId]);
  }

  // ── Eventos de preapproval (assinatura recorrente foi criada/autorizada/cancelada) ──
  if (type === 'preapproval' || type === 'subscription_preapproval') {
    try {
      const pre = await mpService.getPreapproval(paymentId);
      const ref = pre.external_reference || '';
      const parts = ref.split('|');

      // Formato: subscription|workspaceId|plan
      if (parts[0] === 'subscription' && parts.length >= 3) {
        const [, workspaceId, plan] = parts;

        if (pre.status === 'authorized') {
          // Cliente autorizou! Marca workspace como ativo + auto_renew habilitado
          db.run(
            `UPDATE workspaces SET
               auto_renew_enabled = 1,
               subscription_status = 'active',
               plan = ?,
               payment_provider = 'mercadopago',
               mp_preapproval_id = ?,
               updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [plan, paymentId, workspaceId]
          );

          // Concede tokens iniciais
          try {
            const tokenService = require('../services/TokenService');
            tokenService.resetMonthlyForPlan(workspaceId, plan, { invoice_id: `preapproval:${paymentId}` });
          } catch (_) {}

          logger.info(`[WebhookSaaS] Preapproval AUTHORIZED: ws=${workspaceId} plan=${plan} preapproval=${paymentId}`);

          try {
            const alertManager = require('../observability/alertManager');
            alertManager.send('info', '✅ Assinatura recorrente ativada', {
              workspace_id: workspaceId,
              plan,
              preapproval_id: paymentId,
            });
          } catch (_) {}

        } else if (pre.status === 'cancelled') {
          db.run(
            `UPDATE workspaces SET auto_renew_enabled = 0, subscription_status = 'canceling',
                                    updated_at = CURRENT_TIMESTAMP
             WHERE mp_preapproval_id = ?`,
            [paymentId]
          );
          logger.info(`[WebhookSaaS] Preapproval CANCELLED: ${paymentId}`);
        }
      }
    } catch (err) {
      logger.error(`[WebhookSaaS] Erro processando preapproval ${paymentId}:`, err.message);
    }
    return;
  }

  // ── Eventos de cobrança recorrente individual (MP cobrou um mês) ──
  if (type === 'subscription_authorized_payment') {
    try {
      const auth = await mpService.getAuthorizedPayment(paymentId);

      // auth.preapproval_id liga ao workspace
      const ws = db.get(
        `SELECT id, plan FROM workspaces WHERE mp_preapproval_id = ?`,
        [auth.preapproval_id]
      );
      if (!ws) {
        logger.warn(`[WebhookSaaS] authorized_payment ${paymentId}: workspace não encontrado para preapproval ${auth.preapproval_id}`);
        return;
      }

      if (auth.status === 'approved' || auth.status === 'authorized') {
        // Cobrança recorrente bem-sucedida! Estende next_billing_at + concede tokens
        const ativacao = await activateWorkspaceSubscription({
          workspaceId: ws.id,
          plan: ws.plan,
          paymentId: String(paymentId),
          amount: auth.transaction_amount || 0,
          currency: auth.currency_id || 'BRL',
        });
        // E1-4: valor recusado pela guarda não renova a cota (antes renovava).
        if (ativacao && ativacao.rejected) {
          logger.warn(`[WebhookSaaS] Cobrança recorrente ${paymentId} recusada (${ativacao.reason}) — cota não renovada`);
          return;
        }

        try {
          const tokenService = require('../services/TokenService');
          tokenService.resetMonthlyForPlan(ws.id, ws.plan, { invoice_id: `auth_payment:${paymentId}` });
        } catch (_) {}

        logger.info(`[WebhookSaaS] Recurring charge OK: ws=${ws.id} plan=${ws.plan}`);

      } else if (['rejected', 'cancelled'].includes(auth.status)) {
        // Cobrança recusada — entra em dunning. past_due_since marca o
        // início do ciclo pra billingCron disparar retries em 1/3/7 dias
        // e suspender só depois. Só seta se ainda não está past_due
        // (evita resetar o timer se webhook duplicar).
        db.run(
          `UPDATE workspaces
              SET subscription_status = 'past_due',
                  past_due_since = COALESCE(past_due_since, CURRENT_TIMESTAMP),
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
          [ws.id]
        );

        try {
          const events = require('../utils/events');
          events.emit('subscription.charge_failed', {
            workspace_id: ws.id,
            payment_id: paymentId,
            next_retry_at: new Date(Date.now() + 3 * 86400000).toISOString(),
          });
        } catch (_) {}

        logger.warn(`[WebhookSaaS] Recurring charge FAILED: ws=${ws.id} payment=${paymentId}`);
      }
    } catch (err) {
      logger.error(`[WebhookSaaS] Erro processando authorized_payment ${paymentId}:`, err.message);
    }
    return;
  }

  // ── Eventos de pagamento avulso (checkout único) — fluxo original ──
  // 2. Consulta detalhes do pagamento
  let payment;
  try {
    payment = await mpService.getPayment(paymentId);
  } catch (err) {
    logger.error(`[WebhookSaaS] Falha ao consultar pagamento ${paymentId}:`, err.message);
    return;
  }

  // 3. Só processamos pagamentos aprovados
  if (payment.status !== 'approved') {
    logger.info(`[WebhookSaaS] Pagamento ${paymentId} status=${payment.status}, não ativando`);

    // Se foi rejected/cancelled/refunded/charged_back, marca intent como failed
    if (['rejected', 'cancelled', 'refunded', 'charged_back'].includes(payment.status)) {
      try {
        db.run(
          `UPDATE billing_intents SET status = ? WHERE provider = 'mercadopago' AND provider_ref = ?`,
          [payment.status, paymentId]
        );
      } catch (_) {}
    }

    // Refund/chargeback de um pagamento JÁ aprovado: marcar a intent não basta —
    // o workspace pode estar 'active'. Revoga acesso + zera tokens (espelha o
    // handleRefundOrDispute do Stripe). Idempotente p/ re-entrega do webhook.
    if (['refunded', 'charged_back'].includes(payment.status)) {
      try {
        revokeWorkspaceForRefund(paymentId, payment.status);
      } catch (err) {
        logger.error(`[WebhookSaaS] Falha ao revogar acesso pós-${payment.status} ${paymentId}:`, err.message);
      }
    }
    return;
  }

  // 4. Extrai workspace_id e tipo do external_reference
  // Formatos:
  //   - "workspaceId|plan"                      (assinatura mensal)
  //   - "workspaceId|plan|cycle:annual"         (assinatura anual, cobrança única)
  //   - "workspaceId|plan|coupon:CODE"          (com cupom; pode somar cycle)
  //   - "tokenpkg|workspaceId|packageId"        (pacote avulso de respostas)
  const ref = payment.external_reference || '';
  const parts = ref.split('|');
  // Ciclo vem como segmento nomeado para não quebrar as referências antigas,
  // que têm só workspace e plano.
  const cicloDaCompra = parts.includes('cycle:annual') ? 'annual' : 'monthly';

  if (parts[0] === 'tokenpkg' && parts.length >= 3) {
    // ── Compra de pacote avulso de tokens ──
    const [, workspaceId, packageId] = parts;
    try {
      const tokenService = require('../services/TokenService');
      const { TOKEN_PACKAGES } = tokenService;
      const pkg = TOKEN_PACKAGES[packageId];
      if (!pkg) {
        logger.error(`[WebhookSaaS] package_id inválido: ${packageId}`);
        return;
      }

      // Idempotência: já creditou?
      const existing = db.get(
        `SELECT id FROM token_transactions
         WHERE workspace_id = ? AND metadata LIKE ?`,
        [workspaceId, `%"payment_id":"${paymentId}"%`]
      );
      if (existing) {
        logger.info(`[WebhookSaaS] Token topup ${paymentId} já processado, ignorando`);
        return;
      }

      tokenService.credit(workspaceId, pkg.tokens, 'topup', {
        description: `Pacote ${packageId}: +${pkg.tokens.toLocaleString('pt-BR')} tokens`,
        metadata: { payment_id: paymentId, package_id: packageId },
      });

      // Marca intent como completa
      db.run(
        `UPDATE billing_intents SET status = 'completed', completed_at = CURRENT_TIMESTAMP
         WHERE provider = 'mercadopago' AND provider_ref = ?`,
        [paymentId]
      );

      // Cria invoice
      db.run(
        `INSERT INTO billing_invoices (
          id, workspace_id, plan, provider, provider_ref, status,
          amount, currency, paid_at
        ) VALUES (?, ?, ?, 'mercadopago', ?, 'paid', ?, ?, CURRENT_TIMESTAMP)`,
        [
          require('../utils/uuid-wrapper').v4(),
          workspaceId,
          `tokenpkg:${packageId}`,
          paymentId,
          payment.transaction_amount,
          payment.currency_id || 'BRL',
        ]
      );

      logger.info(`[WebhookSaaS] Token topup confirmed: ws=${workspaceId} pkg=${packageId} +${pkg.tokens}`);

      try {
        const events = require('../utils/events');
        events.emit('tokens.topup_confirmed', {
          workspace_id: workspaceId,
          tokens_added: pkg.tokens,
          // o cliente comprou RESPOSTAS — é isso que o e-mail mostra (E1-3)
          respostas_added: pkg.respostas,
          payment_id: paymentId,
        });
      } catch (_) {}

      try {
        const alertManager = require('../observability/alertManager');
        alertManager.send('info', '🪙 Pacote de tokens vendido', {
          workspace_id: workspaceId,
          package: packageId,
          tokens: pkg.tokens,
          amount: payment.transaction_amount,
        });
      } catch (_) {}
    } catch (err) {
      logger.error('[WebhookSaaS] Erro ao creditar tokens:', err);
    }
    return;
  }

  // ── Compra de plano (assinatura mensal) ──
  const [workspaceId, plan] = parts;

  if (!workspaceId || !plan) {
    logger.error(`[WebhookSaaS] external_reference inválido: ${ref}`);
    return;
  }

  // 5. Ativa
  try {
    const ativacao = await activateWorkspaceSubscription({
      workspaceId,
      plan,
      paymentId: String(paymentId),
      amount: payment.transaction_amount,
      currency: payment.currency_id || 'BRL',
      ciclo: cicloDaCompra,
    });

    // E1-4: valor recusado pela guarda = NADA acontece além do alerta. Antes o
    // retorno era ignorado e o fluxo seguia gravando o ciclo anual e
    // concedendo a cota do plano (resetMonthlyForPlan) sem ativar o plano.
    // A inbox fica 'failed' com o motivo: visível no /health/deep (pendências)
    // e para conferência manual — não há reprocessamento automático.
    if (ativacao && ativacao.rejected) {
      logger.warn(`[WebhookSaaS] Pagamento ${paymentId} recusado (${ativacao.reason}) — sem ciclo e sem cota`);
      if (inboxId) {
        try {
          db.run(`UPDATE webhook_inbox SET status = 'failed', last_error = ? WHERE id = ?`,
            [`valor recusado: ${ativacao.reason}`.substring(0, 500), inboxId]);
        } catch (_) {}
      }
      return;
    }

    // Ciclo anual: grava o ciclo e a data em que os 12 meses terminam. A cota
    // NÃO vem toda de uma vez — o cron (renovarCotaAnual) libera mês a mês,
    // senão o cliente gastaria 12 meses de IA em um e o teto de custo que
    // sustenta a margem do plano seria furado.
    let fimDoAnual = null;
    if (cicloDaCompra === 'annual') {
      try {
        let fim = new Date();
        fim.setUTCMonth(fim.getUTCMonth() + 12);
        // E1-6: o fim é o vencimento da fatura DESTE pagamento (12 meses desde
        // o E1-5). Com "agora + 12 meses", cada reaviso do mesmo pagamento pelo
        // MP empurrava o fim do período anual para a frente.
        const fatura = db.get(
          `SELECT period_end FROM billing_invoices WHERE provider = 'mercadopago' AND provider_ref = ?`,
          [String(paymentId)]
        );
        if (fatura && fatura.period_end) fim = new Date(fatura.period_end);
        db.run(
          `UPDATE workspaces
              SET billing_cycle = 'annual', annual_period_end = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
          [fim.toISOString(), workspaceId]
        );
        fimDoAnual = fim.toISOString();
        logger.info(`[WebhookSaaS] Assinatura ANUAL ativada: ws=${workspaceId} plan=${plan} até ${fim.toISOString().slice(0, 10)}`);
      } catch (e) {
        logger.error('[WebhookSaaS] Falha ao gravar ciclo anual:', e.message);
      }
    }

    // v8.4.0 — concede tokens iniciais do plano
    try {
      const tokenService = require('../services/TokenService');
      // E1-6: chave por pagamento. Sem ela, o reaviso do MESMO pagamento
      // zerava o consumo do mês (cota cheia de novo); pagamento novo (outro
      // id) continua renovando.
      // E1-7: no anual, a chave é a do mês 0 da assinatura — a mesma que o
      // cron (renovarCotaAnual) calcula —, senão o cron da madrugada seguinte
      // dava outra cota no mês do pagamento.
      const { chaveCotaAnual } = require('../utils/cotaAnual');
      const chave = fimDoAnual ? chaveCotaAnual(workspaceId, fimDoAnual, 0) : `payment:${paymentId}`;
      tokenService.resetMonthlyForPlan(workspaceId, plan, { invoice_id: chave });
    } catch (e) {
      logger.error(`[WebhookSaaS] Falha ao conceder tokens do plano:`, e.message);
    }
  } catch (err) {
    logger.error(`[WebhookSaaS] Erro ao ativar workspace:`, err);
    // Marcar erro no inbox para replay/debug
    if (inboxId) {
      try {
        db.run(`UPDATE webhook_inbox SET status = 'failed', last_error = ? WHERE id = ?`,
          [String(err.message).substring(0, 500), inboxId]);
      } catch (_) {}
    }
    return;
  }

  // Sucesso — marcar como processado
  if (inboxId) {
    try {
      db.run(`UPDATE webhook_inbox SET status = 'processed', processed_at = CURRENT_TIMESTAMP WHERE id = ?`, [inboxId]);
    } catch (_) {}
  }
}

router.post('/mercadopago-saas', asyncHandler(handleMercadoPagoWebhook));

/**
 * POST /api/v1/webhooks/payment/manual-confirm (admin only)
 * Atalho administrativo para confirmar manualmente um pagamento
 * (útil em testes ou se o webhook automático falhar).
 */
const { authenticate, authorize } = require('../middleware/auth');
router.post('/manual-confirm',
  authenticate,
  authorize('owner', 'admin'),
  asyncHandler(async (req, res) => {
    const { workspace_id, plan, payment_id, amount } = req.body;
    if (!workspace_id || !plan || !payment_id) {
      return res.status(400).json({ error: 'workspace_id, plan, payment_id obrigatórios' });
    }

    // v9.3.8 SECURITY FIX: owner só pode ativar SEU PRÓPRIO workspace.
    // Antes: owner de workspace A podia ativar workspace B passando workspace_id no body.
    // Apenas role 'admin' (admin do SaaS, não admin de workspace) pode ativar qualquer.
    const isSaasAdmin = req.user.role === 'admin' && (!req.user.workspace_id || req.user.workspace_id === 'system');
    if (!isSaasAdmin && workspace_id !== req.user.workspace_id) {
      return res.status(403).json({ error: 'Não autorizado a ativar workspace de terceiros' });
    }

    const result = await activateWorkspaceSubscription({
      workspaceId: workspace_id,
      plan,
      paymentId: String(payment_id),
      amount: Number(amount) || 0,
    });

    // Concede os tokens do plano — mesmo passo que o webhook real executa após
    // ativar. Sem isto, um cliente destravado manualmente (justamente quando o
    // webhook falhou) viraria PRO com saldo 0 e não conseguiria usar a IA que
    // pagou. Idempotente via invoice_id (não duplica se rodar 2x).
    try {
      const tokenService = require('../services/TokenService');
      tokenService.resetMonthlyForPlan(workspace_id, plan, { invoice_id: `manual:${payment_id}` });
    } catch (e) {
      logger.error('[WebhookSaaS] manual-confirm: falha ao conceder tokens:', e.message);
    }

    res.json(result);
  })
);

module.exports = router;
module.exports.activateWorkspaceSubscription = activateWorkspaceSubscription;
// Exposto p/ teste unitário zero-dep da guarda anti-underpayment (faixas de preço).
module.exports.validatePaymentAmount = validatePaymentAmount;
// Exposto p/ teste do caminho de estorno/chargeback → revogação de acesso.
module.exports.revokeWorkspaceForRefund = revokeWorkspaceForRefund;
// Exposto p/ teste do handler HTTP (assinatura + dispatch por tipo de evento).
module.exports.handleMercadoPagoWebhook = handleMercadoPagoWebhook;
