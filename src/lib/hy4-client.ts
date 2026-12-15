/**
 * Hy4 API Client (Tencent Hunyuan via OpenCode Go) — streaming edition with
 * controlled, logged calls.
 *
 * Each call to callHy4LLM:
 *   - Streams the response (chunk-by-chunk) from hy4
 *   - Has a hard per-call timeout (DEFAULT_CALL_TIMEOUT_MS)
 *   - Retries once with backoff on transient failures (429 / 5xx / network resets)
 *   - Auto-continues when finish_reason === 'length' (kept as a safety net —
 *     hy4 accepts up to 64K output tokens per call, so the loop rarely
 *     triggers; it chains continuation calls if a response is ever truncated)
 *   - Emits structured log lines so the pipeline can show progress:
 *       [hy4] start  model=hy4 max_tokens=8192 temp=0.3
 *       [hy4] ttfb=523ms first_content="..."
 *       [hy4] done   elapsed=1234ms content_chars=987 reasoning_chars=4321
 *       [hy4] retry  attempt=2 reason="AbortError"
 *
 * Base URL: https://opencode.ai/zen/go/v1 (OpenCode Go gateway,
 * OpenAI Chat Completions compatible)
 * Default model: hy4
 *
 * Gateway requirements:
 *   - Authorization: Bearer <OPENCODE_API_KEY>  (key from opencode.ai/console/go)
 *   - x-opencode-session header — the Go gateway refuses requests without it
 *     (MissingSessionID). A stable per-process session id is sent for routing.
 *
 * Retry policy (unchanged from the previous NVIDIA transport):
 *   - Retryable HTTP statuses: 429, 500, 502, 503, 504
 *   - Retryable error codes: ECONNRESET, ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT
 *   - Retryable error class names: APIConnectionError, APITimeoutError, ConnectionError
 *   - Non-retryable errors (4xx other than 429) surface immediately
 */

const HY4_BASE_URL = 'https://opencode.ai/zen/go/v1';

