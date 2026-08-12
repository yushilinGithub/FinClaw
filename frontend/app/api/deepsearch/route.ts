import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const backendUrl = process.env.DEEPSEARCH_API_URL ?? 'http://localhost:9091';

    const res = await fetch(`${backendUrl}/api/research`, {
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
    console.error('[deepsearch proxy]', msg);
    return new NextResponse(`Proxy error: ${msg}`, { status: 500 });
  }
}
