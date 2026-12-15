import { NextResponse } from 'next/server';

/**
 * Debug endpoint to verify MiniMax M3 (via OpenCode Go gateway) connectivity from
 * inside Vercel. Hits the /models endpoint (cheap, no token cost) and reports timings.
 *
 * Usage: GET /api/debug
 */
export const maxDuration = 30;
export const dynamic = 'force-dynamic';

// Session id required by the OpenCode Go gateway for chat completions
// (requests without it fail with MissingSessionID). Stable per isolate.
const OPENCODE_SESSION_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `debug-${crypto.randomUUID()}`
    : `debug-${Date.now()}`;

export async function GET(request: Request) {
  const t0 = Date.now();
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode') || 'full';

  // Smoke test: return immediately, no external calls.
  // Use /api/debug?mode=ping to verify the route + runtime is healthy.
  if (mode === 'ping') {
    return NextResponse.json({
      ok: true,
      mode: 'ping',
      msg: 'route alive, no external calls made',
      totalMs: Date.now() - t0,
      region: process.env.VERCEL_REGION || 'unknown',
      vercelEnv: process.env.VERCEL_ENV || 'unknown',
      hasKey: !!process.env.OPENCODE_API_KEY,
      keyPrefix: process.env.OPENCODE_API_KEY
        ? process.env.OPENCODE_API_KEY.slice(0, 10) + '...'
        : '(none)',
    });
  }

  // Smoke test: hit a non-provider external API to verify outbound HTTPS works.
  // Use /api/debug?mode=external to test general outbound connectivity.
  if (mode === 'external') {
    try {
      const r = await fetch('https://httpbin.org/get', { method: 'GET' });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'external',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 300),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'external',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  const apiKey = process.env.OPENCODE_API_KEY;

  // Test other candidate models for translation quality.
  if (mode === 'chat-minimax-m3') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 32,
          temperature: 0,
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-minimax-m3',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-minimax-m3',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  if (mode === 'chat-minimax-m3-pong') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 32,
          temperature: 0,
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-minimax-m3-pong',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-minimax-m3-pong',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  if (mode === 'chat-glm') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'glm-5.3-flash',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 32,
          temperature: 0,
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-glm',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-glm',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test the 'low' reasoning_effort tier for effort coverage.
  // minimax-m3 has no separate flash variant on this gateway (verified via
  // the gateway probe), so family coverage now means effort-tier coverage:
  // if the default 'none' calls work but 'low' doesn't, the issue is
  // specific to that tier (rate-limit, reasoning path, etc).
  if (mode === 'chat-minimax-m3-low') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 32,
          temperature: 0,
          reasoning_effort: 'low',
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-minimax-m3-low',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-minimax-m3-low',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test minimax-m3 with larger max_tokens (so content is non-null).
  if (mode === 'chat-minimax-m3-big') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 1024,
          temperature: 0,
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-minimax-m3-big',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-minimax-m3-big',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test minimax-m3 — the production default.
  // Sends reasoning_effort:'none' (minimax-m3 accepts 'none' | 'low' | 'high'
  // — verified live) and reads back the full body so we can verify the model
  // is responding correctly.
  if (mode === 'chat-minimax-m3-no-effort') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 1024,
          temperature: 0,
          reasoning_effort: 'none',
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-minimax-m3-no-effort',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 600),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-minimax-m3-no-effort',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test ONLY the cheap /v1/models GET. If this hangs, the issue is
  // network-level (DNS / TCP / TLS) between Vercel and the OpenCode gateway.
  if (mode === 'models') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/models', {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'models',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 300),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'models',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test ONLY a tiny chat completion, no streaming.
  if (mode === 'chat-nostream') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 16,
          temperature: 0,
          stream: false,
        }),
      });
      const body = await r.text();
      return NextResponse.json({
        ok: r.ok,
        mode: 'chat-nostream',
        status: r.status,
        ms: Date.now() - t0,
        bodyPreview: body.slice(0, 400),
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-nostream',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }

  // Test ONLY a tiny chat completion, WITH streaming.
  if (mode === 'chat-stream') {
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: 'no key' }, { status: 500 });
    }
    try {
      const r = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': OPENCODE_SESSION_ID,
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          messages: [{ role: 'user', content: 'Reply with: pong' }],
          max_tokens: 16,
          temperature: 0,
          stream: true,
        }),
      });
      if (!r.ok) {
        const body = await r.text();
        return NextResponse.json({
          ok: false,
          mode: 'chat-stream',
          status: r.status,
          ms: Date.now() - t0,
          bodyPreview: body.slice(0, 400),
        });
      }
      // Drain the stream
      const reader = r.body!.getReader();
      let chunks = 0;
      let bytes = 0;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks++;
        bytes += value?.length || 0;
      }
      return NextResponse.json({
        ok: true,
        mode: 'chat-stream',
        status: r.status,
        ms: Date.now() - t0,
        chunks,
        bytes,
      });
    } catch (e) {
      return NextResponse.json({
        ok: false,
        mode: 'chat-stream',
        error: `${(e as Error).name}: ${(e as Error).message}`,
        ms: Date.now() - t0,
      });
    }
  }


  if (!apiKey) {
    return NextResponse.json(
      {
        ok: false,
        error: 'OPENCODE_API_KEY env var is NOT set on this Vercel deployment.',
        hint: 'Go to Vercel → Project Settings → Environment Variables → add OPENCODE_API_KEY=oc_sk_...',
        elapsedMs: Date.now() - t0,
      },
      { status: 500 },
    );
  }

  // 1) Cheap /models call to verify network path + auth
  let modelsOk = false;
  let modelsStatus = 0;
  let modelsBody = '';
  let modelsMs = 0;
  try {
    const mStart = Date.now();
    const res = await fetch('https://opencode.ai/zen/go/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    modelsStatus = res.status;
    modelsBody = (await res.text()).slice(0, 500);
    modelsMs = Date.now() - mStart;
    modelsOk = res.ok;
  } catch (e) {
    modelsBody = `${(e as Error).name}: ${(e as Error).message}`;
  }

  // 2) Tiny chat completion to verify the actual endpoint works (streaming).
  //    Uses minimax-m3 — the production default —
  //    with reasoning_effort:'none' (minimax-m3 accepts 'none' | 'low' |
  //    'high' — verified live). Note the model streams its reasoning INLINE
  //    via <think>...</think> tags in content; this drain test only counts
  //    bytes, so that doesn't matter here.
  //    This is the smallest possible real call that exercises the same code
  //    path the translate endpoints hit.
  let chatOk = false;
  let chatStatus = 0;
  let chatBody = '';
  let chatMs = 0;
  try {
    const cStart = Date.now();
    const res = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        // Required by the Go gateway (MissingSessionID otherwise).
        'x-opencode-session': OPENCODE_SESSION_ID,
      },
      body: JSON.stringify({
        model: 'minimax-m3',
        messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
        max_tokens: 16,
        temperature: 0,
        reasoning_effort: 'none',
        stream: true,
      }),
    });
    chatStatus = res.status;
    chatMs = Date.now() - cStart;
    if (res.ok && res.body) {
      const reader = res.body.getReader();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
      chatOk = true;
      chatBody = '(stream drained ok)';
    } else {
      chatBody = (await res.text()).slice(0, 500);
    }
  } catch (e) {
    chatBody = `${(e as Error).name}: ${(e as Error).message}`;
  }

  return NextResponse.json({
    ok: modelsOk && chatOk,
    keyPrefix: apiKey.slice(0, 10) + '...',
    models: { ok: modelsOk, status: modelsStatus, ms: modelsMs, body: modelsBody },
    chat: { ok: chatOk, status: chatStatus, ms: chatMs, body: chatBody },
    totalMs: Date.now() - t0,
    region: process.env.VERCEL_REGION || 'unknown',
    vercelEnv: process.env.VERCEL_ENV || 'unknown',
  });
}
