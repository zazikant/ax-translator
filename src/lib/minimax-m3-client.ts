/**
 * MiniMax M3 API Client (via OpenCode Go) — streaming edition with
 * controlled, logged calls.
 *
 * Each call to callMinimaxLLM:
 *   - Streams the response (chunk-by-chunk) from minimax-m3
 *   - Has a hard per-call timeout (DEFAULT_CALL_TIMEOUT_MS)
 *   - Retries once with backoff on transient failures (429 / 5xx / network resets)
 *   - Auto-continues when finish_reason === 'length' (kept as a safety net —
 *     it chains continuation calls if a response is ever truncated)
 *   - Emits structured log lines so the pipeline can show progress:
 *       [minimax-m3] start  model=minimax-m3 max_tokens=8192 temp=0.3
 *       [minimax-m3] ttfb=523ms first_content="..."
 *       [minimax-m3] done   elapsed=1234ms content_chars=987 reasoning_chars=4321
 *       [minimax-m3] retry  attempt=2 reason="AbortError"
 *
 * Base URL: https://opencode.ai/zen/go/v1 (OpenCode Go gateway,
 * OpenAI Chat Completions compatible)
 * Default model: minimax-m3
 *
 * MiniMax M3 specifics (verified live on the gateway, 2026-12-15):
 *   - Accepts reasoning_effort 'none' | 'low' | 'high' without rejection.
 *   - Streams its chain-of-thought INLINE via delta.content, wrapped in
 *     <think>...</think> tags, and NEVER sends delta.reasoning_content —
 *     regardless of the reasoning_effort tier. stripThinkBlocks() below
 *     removes that scratchpad from what callers and the UI receive; the raw
 *     text is still used as the assistant continuation message so an
 *     auto-continue resumed mid-think stays coherent.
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

const MINIMAX_M3_BASE_URL = 'https://opencode.ai/zen/go/v1';

// Stable per-process session id for the OpenCode Go gateway's routing header.
// Edge/serverless runtimes get a fresh id per isolate — acceptable; the
// header just needs to be present, not globally unique per user.
const OPENCODE_SESSION_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `minimax-m3-${crypto.randomUUID()}`
    : `minimax-m3-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Default model: minimax-m3 (MiniMax M3 via the OpenCode Go gateway).
// Strong multilingual quality, well suited to the translation pipeline.
// The auto-continue loop in minimaxChatCompletion remains as a safety net
// for truncated responses.
const DEFAULT_MODEL = 'minimax-m3';

// Client-side cap on max_tokens — a guard so callers don't need to know the
// model's limit (value inherited from the previous transport's gateway spec;
// the gateway rejects or clamps values above the model's real limit). The
// auto-continue loop (maxContinuations=3) chains further calls if a response
// is ever truncated mid-generation.
const MODEL_MAX_TOKENS_CAP = 65_536;

// Per-call timeout: 120s. Matches google-ads-subagent-vercel/lib/models.ts.
// minimax-m3 TTFB on the OpenCode gateway is typically a few seconds; 120s is
// the client-side ceiling. On Hobby Vercel the function is killed at 30s
// first, so the effective budget stays 30s. On Pro (300s Edge cap) this
// gives the model comfortable room.
//
// 1 retry with 500ms backoff. Pipeline-level retry (in page.tsx for
// chunked mode) handles additional attempts.
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 1;

// minimax-m3 exposes NO separate reasoning channel (reasoning_content is
// never sent — verified live); its chain-of-thought arrives INLINE in
// content inside <think>...</think> tags and is stripped below. 'none'
// keeps translation calls fast; the reasoning that still happens streams
// through the think filter, never to the user — only finished `content`.
const DEFAULT_REASONING_EFFORT = 'low' as const;

// Model-aware effort: minimax-m3 accepts all three tiers (verified live) and
// gets 'none' for fast calls; other models keep the fast 'low' default.
function reasoningEffortFor(model: string): string {
  return model === 'minimax-m3' ? 'none' : DEFAULT_REASONING_EFFORT;
}

export interface MiniMaxChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface MiniMaxCallOptions {
  model?: string;
  messages: MiniMaxChatMessage[];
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

export interface MiniMaxCallResult {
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
 * Unchanged from the previous NVIDIA transport so MiniMax M3 calls recover
 * from the same transient failure modes.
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

function log(opts: MiniMaxCallOptions, msg: string) {
    const line = `[minimax-m3] ${msg}`;
  console.log(line);
  opts.onLog?.(line);
}

interface StreamOnceResult {
  /** Think-free content — what callers and the UI see. */
  content: string;
  /** RAW gateway content including <think> blocks — used as the assistant
   *  continuation message so an auto-continue resumed mid-think stays coherent. */
  rawContent: string;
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

