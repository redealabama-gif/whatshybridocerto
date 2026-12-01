/**
 * Email Listeners - v8.4.0
 *
 * Conecta o EventBus aos templates de email do EmailService.
 * É chamado uma única vez no startup do server.
 *
 * Eventos escutados:
 *   - tokens.low_balance         → email "tokens acabando"
 *   - tokens.topup_confirmed     → email "topup confirmado"
 *   - subscription.activated     → email "pagamento confirmado"
 *   - subscription.trial_ending  → email "trial expirando"
 *   - subscription.charge_failed → email "pagamento recusado"
 */

const events = require('./events');
const emailService = require('../services/EmailService');
const db = require('./database');
const logger = require('./logger');

let initialized = false;

/**
 * Carrega user owner+email a partir do workspace_id.
 */
function getOwnerInfo(workspaceId) {
  try {
    return db.get(
      `SELECT u.email, u.name, w.plan, w.id AS workspace_id
       FROM workspaces w JOIN users u ON u.id = w.owner_id
       WHERE w.id = ?`,
      [workspaceId]
    );
  } catch (_) {
    return null;
  }
}

/**
 * Preço mensal que o link de cobrança vai cobrar: a MESMA tabela que o
 * MercadoPagoService.createPreference usa (o link da 1ª cobrança sai mensal —
 * BillingLinkService não passa ciclo). Antes cada listener tinha a própria
 * tabela, { starter: 49.90, pro: 99.90 } com fallback 99.90, anterior ao
 * Business: o cliente Business lia "R$ 99,90/mês" no e-mail e o link cobrava
 * R$ 299,90 (E1-2). Plano sem preço → não manda e-mail com preço inventado.
 */
function precoMensalDoPlano(plan, evento) {
  const { PLAN_PRICES } = require('../services/MercadoPagoService');
  const preco = PLAN_PRICES[plan];
  if (typeof preco !== 'number') {
    logger.warn(`[EmailListener] ${evento}: plano "${plan}" sem preço em PLAN_PRICES — e-mail não enviado`);
    return null;
  }
  return preco;
}

/**
 * Tokens (unidade interna de débito) → respostas (unidade de venda), pela
 * mesma regra do TokenService.getBalance: floor(tokens / TOKENS_POR_RESPOSTA).
 */
function emRespostas(tokens) {
  const { TOKENS_POR_RESPOSTA } = require('../services/TokenService');
  return Math.floor(Math.max(0, Number(tokens) || 0) / TOKENS_POR_RESPOSTA);
}

/**
 * O pacote avulso mais barato que está à venda, para o e-mail de saldo
 * esgotado. Antes o texto era fixo: "a partir de R$ 19,00" — preço que não
 * existe (E1-3).
 */
function pacoteMaisBarato() {
  const { listarPacotes } = require('../services/TokenService');
  const p = listarPacotes().sort((a, b) => a.price_brl_cents - b.price_brl_cents)[0];
  return p ? { respostas: p.respostas, reais: p.price_brl } : null;
}

function setup() {
  if (initialized) return;
  initialized = true;

  // ── Tokens acabando (10% restante) ──
  events.on('tokens.low_balance', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      // O evento vem em tokens (unidade interna); o cliente comprou respostas.
      // Mesma conversão do painel e do TokenService.getBalance (E1-3).
      await emailService.sendTokensLow({
        to: owner.email,
        name: owner.name,
        balance: emRespostas(payload.balance),
        total: emRespostas(payload.total),
        pct: payload.pct,
      });
    } catch (err) {
      logger.warn('[EmailListener] tokens.low_balance failed:', err.message);
    }
  });

  // ── Tokens esgotados (saldo zero) ──
  events.on('tokens.exhausted', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      await emailService.sendTokensExhausted({ to: owner.email, name: owner.name, pacoteMinimo: pacoteMaisBarato() });
    } catch (err) {
      logger.warn('[EmailListener] tokens.exhausted failed:', err.message);
    }
  });

  // ── Topup confirmado ──
  events.on('tokens.topup_confirmed', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      // respostas_added vem do pacote; evento antigo (só tokens) é convertido.
      const respostas = (Number.isFinite(payload.respostas_added)
        ? payload.respostas_added
        : emRespostas(payload.tokens_added)).toLocaleString('pt-BR');
      await emailService.send({
        to: owner.email,
        subject: `🪙 ${respostas} respostas adicionadas`,
        html: emailService._wrap({
          title: 'Respostas adicionadas ✓',
          body: `<p>Adicionamos <strong>${respostas}</strong> respostas da IA à sua conta.</p>`,
          ctaLabel: 'Ver saldo',
          ctaUrl: `${process.env.PUBLIC_BASE_URL || ''}/dashboard.html#tokens`,
        }),
      });
    } catch (err) {
      logger.warn('[EmailListener] topup_confirmed failed:', err.message);
    }
  });

  // ── Assinatura ativada (após pagamento) ──
  events.on('subscription.activated', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      await emailService.sendPaymentConfirmed({
        to: owner.email,
        name: owner.name,
        plan: payload.plan,
        amount: payload.amount,
        paymentId: payload.payment_id,
        subscriptionCode: payload.subscription_code || null,
        isNewCode: !!payload.is_new_code,
      });
    } catch (err) {
      logger.warn('[EmailListener] subscription.activated failed:', err.message);
    }
  });

  // ── Welcome email após signup ──
  events.on('user.signup', async (payload) => {
    try {
      await emailService.sendWelcome({
        to: payload.email,
        name: payload.name,
        plan: payload.plan,
        trialDays: payload.trialDays || 7,
      });
    } catch (err) {
      logger.warn('[EmailListener] user.signup failed:', err.message);
    }
  });

  // ── Trial terminando (3 dias antes) ──
  events.on('subscription.trial_ending', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      const planPrice = precoMensalDoPlano(owner.plan, 'trial_ending');
      if (planPrice === null) return;
      await emailService.sendTrialEnding({
        to: owner.email,
        name: owner.name,
        daysLeft: payload.days_left,
        plan: owner.plan,
        planPrice,
      });
    } catch (err) {
      logger.warn('[EmailListener] trial_ending failed:', err.message);
    }
  });

  // ── Trial expirou: link de pagamento da 1ª fatura (Fase 2) ──
  events.on('subscription.first_invoice_pending', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      const planPrice = precoMensalDoPlano(owner.plan, 'first_invoice_pending');
      if (planPrice === null) return;
      await emailService.sendFirstInvoiceLink({
        to: owner.email,
        name: owner.name,
        plan: owner.plan,
        planPrice,
        paymentUrl: payload.payment_url,
        expiresAt: payload.expires_at,
        couponLabel: payload.coupon_label,
      });
    } catch (err) {
      logger.warn('[EmailListener] first_invoice_pending failed:', err.message);
    }
  });

  // ── Cobrança recusada ──
  events.on('subscription.charge_failed', async (payload) => {
    try {
      const owner = getOwnerInfo(payload.workspace_id);
      if (!owner) return;
      await emailService.sendChargeFailed({
        to: owner.email,
        name: owner.name,
        plan: owner.plan,
        retryDate: payload.next_retry_at,
      });
    } catch (err) {
      logger.warn('[EmailListener] charge_failed failed:', err.message);
    }
  });

  logger.info('[EmailListener] Subscriptions ativas para 7 eventos');
}

module.exports = { setup };