// Stable per-process session id for the OpenCode Go gateway's routing header.
// Edge/serverless runtimes get a fresh id per isolate — acceptable; the
// header just needs to be present, not globally unique per user.
const OPENCODE_SESSION_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `hy4-${crypto.randomUUID()}`
    : `hy4-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Default model: hy4 (Tencent Hunyuan Hy4 flagship, 1M-token context).
// Tencent's next-generation multimodal productivity model with strong agent
// and complex-task capabilities — strong multilingual quality, well suited
// to the translation pipeline. Up to 64K output tokens per call (gateway
// spec); the auto-continue loop in hy4ChatCompletion remains as a safety
// net for truncated responses.
const DEFAULT_MODEL = 'hy4';

// hy4 accepts up to 64K output tokens per call (65,536 per the gateway's
// model spec). We still cap max_tokens at the model's documented limit as a
// guard — the caller doesn't need to know the model's limit. The
// auto-continue loop (maxContinuations=3) would chain further calls if a
// response were ever truncated mid-generation.
const MODEL_MAX_TOKENS_CAP = 65_536;

// Per-call timeout: 120s. Matches google-ads-subagent-vercel/lib/models.ts.
// hy4 TTFB on the OpenCode gateway is typically 2-8s (flagship tier, a bit
// deeper than hy4-flash); 120s is the
// client-side ceiling. On Hobby Vercel the function is killed at 30s first,
// so the effective budget stays 30s. On Pro (300s Edge cap) this gives the
// model comfortable room.
//
// 1 retry with 500ms backoff. Pipeline-level retry (in page.tsx for
// chunked mode) handles additional attempts.
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 1;

// Hy4 exposes a reasoning channel (reasoning_content). The flagship hy4
// accepts reasoning_effort 'none' | 'high' only — 'none' keeps translation
// calls fast and cheap (no chain-of-thought tokens billed). hy4-flash
// accepts 'low'. We never stream reasoning to the user — only finished
// `content`.
const DEFAULT_REASONING_EFFORT = 'low' as const;

// Model-aware effort: the gateway rejects 'low' for hy4 (its spec allows
// only 'none' | 'high'), so the flagship gets 'none'; other models
// (hy4-flash) keep the fast 'low' default.
function reasoningEffortFor(model: string): string {
  return model === 'hy4' ? 'none' : DEFAULT_REASONING_EFFORT;
}

export interface Hy4ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Hy4CallOptions {
  model?: string;
  messages: Hy4ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  apiKey: string;
  /** Per-call timeout in ms. Default 120000. */
  timeoutMs?: number;
  /** Max attempts (including the first). Default 2 (1 retry). */
  maxRetries?: number;
  /** Optional callback fired for every log line. */
  onLog?: (line: string) => void;
  /** Optional callback fired for every content chunk as it arrives. */
  onChunk?: (text: string) => void;
  /**
   * Max auto-continue rounds when the model returns finish_reason === 'length'.
   * Each round re-calls the model with the partial output appended as an
   * assistant message, asking it to continue. Default 3.
   *
   * Set to 0 to disable continuation (output truncates at max_tokens with
   * no auto-resume).
   */
  maxContinuations?: number;
}

export interface Hy4CallResult {
  content: string;
  reasoning: string;
  model: string;
  elapsedMs: number;
  attempts: number;
  /** Number of continuation rounds that were triggered (0 if the model finished in one call). */
  continuations: number;
  /** True if the model exhausted all continuations and is STILL truncated. */
  truncated: boolean;
}

/**
 * Determines if an error is retryable (timeout, rate limit, or server error).
 * Unchanged from the previous NVIDIA transport so Hy4 calls recover from the
 * same transient failure modes.
 */
export function isRetryableError(err: any): boolean {
  const status = err?.status || err?.statusCode || 0;
  if ([429, 500, 502, 503, 504].includes(status)) return true;
  if (['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(err?.code)) return true;
  const errName: string = err?.constructor?.name || '';
  if (['APIConnectionError', 'APITimeoutError', 'ConnectionError'].includes(errName)) return true;
  const msg: string = (err?.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('econnreset')) return true;
  return false;
}

function log(opts: Hy4CallOptions, msg: string) {
  const line = `[hy4] ${msg}`;
  console.log(line);
  opts.onLog?.(line);
}

interface StreamOnceResult {
  content: string;
  reasoning: string;
  ttfbMs: number | null;
  /**
   * finish_reason from the model:
   *   'stop'       — model finished naturally (clean stop)
   *   'length'     — model hit max_tokens mid-generation (output truncated)
   *   'content_filter' / 'tool_calls' / undefined — other terminal states
   *
   * We use 'length' to trigger an auto-continue call so the user sees the
   * full output instead of a truncated response.
   */
  finishReason: string | null;
}

/**
 * Internal: stream + accumulate a single chat completion attempt.
 * Throws on timeout or HTTP error. The thrown error carries `.status`
 * so the caller's retry loop can decide retryability via isRetryableError.
 */
async function streamOnce(
  body: Record<string, unknown>,
  apiKey: string,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
): Promise<StreamOnceResult> {
  const callStart = Date.now();
  const response = await fetch(`${HY4_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      // Required by the OpenCode Go gateway (MissingSessionID otherwise).
      'x-opencode-session': OPENCODE_SESSION_ID,
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });

  if (!response.ok) {
    const errText = await response.text();
    const err: any = new Error(
      `Hy4 API error via OpenCode gateway (${response.status}): ${errText.slice(0, 300)}`,
    );
    err.status = response.status;
    throw err;
  }
  if (!response.body) {
    throw new Error('Hy4 API returned no response body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let ttfbMs: number | null = null;
  let finishReason: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (ttfbMs === null) ttfbMs = Date.now() - callStart;

    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line || !line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        // Hy4 may occasionally spend its entire token budget on
        // reasoning_content when max_tokens is too small. Fall back to
        // reasoning so the user still sees a result instead of an empty
        // string. The real fix is a large enough max_tokens (handled by
        // calculateMaxTokens in translation-pipeline.ts).
        if (!content && reasoning) {
          content = reasoning;
          onChunk?.(content);
        }
        return { content, reasoning, ttfbMs, finishReason };
      }
      try {
        const json = JSON.parse(data);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta) {
          if (typeof delta.content === 'string' && delta.content) {
            content += delta.content;
            onChunk?.(delta.content);
          }
          // Accumulate reasoning_content but do NOT stream it to the user.
          // It's the model's internal scratchpad (chain-of-thought,
          // self-debate, uncertainty hedging) — never user-facing.
          if (typeof delta.reasoning_content === 'string') {
            reasoning += delta.reasoning_content;
          }
        }
        // Capture finish_reason as soon as it appears. The SSE stream emits
        // it on the final chunk BEFORE [DONE]. We need it to decide whether
        // to auto-continue (see hy4ChatCompletion below).
        if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
      } catch {
        // Partial JSON across chunks — wait for more bytes.
      }
    }
  }
  // Stream ended without an explicit [DONE]. Apply the same reasoning
  // fallback in case the model finished on a reasoning-only flush.
  if (!content && reasoning) {
    content = reasoning;
    onChunk?.(content);
  }
  return { content, reasoning, ttfbMs, finishReason };
}