// ─── Inline think-tag stripping (minimax-m3) ────────────────────────────────
// Verified live on the OpenCode Go gateway (2026-12-15): minimax-m3 streams
// its chain-of-thought INLINE via delta.content, wrapped in <think>...</think>
// tags — regardless of reasoning_effort — and never sends reasoning_content.
// Complete blocks are removed; while a block is still open, everything from
// its <think> marker onward is withheld; a trailing partial marker
// (e.g. "<thi", split across chunk boundaries) is held back until complete.
function stripThinkBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/, '');
}

// Length of the think-free prefix that is SAFE to stream right now —
// open blocks and partial trailing markers are withheld until resolved.
function visiblePrefixLen(raw: string): number {
  let end = raw.length;
  const tailStart = Math.max(0, raw.length - 7);
  const ltIdx = raw.lastIndexOf('<', raw.length - 1);
  if (ltIdx >= tailStart) {
    const frag = raw.slice(ltIdx);
    if (frag.length < 7 && '<think>'.startsWith(frag)) end = ltIdx;
  }
  return stripThinkBlocks(raw.slice(0, end)).length;
}

/**
 * Internal: stream + accumulate a single chat completion attempt.
 * Throws on timeout or HTTP error. The thrown error carries `.status`
 * so the caller's retry loop can decide retryability via isRetryableError.
 * Live onChunk events carry think-free text only; the returned `content`
 * is think-free while `rawContent` keeps the raw gateway text.
 */
async function streamOnce(
  body: Record<string, unknown>,
  apiKey: string,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
): Promise<StreamOnceResult> {
  const callStart = Date.now();
  const response = await fetch(`${MINIMAX_M3_BASE_URL}/chat/completions`, {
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
      `MiniMax M3 API error via OpenCode gateway (${response.status}): ${errText.slice(0, 300)}`,
    );
    err.status = response.status;
    throw err;
  }
  if (!response.body) {
    throw new Error('MiniMax M3 API returned no response body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // RAW gateway content — includes <think> blocks; used for continuation.
  let content = '';
  // How many chars of the think-free text have already been streamed out.
  let emittedLen = 0;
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
        // Reasoning models may occasionally spend their entire token budget
        // on the reasoning channel when max_tokens is too small. Fall back
        // to reasoning so the user still sees a result instead of an empty
        // string. (minimax-m3 never sends reasoning_content — verified live
        // — so this is a safety net for gateway/model changes.) The real
        // fix is a large enough max_tokens (handled by calculateMaxTokens
        // in translation-pipeline.ts).
        if (!content && reasoning) {
          content = reasoning;
          onChunk?.(stripThinkBlocks(content));
        }
        return {
          content: stripThinkBlocks(content),
          rawContent: content,
          reasoning,
          ttfbMs,
          finishReason,
        };
      }
      try {
        const json = JSON.parse(data);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta) {
          if (typeof delta.content === 'string' && delta.content) {
            content += delta.content;
            // Stream only think-free text: emit the newly-safe portion of
            // the stripped string (open blocks + partial markers withheld).
            const safeLen = visiblePrefixLen(content);
            if (safeLen > emittedLen) {
              onChunk?.(stripThinkBlocks(content).slice(emittedLen, safeLen));
              emittedLen = safeLen;
            }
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
        // to auto-continue (see minimaxChatCompletion below).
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
    onChunk?.(stripThinkBlocks(content));
  }
  return {
    content: stripThinkBlocks(content),
    rawContent: content,
    reasoning,
    ttfbMs,
    finishReason,
  };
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

export async function minimaxChatCompletion(
  opts: MiniMaxCallOptions,
): Promise<MiniMaxCallResult> {
  const model = opts.model || DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxContinuations = opts.maxContinuations ?? 3;
  // Cap max_tokens at a client-side guard (see MODEL_MAX_TOKENS_CAP above).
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
            // reasoning_effort is model-aware: minimax-m3 gets 'none' (it
            // accepts all three tiers — verified live), other models get
            // the fast 'low' default.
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
        `MiniMax M3 call failed after ${maxRetries} attempts in round ${round} (${elapsed}ms): ${finalErr.name}: ${finalErr.message}`,
      );
    }

    // Accumulate content/reasoning across rounds. Round 0 is the original
    // call; rounds 1+ are continuations. content is think-free
    // (user-facing); rawContent keeps <think> blocks for continuation.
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

    // Build the next round's messages: original + assistant's partial +
    // continue prompt. The assistant partial is the RAW text (think blocks
    // included) so the model resumes coherently even if cut mid-think.
    messages = [
      ...opts.messages,
      { role: 'assistant' as const, content: roundResult.rawContent },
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
 * Default model is minimax-m3, 120s timeout, 1 retry.
 */
export async function callMinimaxLLM(
  systemPrompt: string,
  userContent: string,
  apiKey: string,
  model?: string,
  maxTokens: number = 2048,
  temperature: number = 0.3,
  onLog?: (line: string) => void,
  onChunk?: (text: string) => void,
): Promise<string> {
  const result = await minimaxChatCompletion({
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

export { DEFAULT_MODEL, MINIMAX_M3_BASE_URL };
