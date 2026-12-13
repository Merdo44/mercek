// Server-side Google Gemini API (Nano Banana / Nano Banana Pro) integration using @google/genai.
import { GoogleGenAI } from '@google/genai';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface InlineImage {
  mimeType: string;
  data: string;
}

export interface GeminiEditRequest {
  model: string;
  prompt: string;
  images: InlineImage[];
  hasMask?: boolean;
  count?: number;
  aspectRatio?: string | null;
  resolution?: string;
}

export interface KeyInfo {
  apiKey: string;
  source: 'browser' | 'env' | 'none';
  hasEnvKey: boolean;
}

export interface StatusResponse {
  connected: boolean;
  source: 'browser' | 'env' | 'none';
  hasEnvKey: boolean;
  error?: string;
}

function readDotEnvKey(): string {
  const fromProcess = process.env.GEMINI_API_KEY?.trim();
  if (fromProcess) return fromProcess;
  try {
    const envPath = join(process.cwd(), '.env');
    if (!existsSync(envPath)) return '';
    const text = readFileSync(envPath, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let val = m[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      if (val) return val;
    }
  } catch {
    /* ignore .env read errors */
  }
  return '';
}

export function resolveApiKey(clientKey?: string | null): KeyInfo {
  const envKey = readDotEnvKey();
  const browserKey = (clientKey ?? '').trim();
  if (browserKey) return { apiKey: browserKey, source: 'browser', hasEnvKey: !!envKey };
  if (envKey) return { apiKey: envKey, source: 'env', hasEnvKey: true };
  return { apiKey: '', source: 'none', hasEnvKey: false };
}

const VALID_MODELS = new Set([
  'gemini-2.5-flash-image',
  'gemini-3-pro-image-preview',
  'gemini-3-pro-image',
  'gemini-3.1-flash-image',
  'gemini-nano-banana-3',
]);
const SIZED_MODELS = new Set([
  'gemini-3-pro-image-preview',
  'gemini-3-pro-image',
  'gemini-3.1-flash-image',
  'gemini-nano-banana-3',
]);
const DEFAULT_MODEL = 'gemini-2.5-flash-image';

function isVertexExpressKey(apiKey: string): boolean {
  return apiKey.startsWith('AQ.');
}

function createClient(apiKey: string): GoogleGenAI {
  if (isVertexExpressKey(apiKey)) {
    return new GoogleGenAI({ vertexai: true, apiKey });
  }
  return new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
}
const VALID_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
const SIZE_MAP: Record<string, string> = { '1k': '1K', '2k': '2K', '4k': '4K' };

const verifiedCache = new Map<string, { ok: boolean; at: number; error?: string }>();
const CACHE_TTL_MS = 5 * 60 * 1000;

export function formatGeminiError(e: any): string {
  const msg = String(e?.message ?? e ?? '').trim();
  if (/API_KEY_INVALID|API key not valid|invalid api key/i.test(msg)) {
    return 'Geçersiz API anahtarı. Lütfen AIza... veya AQ.... ile başlayan anahtarını kontrol et.';
  }
  const enableMatch = /https:\/\/console\.developers\.google\.com\/apis\/api\/aiplatform\.googleapis\.com\/overview\?project=\d+/.exec(msg);
  if (enableMatch || /aiplatform\.googleapis\.com.*disabled|has not been used in project/i.test(msg)) {
    return `Vertex AI API projende henüz etkinleştirilmemiş. Şu adresi açıp "Enable / Etkinleştir" butonuna tıkla ve 1 dakika sonra tekrar dene: ${enableMatch ? enableMatch[0] : 'https://console.cloud.google.com/apis/library/aiplatform.googleapis.com'}`;
  }
  if (/free_tier.*limit:\s*0|FreeTier.*limit:\s*0/is.test(msg)) {
    return 'Google AI Studio Ücretsiz Katman (Free Tier) API anahtarlarında Nano Banana görsel üretim kotası kapalıdır (limit: 0). API ile görsel düzenlemek için Google AI Studio -> API Keys sayfasında projeye faturalandırma (Set up Billing) tanımlamalısın.';
  }
  if (/BILLING_DISABLED|requires billing to be enabled/i.test(msg)) {
    return 'Google bu API anahtarıyla görsel üretimi için projede Faturalandırma (Billing / $300 Ücretsiz Deneme) açılmasını zorunlu tutuyor.';
  }
  if (/PERMISSION_DENIED|403/i.test(msg)) {
    return 'Gemini API erişim izni reddedildi. API anahtarının yetkilerini veya bölge desteğini kontrol et.';
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(msg)) {
    return 'Gemini API kota veya istek sınırına ulaşıldı. Plan/faturalandırma durumunu kontrol et veya biraz bekleyip tekrar dene.';
  }
  if (/NOT_FOUND|404/i.test(msg)) {
    return 'Seçilen Gemini modeli bulunamadı veya bu API anahtarıyla kullanılamıyor.';
  }
  if (/SAFETY|PROHIBITED|BLOCKLIST/i.test(msg)) {
    return 'İstek güvenlik filtresine takıldı.';
  }
  return msg.slice(0, 320) || 'Gemini API isteği başarısız oldu.';
}

export async function verifyApiKey(clientKey?: string | null, force = false): Promise<StatusResponse> {
  const { apiKey, source, hasEnvKey } = resolveApiKey(clientKey);
  if (!apiKey) {
    return { connected: false, source: 'none', hasEnvKey, error: 'Gemini API anahtarı girilmedi.' };
  }
  if (apiKey.length < 16 || /\s/.test(apiKey)) {
    return { connected: false, source, hasEnvKey, error: 'Geçersiz Gemini API anahtarı biçimi.' };
  }
  const hit = !force ? verifiedCache.get(apiKey) : undefined;
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { connected: hit.ok, source, hasEnvKey, error: hit.error };
  }
  try {
    const ai = createClient(apiKey);
    if (isVertexExpressKey(apiKey)) {
      await ai.models.countTokens({ model: 'gemini-2.5-flash', contents: 'ok' });
    } else {
      await ai.models.get({ model: DEFAULT_MODEL });
    }
    verifiedCache.set(apiKey, { ok: true, at: Date.now() });
    return { connected: true, source, hasEnvKey };
  } catch (e: any) {
    const error = formatGeminiError(e);
    verifiedCache.set(apiKey, { ok: false, at: Date.now(), error });
    return { connected: false, source, hasEnvKey, error };
  }
}