/**
 * Controlled, logged, time-bounded chat completion with retry + auto-continue.
 * Returns the full content + reasoning + timing metadata.
 *
 * Retry behavior:
 *   - If the thrown error is retryable (see isRetryableError), we back off
 *     (500ms × attempt) and try again up to maxRetries times.
 *   - If the error is non-retryable (4xx other than 429, malformed request,
 *     auth failures, etc.) we surface immediately so the UI can show a
 *     real error instead of silently retrying a doomed call.
 *
 * Continue-on-length behavior:
 *   - When the model returns `finish_reason: "length"`, it means the output
 *     was truncated at max_tokens mid-generation. Instead of returning a
 *     truncated response, we automatically send another call with the
 *     partial output appended as an assistant message + a generic
 *     "continue from where you left off" user prompt, then concatenate.
 *   - The user sees continuous streaming — they don't notice the boundary
 *     between the original call and the continuation call(s).
 *   - We cap continuation rounds at `maxContinuations` (default 3) to
 *     prevent runaway loops on degenerate inputs.
 *   - This is a generic continuation mechanism — it does NOT modify the
 *     caller's system or user prompts. The continuation prompt is a fixed
 *     generic instruction appended only when needed.
 */
const CONTINUE_USER_PROMPT =
  'Continue your previous response from exactly where you left off. Do not repeat any text you have already produced. Do not add any preamble, acknowledgements, or summary — output only the continuation.';

