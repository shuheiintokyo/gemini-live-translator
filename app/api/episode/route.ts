import handler from '../../../lib/episode.mjs';

export const runtime = 'nodejs';
export const maxDuration = 60;

// The episode-link helper was written for Vercel's (req, res) functions; this hands it a
// small stand-in for "res" and turns what it writes into a normal response
export async function GET(request: Request) {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    let status = 200;
    const headers = new Headers();
    let body: BodyInit | null = null;
    const res = {
        status(code: number) { status = code; return res; },
        setHeader(name: string, value: string) { headers.set(name, value); return res; },
        json(data: unknown) { headers.set('Content-Type', 'application/json; charset=utf-8'); body = JSON.stringify(data); return res; },
        send(data: Buffer | Uint8Array | string) { body = typeof data === 'string' ? data : new Uint8Array(data); return res; }
    };
    await handler({ query }, res);
    return new Response(body, { status, headers });
}