function buildPrompt(req: GeminiEditRequest): string {
  if (req.hasMask && req.images.length >= 2) {
    return (
      'Image 1 is the source photo to edit. ' +
      'Image 2 is the binary black-and-white edit mask aligned pixel-for-pixel with Image 1: ' +
      'WHITE pixels mark the exact region to modify, and BLACK pixels mark the region that must remain unchanged. ' +
      'Generate and return the complete edited version of Image 1 with the exact same framing and composition, ' +
      'applying the requested edit ONLY inside the white masked region. Do NOT draw any mask overlay or border in the output. ' +
      `Edit instructions: ${req.prompt}`
    );
  }
  return req.prompt;
}

async function generateSingleImage(ai: GoogleGenAI, model: string, parts: any[], config: Record<string, any>): Promise<InlineImage> {
  const res = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config,
  });
  const candidate = res.candidates?.[0];
  const outParts = candidate?.content?.parts ?? [];
  for (const part of outParts) {
    if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('image/')) {
      return {
        mimeType: part.inlineData.mimeType,
        data: part.inlineData.data,
      };
    }
  }
  const reason = String(candidate?.finishReason ?? '');
  if (/SAFETY|PROHIBITED|BLOCKLIST|RECITATION/i.test(reason)) {
    throw new Error('Görsel üretimi içerik güvenlik filtresine takıldı.');
  }
  const textNotes = outParts
    .map((p) => p.text ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (textNotes) {
    throw new Error(`Model görsel yerine metin döndürdü: ${textNotes.slice(0, 220)}`);
  }
  throw new Error('Gemini API yanıtında görsel bulunamadı.');
}

