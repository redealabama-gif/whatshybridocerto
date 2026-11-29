/**
 * 🤖 BaseProvider - Interface base para providers de IA
 * Vórtex Pro v7.1.0
 *
 * Todos os providers devem estender esta classe
 */

const logger = require('../../utils/logger');

class BaseProvider {
  constructor(config = {}) {
    this.name = 'base';
    this.displayName = 'Base Provider';
    this.config = config;
    this.apiKey = config.apiKey || process.env[`${this.name.toUpperCase()}_API_KEY`];
    this.baseUrl = config.baseUrl || null;
    this.models = [];
    this.defaultModel = null;
    this.maxRetries = config.maxRetries || 3;
    // Timeout por chamada ao provider de LLM — é o TETO de uma chamada solta,
    // usado só quando o chamador não passa prazo. Quando passa (caminho normal
    // da sugestão e do autopilot), vale attemptTimeout(deadline), que é
    // min(este teto, prazo − agora): o prazo do orquestrador manda.
    //
    // A cadeia completa, com o cliente incluído (ele ficava de fora e era o elo
    // mais curto — ver o comentário em routes/ai-v2.js no waitQueuedJob):
    //   chamada (≤ 25 s pelo prazo) < teto do servidor (35 s)
    //     < cliente (40 s) < proxy Caddy (50 s)
    //
    // 25 s aqui, e não 40 s, porque duas chamadas SEQUENCIAIS acontecem por
    // sugestão (classificador de intenção e geração — medido no provedor
    // falso): com 40 s por chamada, uma sozinha já estouraria o teto de 35 s do
    // servidor. Override via AI_PROVIDER_TIMEOUT_MS.
    this.timeout = config.timeout || parseInt(process.env.AI_PROVIDER_TIMEOUT_MS, 10) || 25000;

    // Circuit breaker state
    this.circuitState = 'CLOSED'; // CLOSED, OPEN, HALF_OPEN
    this.failureCount = 0;
    this.failureThreshold = 5;
    this.resetTimeout = 30000; // 30 seconds
    this.lastFailureTime = null;

    // Metrics
    this.metrics = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      totalTokens: 0,
      totalCost: 0,
      avgLatency: 0,
      latencies: [],
    };
  }

  /**
   * Verifica se o provider está configurado
   */
  isConfigured() {
    return !!this.apiKey;
  }

  /**
   * Verifica se o provider está disponível (circuit breaker)
   */
  isAvailable() {
    if (this.circuitState === 'OPEN') {
      // Check if we should try half-open
      if (Date.now() - this.lastFailureTime > this.resetTimeout) {
        this.circuitState = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true;
  }

  /**
   * Registra sucesso (fecha circuit breaker)
   */
  recordSuccess() {
    this.failureCount = 0;
    this.circuitState = 'CLOSED';
    this.metrics.successfulRequests++;
  }

  /**
   * Registra falha (abre circuit breaker se necessário)
   */
  recordFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    this.metrics.failedRequests++;

    if (this.failureCount >= this.failureThreshold) {
      this.circuitState = 'OPEN';
      logger.warn(`[${this.name}] Circuit breaker OPEN after ${this.failureCount} failures`);
    }
  }

  /**
   * Registra latência
   */
  recordLatency(latencyMs) {
    this.metrics.latencies.push(latencyMs);
    // Keep only last 100 latencies
    if (this.metrics.latencies.length > 100) {
      this.metrics.latencies.shift();
    }
    this.metrics.avgLatency =
      this.metrics.latencies.reduce((a, b) => a + b, 0) / this.metrics.latencies.length;
  }

  /**
   * Retorna lista de modelos disponíveis
   */
  getModels() {
    return this.models;
  }

  /**
   * Retorna modelo padrão
   */
  getDefaultModel() {
    return this.defaultModel;
  }

  /**
   * Valida se um modelo está disponível
   */
  hasModel(model) {
    return this.models.some((m) => m.id === model || m.name === model);
  }

  /**
   * Calcula custo estimado baseado em tokens
   */
  calculateCost(promptTokens, completionTokens, model) {
    // Override in each provider with actual pricing
    return 0;
  }

  /**
   * Método principal de completion - DEVE ser implementado por cada provider
   */
  async complete(messages, options = {}) {
    throw new Error(`${this.name}: complete() not implemented`);
  }

  /**
   * Gera embeddings - opcional
   */
  async embed(text, options = {}) {
    throw new Error(`${this.name}: embed() not implemented`);
  }

  /**
   * Streaming completion - opcional.
   * Generator que só lança erro (interface). Subclasses implementam o yield.
   */
  // eslint-disable-next-line require-yield
  async *stream(messages, options = {}) {
    throw new Error(`${this.name}: stream() not implemented`);
  }

  /**
   * Health check
   */
  async healthCheck() {
    try {
      const start = Date.now();
      await this.complete([{ role: 'user', content: 'Hi' }], { maxTokens: 5 });
      const latency = Date.now() - start;
      return { healthy: true, latency };
    } catch (error) {
      return { healthy: false, error: error.message };
    }
  }

  /**
   * Retorna métricas do provider
   */
  getMetrics() {
    return {
      ...this.metrics,
      circuitState: this.circuitState,
      failureCount: this.failureCount,
      isAvailable: this.isAvailable(),
      isConfigured: this.isConfigured(),
    };
  }

  /**
   * Formata mensagens para o formato esperado pelo provider
   */
  formatMessages(messages) {
    // Override if provider needs different format
    return messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
  }

  /**
   * Parseia resposta do provider para formato padronizado
   */
  parseResponse(response) {
    // Override in each provider
    return {
      content: '',
      model: '',
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      finishReason: 'stop',
    };
  }

  /**
   * Sleep utility
   */
  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * IA-11 — tempo de UMA tentativa respeitando o prazo global da requisição
   * (deadline em epoch ms, vindo do AIRouter); nunca mais que this.timeout.
   */
  attemptTimeout(deadline) {
    if (!Number.isFinite(deadline)) return this.timeout;
    return Math.max(1, Math.min(this.timeout, deadline - Date.now()));
  }

  /**
   * Retry com exponential backoff
   */
  async withRetry(fn, maxRetries = this.maxRetries, deadline = null) {
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;

        // Don't retry on auth errors or invalid requests
        if (error.status === 401 || error.status === 400) {
          throw error;
        }

        // IA-11 — timeout não se repete (provedor lento: repetir só multiplica
        // a espera e o custo — eram 4 × 40 s por provedor).
        if (isTimeoutError(error)) {
          throw error;
        }

        if (attempt < maxRetries) {
          const delay = Math.pow(2, attempt) * 1000; // 1s, 2s, 4s, 8s
          // IA-11 — nada de nova tentativa depois do prazo global.
          if (Number.isFinite(deadline) && Date.now() + delay >= deadline) {
            throw error;
          }
          logger.warn(`[${this.name}] Retry ${attempt + 1}/${maxRetries} after ${delay}ms`);
          await this.sleep(delay);
        }
      }
    }

    throw lastError;
  }
}

// IA-11 — fetch abortado por AbortSignal.timeout ou timeout de cabeçalho do undici.
function isTimeoutError(error) {
  if (!error) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const code = error.code || (error.cause && error.cause.code);
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || code === 'ETIMEDOUT')
    return true;
  return /timed? ?out|aborted/i.test(String(error.message || ''));
}

module.exports = BaseProvider;
