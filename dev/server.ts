// Mercek's local Bun server. Serves the built editor (dist/mercek.html) and
// proxies image editing & text detection requests to Google Gemini API (@google/genai)
// using either the browser's localStorage key (x-gemini-api-key) or .env (GEMINI_API_KEY).
import { spawn } from 'node:child_process';
import * as gemini from './gemini';
// Read from disk on every request while developing; built into the program by `bun build --compile`.
import appHtml from '../dist/mercek.html' with { type: 'file' };

const PORT = Number(process.env.PORT ?? 5199);
const HOST = process.env.MERCEK_HOST ?? '127.0.0.1';
const ADDRESS = `http://127.0.0.1:${PORT}`;
const NO_FRAMING = "frame-ancestors 'self'";
const OPEN = process.env.MERCEK_OPEN !== '0';

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

/** Opens the editor in the default browser. Best effort: without a desktop it only prints the address. */
function openBrowser() {
  const [cmd, ...args] =
    process.platform === 'win32'
      ? ['cmd', '/c', 'start', '', ADDRESS]
      : process.platform === 'darwin'
        ? ['open', ADDRESS]
        : ['xdg-open', ADDRESS];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no browser launcher here */
  }
}

/** True when what answers on our port is Mercek itself. */
async function isMercek(): Promise<boolean> {
  try {
    const res = await fetch(`${ADDRESS}/dev/state`, { signal: AbortSignal.timeout(2000) });
    const j = await res.json();
    return j?.app === 'mercek' && j?.backend === 'gemini';
  } catch {
    return false;
  }
}

let server: ReturnType<typeof Bun.serve>;
try {
  server = startMain();
} catch (e: any) {
  if (e?.code !== 'EADDRINUSE') throw e;
  if (await isMercek()) {
    console.log(`Mercek is already running at ${ADDRESS}`);
    if (OPEN) openBrowser();
    process.exit(0);
  }
  console.log(`Port ${PORT} is used by another program, so Mercek cannot start. Close that program and start Mercek again.`);
  if (process.stdin.isTTY) prompt('Press Enter to close.');
  process.exit(1);
}

function startMain() {
  return Bun.serve({
    port: PORT,
    hostname: HOST,
    idleTimeout: 240,
    maxRequestBodySize: 128 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const host = req.headers.get('host') ?? '';
      if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) {
        return new Response('forbidden', { status: 403 });
      }
      if (req.method !== 'GET') {
        const origin = req.headers.get('origin');
        const site = req.headers.get('sec-fetch-site');
        if ((origin && origin !== `http://${host}`) || (site && site !== 'same-origin')) {
          return new Response('forbidden', { status: 403 });
        }
        if (!origin && !site) return new Response('forbidden', { status: 403 });
        if (path.startsWith('/api/') && !(req.headers.get('content-type') ?? '').startsWith('application/json')) {
          return new Response('forbidden', { status: 403 });
        }
      }

      const clientKey = req.headers.get('x-gemini-api-key');

      try {
        if (path === '/' || path === '/artifact') {
          const html = await Bun.file(appHtml as unknown as string).text();
          return new Response(html, {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Security-Policy': NO_FRAMING,
            },
          });
        }

        if (path === '/dev/state') {
          const info = gemini.resolveApiKey(clientKey);
          return json({ app: 'mercek', backend: 'gemini', hasKey: !!info.apiKey });
        }

        if (path === '/api/status' && req.method === 'GET') {
          const force = url.searchParams.get('verify') === '1';
          const status = await gemini.verifyApiKey(clientKey, force);
          return json(status);
        }

        if (path === '/api/edit' && req.method === 'POST') {
          const body = (await req.json()) as gemini.GeminiEditRequest;
          const result = await gemini.generateImages(clientKey, body);
          return json(result);
        }

        if (path === '/api/detect-text' && req.method === 'POST') {
          const body = (await req.json()) as { image: gemini.InlineImage };
          const text = await gemini.detectText(clientKey, body.image);
          return json({ text });
        }

        if (path === '/api/fetch-image' && req.method === 'POST') {
          const body = (await req.json()) as { url: string };
          const img = await gemini.fetchExternalImage(String(body?.url ?? ''));
          return new Response(img.bytes as BodyInit, {
            headers: { 'Content-Type': img.contentType, 'Cache-Control': 'no-store' },
          });
        }

        return new Response('not found', { status: 404 });
      } catch (e: any) {
        const message = gemini.formatGeminiError(e);
        if (path.startsWith('/api/')) {
          return json({ error: message }, 400);
        }
        console.error(e);
        return new Response(message, { status: 500 });
      }
    },
  });
}

console.log(`Mercek is running at ${ADDRESS}\nKeep this window open while you use it; close it to stop Mercek.`);
if (OPEN) openBrowser();
void server;