export async function generateImages(clientKey: string | null | undefined, req: GeminiEditRequest): Promise<{ images: InlineImage[]; errors: string[] }> {
  const { apiKey } = resolveApiKey(clientKey);
  if (!apiKey) {
    throw new Error('Gemini API anahtarı girilmedi. Sağ üstteki ayarlar menüsünden veya .env dosyasından GEMINI_API_KEY tanımla.');
  }
  const model = VALID_MODELS.has(req.model) ? req.model : DEFAULT_MODEL;
  const count = Math.min(4, Math.max(1, Math.round(Number(req.count) || 1)));
  if (!req.prompt?.trim()) throw new Error('Düzenleme komutu (prompt) boş olamaz.');

  const parts: any[] = [];
  for (const img of req.images ?? []) {
    if (!img?.data || !img?.mimeType?.startsWith('image/')) continue;
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  }
  parts.push({ text: buildPrompt(req) });

  const imageConfig: Record<string, string> = {};
  if (req.aspectRatio && VALID_RATIOS.has(req.aspectRatio)) {
    imageConfig.aspectRatio = req.aspectRatio;
  }
  if (SIZED_MODELS.has(model) && req.resolution) {
    const mappedSize = SIZE_MAP[req.resolution.toLowerCase()];
    if (mappedSize) imageConfig.imageSize = mappedSize;
  }

  const config: Record<string, any> = {
    responseModalities: ['TEXT', 'IMAGE'],
  };
  if (Object.keys(imageConfig).length > 0) {
    config.imageConfig = imageConfig;
  }

  const ai = createClient(apiKey);
  const settled = await Promise.allSettled(Array.from({ length: count }, () => generateSingleImage(ai, model, parts, config)));
  const images: InlineImage[] = [];
  const errors: string[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') images.push(s.value);
    else errors.push(formatGeminiError(s.reason));
  }
  if (!images.length) {
    throw new Error(errors[0] ?? 'Görsel üretilemedi.');
  }
  return { images, errors };
}

export async function detectText(clientKey: string | null | undefined, image: InlineImage): Promise<string> {
  const { apiKey } = resolveApiKey(clientKey);
  if (!apiKey) {
    throw new Error('Gemini API anahtarı girilmedi.');
  }
  if (!image?.data || !image?.mimeType?.startsWith('image/')) {
    throw new Error('Geçersiz görsel verisi.');
  }
  const ai = createClient(apiKey);
  const prompt =
    'Find every piece of visible text in this image. Answer with only a JSON array, no prose. ' +
    'Each item: {"text": exact text as written including Turkish letters, "x": left, "y": top, "w": width, "h": height (all as fractions 0..1 of the image), "color": text colour as #rrggbb}. ' +
    'Group words that form one line. Return [] if there is no text.';
  const res = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: image.mimeType, data: image.data } }, { text: prompt }],
      },
    ],
  });
  return res.text ?? '[]';
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

export async function fetchExternalImage(rawUrl: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Geçerli bir görsel adresi gir.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Yalnızca https adresleri açılabilir.');
  if (isPrivateHost(parsed.hostname)) throw new Error('Yerel ağ adreslerine erişilemez.');
  const res = await fetch(parsed.href, {
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Görsel indirilemedi (HTTP ${res.status}).`);
  const finalHost = new URL(res.url).hostname;
  if (isPrivateHost(finalHost)) throw new Error('Yerel ağ adreslerine erişilemez.');
  const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') {
    throw new Error('Bu adres bir görsel dosyası değil.');
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 30 * 1024 * 1024) throw new Error('Görsel çok büyük (en fazla 30 MB).');
  return { bytes: new Uint8Array(buf), contentType: ct.startsWith('image/') ? ct : 'image/jpeg' };
}
