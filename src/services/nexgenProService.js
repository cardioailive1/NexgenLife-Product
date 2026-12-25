// src/services/nexgenProService.js
// Client for the NexGen Pro API via the NexGen Console gateway (Nexgen_Lab):
//   POST {NEXGEN_API_URL}/v1/console/chat/completions   (same path NexGen Study uses)
// The key is read ONLY from process.env.NEXGEN_API_KEY — never hard-coded or logged.
const { logger } = require('../config/logger');

const MODEL = process.env.NEXGEN_MODEL || 'nexgen-pro-v1';
const TIMEOUT_MS = parseInt(process.env.NEXGEN_TIMEOUT_MS || '120000', 10);

// Base address only: drop trailing slash and any /console or /v1... path pasted from the Console.
const baseUrl = () => (process.env.NEXGEN_API_URL || '')
  .trim().replace(/\/+$/, '').replace(/(\/console.*|\/v1.*)$/i, '').replace(/\/+$/, '');
const apiKey = () => (process.env.NEXGEN_API_KEY || '').trim().replace(/^Bearer\s+/i, '');
const isConfigured = () => Boolean(baseUrl() && apiKey());

class NexGenError extends Error {
  constructor(message, { status = 503, code = 'provider_error', userMessage } = {}) {
    super(message);
    this.name = 'NexGenError';
    this.status = status;
    this.code = code;
    // Safe for end users: never mentions credit, billing or upstream details.
    this.userMessage = userMessage ||
      'Document generation is temporarily unavailable. Please try again shortly or contact support@corverxis.com.';
  }
}

/** Chat completion; returns { content, inputTokens, outputTokens, model }. Throws NexGenError. */
async function complete({ system, prompt, maxTokens = 4096, temperature = 0.2 }) {
  if (!isConfigured()) throw new NexGenError('NEXGEN_API_URL / NEXGEN_API_KEY not set', { code: 'not_configured' });

  const body = { model: MODEL, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, temperature };
  if (system) body.system = system;

  let resp;
  try {
    resp = await fetch(`${baseUrl()}/v1/console/chat/completions`, {
      method: 'POST',
      // Key in both headers: fetch drops Authorization on a cross-host redirect; x-api-key survives.
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey()}`, 'x-api-key': apiKey() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    logger.error(`NexGen Pro unreachable (${timedOut ? 'timeout' : 'network'})`);
    throw new NexGenError('NexGen Pro unreachable', { code: timedOut ? 'timeout' : 'unreachable' });
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    // Log status/code only — upstream text can mention credit or plan details.
    logger.error(`NexGen Pro API error: HTTP ${resp.status} ${data?.code || ''}`);
    if (data?.code === 'context_too_long') {
      throw new NexGenError('context too long', { status: 400, code: 'context_too_long',
        userMessage: 'This request is too long. Please shorten the product description and try again.' });
    }
    throw new NexGenError(`HTTP ${resp.status}`, { code: resp.status === 429 ? 'rate_limit' : 'provider_account' });
  }

  const content = data?.content?.[0]?.text ?? data?.choices?.[0]?.message?.content ?? '';
  if (!content) throw new NexGenError('empty reply', { code: 'empty_reply' });
  const u = data.usage || {};
  return {
    content,
    inputTokens: u.input_tokens ?? u.prompt_tokens ?? 0,
    outputTokens: u.output_tokens ?? u.completion_tokens ?? 0,
    model: data.model || MODEL,
  };
}

module.exports = { complete, isConfigured, NexGenError, MODEL };
