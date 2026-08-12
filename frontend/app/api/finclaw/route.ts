import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const backendUrl = process.env.FINCLAW_API_URL ?? 'http://localhost:3001';

    const res = await fetch(`${backendUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      return new NextResponse(`Backend error: ${res.statusText}`, { status: res.status });
    }

    return new NextResponse(res.body, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[FinClaw proxy]', msg);
    return new NextResponse(`Proxy error: ${msg}`, { status: 500 });
  }
}
