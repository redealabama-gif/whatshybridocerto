/**
 * User Self-Service — v9.0.0
 *
 * Endpoints que cumprem direitos LGPD + coleta de NPS.
 *
 * LGPD (Lei 13.709/2018, art. 18):
 *   - Direito de acesso: GET /me/export    → ZIP com todos os dados
 *   - Direito de exclusão: POST /me/delete → anonymiza dados
 *   - Direito de correção: já existem endpoints de PUT
 *   - Direito de portabilidade: o /export gera JSON estruturado
 *
 * NPS:
 *   - POST /me/nps   → registra score 0-10 + comentário
 *   - GET /me/nps    → ver últimas respostas
 */

const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('../utils/uuid-wrapper');
const { body, validationResult } = require('express-validator');

const fs = require('fs');
const path = require('path');
const db = require('../utils/database');
const { authenticate, forgetUserSessions } = require('../middleware/auth');
const { asyncHandler, AppError } = require('../middleware/errorHandler');
const logger = require('../utils/logger');

/**
 * POST /me/nps
 */
router.post('/nps',
  authenticate,
  [
    body('score').isInt({ min: 0, max: 10 }),
    body('comment').optional().isString().isLength({ max: 2000 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw new AppError('Score inválido (0-10)', 400);

    db.run(
      `INSERT INTO nps_responses (id, workspace_id, user_id, score, comment) VALUES (?, ?, ?, ?, ?)`,
      [uuidv4(), req.workspaceId, req.userId, req.body.score, req.body.comment || null]
    );

    logger.info(`[NPS] User ${req.userId} score=${req.body.score}`);
    res.json({ ok: true, message: 'Obrigado pelo feedback!' });
  })
);

/**
 * GET /me/nps — últimas 10 respostas do usuário
 */
router.get('/nps', authenticate, asyncHandler(async (req, res) => {
  const responses = db.all(
    `SELECT id, score, comment, created_at FROM nps_responses
     WHERE user_id = ? ORDER BY created_at DESC LIMIT 10`,
    [req.userId]
  );
  res.json({ responses });
}));

/**
 * GET /me/export — direito LGPD de portabilidade
 * Retorna JSON com todos os dados do usuário e seu workspace
 */
router.get('/export', authenticate, asyncHandler(async (req, res) => {
  const userId = req.userId;
  const workspaceId = req.workspaceId;

  const data = {
    exported_at: new Date().toISOString(),
    user: db.get(
      `SELECT id, email, name, role, status, created_at, preferred_language FROM users WHERE id = ?`,
      [userId]
    ),
    workspace: db.get(
      `SELECT id, name, plan, subscription_status, created_at FROM workspaces WHERE id = ?`,
      [workspaceId]
    ),
    contacts: db.all(`SELECT * FROM contacts WHERE workspace_id = ?`, [workspaceId]),
    conversations: db.all(`SELECT * FROM conversations WHERE workspace_id = ?`, [workspaceId]),
    deals: db.all(`SELECT * FROM deals WHERE workspace_id = ?`, [workspaceId]),
    campaigns: db.all(`SELECT * FROM campaigns WHERE workspace_id = ?`, [workspaceId]),
    tasks: db.all(`SELECT * FROM tasks WHERE workspace_id = ?`, [workspaceId]),
    billing_invoices: db.all(`SELECT * FROM billing_invoices WHERE workspace_id = ?`, [workspaceId]),
    token_transactions: db.all(`SELECT * FROM token_transactions WHERE workspace_id = ? LIMIT 1000`, [workspaceId]),
    referrals: db.all(`SELECT * FROM referrals WHERE referrer_user_id = ?`, [userId]),
    nps_responses: db.all(`SELECT * FROM nps_responses WHERE user_id = ?`, [userId]),
  };

  // Sanitiza campos sensíveis
  if (data.user) delete data.user.password;
  if (data.user) delete data.user.totp_secret;

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="whatshybrid-data-${userId.substring(0,8)}.json"`);
  res.json(data);

  logger.info(`[LGPD:Export] User ${userId} exported data`);
}));

/**
 * POST /me/delete-account — direito LGPD de exclusão
 * Anonymiza dados em vez de DELETE (mantém logs por obrigação legal)
 */
router.post('/delete-account',
  authenticate,
  [body('confirmation').equals('EXCLUIR_MINHA_CONTA')],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      throw new AppError(
        'Confirmação inválida. Envie {"confirmation": "EXCLUIR_MINHA_CONTA"} para confirmar.',
        400
      );
    }

    const userId = req.userId;
    const workspaceId = req.workspaceId;

    // Cria log de exclusão
    const deletionId = uuidv4();
    db.run(
      `INSERT INTO data_deletion_log (id, user_id, workspace_id, reason, status)
       VALUES (?, ?, ?, ?, 'pending')`,
      [deletionId, userId, workspaceId, req.body.reason || null]
    );

    // E-mail antes de anonimizar: algumas tabelas guardam a conta pelo e-mail.
    const emailOriginal = (db.get('SELECT email FROM users WHERE id = ?', [userId]) || {}).email || null;

    try {
      db.transaction(() => {
        // E3-1 (LGPD): o dado da conta sai de TODA tabela, não só de 4. Ficam
        // só as de retenção legal (faturas 5 anos, auditoria 12 meses, este
        // registro de exclusão) e as linhas de usuário/workspace, anonimizadas,
        // pela integridade referencial. Lista explícita (vale em SQLite e em
        // Postgres); exclusao-de-conta-lgpd.spec.js varre o banco inteiro e
        // acusa tabela nova que ficar de fora.
        const apagar = (sql, params) => {
          try {
            db.run(sql, params);
          } catch (e) {
            // tabela criada sob demanda que ainda não existe (ex.: autopilot_sessions)
            if (!/no such table|does not exist/i.test(e.message)) throw e;
          }
        };

        // Tabelas-filhas sem workspace_id: o dado é da conta pelo pai.
        for (const [filha, coluna, pai] of [
          ['messages', 'conversation_id', 'conversations'],
          ['webhook_logs', 'webhook_id', 'webhooks'],
          ['campaign_recipients', 'campaign_id', 'campaigns'],
          ['remarketing_disparos', 'campaign_id', 'campaigns'],
        ]) {
          apagar(`DELETE FROM ${filha} WHERE ${coluna} IN (SELECT id FROM ${pai} WHERE workspace_id = ?)`, [workspaceId]);
        }

        // Tabelas com workspace_id — filhos antes dos pais (chaves estrangeiras).
        for (const tabela of [
          'tasks', 'conversations', 'deals', 'contacts',
          'campaigns', 'templates', 'pipeline_stages', 'labels', 'webhooks',
          'analytics_events', 'analytics_telemetry', 'analytics_daily_metrics', 'funnel_events', 'nps_responses',
          'ai_conversations', 'ai_requests', 'ai_feedback', 'ai_usage_logs', 'llm_cost_log',
          'knowledge_base', 'workspace_knowledge', 'training_examples', 'faqs', 'products', 'reports',
          'chat_memories', 'memory_events', 'learning_patterns', 'strategy_history', 'performance_scores',
          'interaction_metadata', 'response_outcomes_pending', 'autopilot_maturity',
          'feature_flags', 'workspace_settings', 'selector_telemetry', 'error_logs', 'api_keys',
          'billing_intents', 'dunning_charge_attempts', 'coupon_redemptions', 'workspace_credits',
          'token_transactions', 'subscription_codes',
        ]) {
          apagar(`DELETE FROM ${tabela} WHERE workspace_id = ?`, [workspaceId]);
        }

        // Tabelas presas ao usuário (inclui revogar os refresh tokens).
        for (const tabela of ['refresh_tokens', 'password_reset_tokens', 'email_drip_log', 'sync_data', 'autopilot_sessions']) {
          apagar(`DELETE FROM ${tabela} WHERE user_id = ?`, [userId]);
        }

        // Tabelas presas ao e-mail; indicações feitas pela conta.
        if (emailOriginal) {
          apagar(`DELETE FROM login_attempts WHERE email = ?`, [emailOriginal]);
          apagar(`DELETE FROM coupon_leads WHERE email = ?`, [emailOriginal]);
          apagar(`DELETE FROM email_outbox WHERE to_address = ?`, [emailOriginal]);
        }
        apagar(`DELETE FROM referrals WHERE referrer_user_id = ?`, [userId]);
        apagar(`UPDATE referrals SET referred_email = NULL WHERE referred_user_id = ?`, [userId]);

        // Anonymiza usuário (mantém ID pra integridade referencial) — todos os
        // campos pessoais, não só e-mail e nome.
        db.run(
          `UPDATE users SET
             email = ?,
             name = 'Usuário Excluído',
             password = '',
             totp_secret = NULL,
             totp_enabled = 0,
             phone = NULL,
             avatar = NULL,
             settings = '{}',
             google_sub = NULL,
             signup_attribution = NULL,
             extension_session_id = NULL,
             status = 'deleted'
           WHERE id = ?`,
          [`deleted_${userId.substring(0,8)}@deleted.local`, userId]
        );

        // Workspace: cancela subscription
        db.run(
          `UPDATE workspaces SET
             subscription_status = 'cancelled',
             auto_renew_enabled = 0,
             name = 'Workspace Excluído',
             settings = '{}'
           WHERE id = ?`,
          [workspaceId]
        );

        // Marca log como completo
        db.run(
          `UPDATE data_deletion_log SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [deletionId]
        );
      });
    } catch (err) {
      db.run(`UPDATE data_deletion_log SET status = 'failed' WHERE id = ?`, [deletionId]);
      throw err;
    }

    // E3-1: o que a conta tem em DISCO — mensagens apagadas do Recover
    // (data/recover/recover_<usuário>_*.json, ver routes/recover.js) e o índice
    // de busca do conhecimento (data/search-index/index-<workspace>.json, ver
    // ai/search/HybridSearch.js). O índice em memória sai do registro antes,
    // senão uma gravação pendente o recriaria.
    try {
      const recoverDir = path.join(__dirname, '../../data/recover');
      const prefixo = `recover_${String(userId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}_`;
      if (fs.existsSync(recoverDir)) {
        for (const f of fs.readdirSync(recoverDir)) {
          if (f.startsWith(prefixo)) fs.unlinkSync(path.join(recoverDir, f));
        }
      }
    } catch (e) {
      logger.error(`[LGPD:Delete] Recover em disco não apagado (user ${userId}): ${e.message}`);
    }
    try {
      const registry = require('../registry/OrchestratorRegistry');
      const entrada = registry._store && registry._store.get(workspaceId);
      const busca = entrada && entrada.orchestrator && entrada.orchestrator.hybridSearch;
      if (busca && busca._persistenceTimer) clearTimeout(busca._persistenceTimer);
      registry.remove(workspaceId);
      const tenant = String(workspaceId).replace(/[^A-Za-z0-9_-]/g, '_').substring(0, 100);
      fs.rmSync(path.join(process.cwd(), 'data', 'search-index', `index-${tenant}.json`), { force: true });
    } catch (e) {
      logger.error(`[LGPD:Delete] Índice de busca não apagado (workspace ${workspaceId}): ${e.message}`);
    }

    // E3-1: o token usado aqui não pode seguir valendo pelo cache de sessão.
    forgetUserSessions(userId);

    logger.warn(`[LGPD:Delete] User ${userId} deleted account (deletion_id=${deletionId})`);

    res.json({
      ok: true,
      message: 'Sua conta foi excluída e seus dados anonimizados.',
      deletion_id: deletionId,
      retention_note: 'Logs de auditoria são mantidos por 12 meses por obrigação legal. Faturas por 5 anos (Receita Federal).',
    });
  })
);

/**
 * POST /me/onboarding-complete
 */
router.post('/onboarding-complete', authenticate, asyncHandler(async (req, res) => {
  db.run(`UPDATE users SET onboarding_completed = 1 WHERE id = ?`, [req.userId]);
  res.json({ ok: true });
}));

/**
 * GET /me/onboarding-status
 */
router.get('/onboarding-status', authenticate, asyncHandler(async (req, res) => {
  const u = db.get(`SELECT onboarding_completed FROM users WHERE id = ?`, [req.userId]);
  res.json({ completed: !!u?.onboarding_completed });
}));

module.exports = router;