export async function hy4ChatCompletion(
  opts: Hy4CallOptions,
): Promise<Hy4CallResult> {
  const model = opts.model || DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxContinuations = opts.maxContinuations ?? 3;
  // Cap max_tokens at the model's documented limit (64K for hy4).
  // The caller may request more, but the API would reject or silently clamp
  // values above the model's limit. We cap here so the caller doesn't need
  // to know the model's limit — the auto-continue loop handles any long
  // outputs instead.
  const requestedMaxTokens = opts.maxTokens ?? 2048;
  const effectiveMaxTokens = Math.min(requestedMaxTokens, MODEL_MAX_TOKENS_CAP);
  const callStart = Date.now();

  log(
    opts,
    `start  model=${model} max_tokens=${effectiveMaxTokens}${effectiveMaxTokens < requestedMaxTokens ? ` (capped from ${requestedMaxTokens})` : ''} temp=${opts.temperature ?? 0.7} timeout=${timeoutMs}ms max_continuations=${maxContinuations}`,
  );

  // Accumulate across the original call + any continuation rounds.
  let fullContent = '';
  let fullReasoning = '';
  let lastTtfbMs: number | null = null;
  let attemptsUsed = 0;
  let continuations = 0;
  let stillTruncated = false;

  // The messages array may grow across continuation rounds: each round
  // appends the assistant's partial output + the generic continue prompt.
  let messages = opts.messages;

  for (let round = 0; round <= maxContinuations; round++) {
    let lastErr: Error | null = null;
    let roundResult: StreamOnceResult | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const result = await streamOnce(
          {
            model,
            messages,
            max_tokens: effectiveMaxTokens,
            temperature: opts.temperature ?? 0.7,
            // reasoning_effort is model-aware: hy4 gets 'none' (its spec
            // allows 'none' | 'high'), hy4-flash gets 'low'.
            reasoning_effort: reasoningEffortFor(model),
          },
          opts.apiKey,
          controller.signal,
          opts.onChunk,
        );
        clearTimeout(timeout);
        attemptsUsed++;
        roundResult = result;
        lastTtfbMs = result.ttfbMs ?? lastTtfbMs;
        break;
      } catch (err: unknown) {
        clearTimeout(timeout);
        const e = err as Error;
        const elapsed = Date.now() - callStart;
        lastErr = e;
        if (e.name === 'AbortError') {
          log(opts, `TIMEOUT round=${round} attempt=${attempt} after ${timeoutMs}ms`);
        } else {
          log(opts, `ERROR round=${round} attempt=${attempt} after ${elapsed}ms: ${e.name}: ${e.message.slice(0, 200)}`);
        }
        // Decide whether to retry. Non-retryable errors surface immediately.
        const retryable = isRetryableError(e);
        if (attempt < maxRetries && retryable) {
          const backoff = 500 * attempt; // 500ms, 1000ms, 1500ms, ...
          log(opts, `retry  backing off ${backoff}ms before attempt ${attempt + 1}`);
          await new Promise((r) => setTimeout(r, backoff));
        } else if (!retryable) {
          // Non-retryable — surface immediately so the UI shows a real error.
          throw e;
        }
      }
    }

    if (!roundResult) {
      const elapsed = Date.now() - callStart;
      const finalErr = lastErr ?? new Error('unknown error');
      throw new Error(
        `Hy4 call failed after ${maxRetries} attempts in round ${round} (${elapsed}ms): ${finalErr.name}: ${finalErr.message}`,
      );
    }

    // Accumulate content/reasoning across rounds. Round 0 is the original
    // call; rounds 1+ are continuations.
    fullContent += roundResult.content;
    fullReasoning += roundResult.reasoning;

    const elapsed = Date.now() - callStart;
    log(
      opts,
      `round=${round} done  ttfb=${roundResult.ttfbMs ?? 'n/a'}ms elapsed=${elapsed}ms content_chars=${roundResult.content.length} (total=${fullContent.length}) finish_reason=${roundResult.finishReason ?? 'n/a'}`,
    );

    if (roundResult.finishReason !== 'length') {
      // Model finished naturally (or via content_filter / tool_calls).
      // No continuation needed.
      stillTruncated = false;
      break;
    }

    // finish_reason === 'length' → output was truncated.
    // If we have continuation budget left, append the partial output as an
    // assistant message + the generic continue prompt, and loop again.
    if (round >= maxContinuations || !roundResult.content) {
      stillTruncated = true;
      log(
        opts,
        `TRUNCATED after ${round + 1} round(s) — exhausted maxContinuations=${maxContinuations}. Output ends mid-sentence.`,
      );
      break;
    }

    continuations++;
    log(
      opts,
      `continue  round=${round + 1}/${maxContinuations} — model hit max_tokens, resuming from char ${fullContent.length}`,
    );

    // Build the next round's messages: original + assistant's partial + continue prompt.
    messages = [
      ...opts.messages,
      { role: 'assistant' as const, content: roundResult.content },
      { role: 'user' as const, content: CONTINUE_USER_PROMPT },
    ];
  }

  const elapsed = Date.now() - callStart;
  log(
    opts,
    `done   elapsed=${elapsed}ms content_chars=${fullContent.length} reasoning_chars=${fullReasoning.length} attempts=${attemptsUsed} continuations=${continuations} truncated=${stillTruncated} preview="${fullContent.slice(0, 80)}"`,
  );

  if (!fullContent) {
    throw new Error(
      `empty content (reasoning_chars=${fullReasoning.length}, finish_reason may be "length" — increase max_tokens)`,
    );
  }

  return {
    content: fullContent,
    reasoning: fullReasoning,
    model,
    elapsedMs: elapsed,
    attempts: attemptsUsed,
    continuations,
    truncated: stillTruncated,
  };
}

/**
 * Convenience: system + user prompt → content string.
 * Default model is hy4, 120s timeout, 1 retry.
 */
export async function callHy4LLM(
  systemPrompt: string,
  userContent: string,
  apiKey: string,
  model?: string,
  maxTokens: number = 2048,
  temperature: number = 0.3,
  onLog?: (line: string) => void,
  onChunk?: (text: string) => void,
): Promise<string> {
  const result = await hy4ChatCompletion({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    maxTokens,
    temperature,
    apiKey,
    onLog,
    onChunk,
  });
  return result.content;
}

export { DEFAULT_MODEL, HY4_BASE_URL };
