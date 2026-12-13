// Browser client for Mercek's Gemini API server endpoints and localStorage API key management.
import { signal } from '@preact/signals';
import { blobBytes, blobToCanvas, canvasToBlob, type Canvas } from '../img/canvas';

export const API_KEY_STORAGE = 'mercek.geminiApiKey';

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

export interface ConnectionState {
  state: 'loading' | 'connected' | 'disconnected';
  source: 'browser' | 'env' | 'none';
  hasEnvKey: boolean;
  error?: string;
}

function readStoredKey(): string {
  try {
    return (localStorage.getItem(API_KEY_STORAGE) ?? '').trim();
  } catch {
    return '';
  }
}

export const storedApiKey = signal<string>(readStoredKey());

export const connection = signal<ConnectionState>({
  state: 'loading',
  source: 'none',
  hasEnvKey: false,
});

export function getStoredApiKey(): string {
  return storedApiKey.value;
}

export async function setStoredApiKey(key: string): Promise<ConnectionState> {
  const clean = key.trim();
  storedApiKey.value = clean;
  try {
    if (clean) localStorage.setItem(API_KEY_STORAGE, clean);
    else localStorage.removeItem(API_KEY_STORAGE);
  } catch {
    /* localStorage unavailable */
  }
  return checkConnection(true);
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const key = storedApiKey.peek();
  if (key) headers['x-gemini-api-key'] = key;
  return headers;
}

let checkSeq = 0;

export async function checkConnection(force = false): Promise<ConnectionState> {
  const seq = ++checkSeq;
  connection.value = { ...connection.value, state: 'loading', error: undefined };
  try {
    const res = await fetch(`/api/status${force ? '?verify=1' : ''}`, {
      method: 'GET',
      headers: authHeaders(),
    });
    const data = await res.json();
    const next: ConnectionState = {
      state: data?.connected ? 'connected' : 'disconnected',
      source: data?.source ?? 'none',
      hasEnvKey: !!data?.hasEnvKey,
      error: data?.connected ? undefined : String(data?.error ?? 'Bağlantı kurulamadı.'),
    };
    if (seq === checkSeq) connection.value = next;
    return next;
  } catch (e: any) {
    const next: ConnectionState = {
      state: 'disconnected',
      source: 'none',
      hasEnvKey: false,
      error: e?.message ?? 'Sunucuya ulaşılamadı.',
    };
    if (seq === checkSeq) connection.value = next;
    return next;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function blobToInline(blob: Blob): Promise<InlineImage> {
  const bytes = await blobBytes(blob);
  return {
    mimeType: blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png',
    data: bytesToBase64(bytes),
  };
}

export async function canvasToInline(c: Canvas, type: 'image/png' | 'image/jpeg' | 'image/webp' = 'image/png', quality?: number): Promise<InlineImage> {
  const blob = await canvasToBlob(c, type, quality);
  return blobToInline(blob);
}

export function inlineToBlob(img: InlineImage): Blob {
  const bytes = base64ToBytes(img.data);
  return new Blob([bytes as BlobPart], { type: img.mimeType || 'image/png' });
}

export async function inlineToCanvas(img: InlineImage, maxSide = Infinity): Promise<{ canvas: Canvas; fullW: number; fullH: number }> {
  return blobToCanvas(inlineToBlob(img), maxSide);
}

export async function requestImageEdit(req: GeminiEditRequest, signal?: AbortSignal): Promise<{ images: InlineImage[]; errors: string[] }> {
  const res = await fetch('/api/edit', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(req),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(String(data?.error ?? `Gemini API hatası (HTTP ${res.status}).`));
  }
  if (!Array.isArray(data?.images) || !data.images.length) {
    throw new Error('Gemini API görsel döndürmedi.');
  }
  return { images: data.images, errors: Array.isArray(data.errors) ? data.errors : [] };
}

export async function requestTextDetection(image: InlineImage, signal?: AbortSignal): Promise<string> {
  const res = await fetch('/api/detect-text', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ image }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(String(data?.error ?? `Metin algılama hatası (HTTP ${res.status}).`));
  }
  return String(data?.text ?? '[]');
}

export const okUrl = (u: unknown): u is string => typeof u === 'string' && u.startsWith('https://');

export async function downloadRemoteImage(
  url: string,
  maxSide: number,
  onProgress?: (text: string) => void,
): Promise<{ canvas: Canvas; fullW: number; fullH: number }> {
  if (!okUrl(url)) throw new Error('Yalnızca https adresleri açılabilir.');
  onProgress?.('Görsel getiriliyor');
  try {
    const direct = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (direct.ok) {
      return await blobToCanvas(await direct.blob(), maxSide);
    }
  } catch {
    /* fall back to server proxy */
  }
  const res = await fetch('/api/fetch-image', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(String(err?.error ?? `Görsel indirilemedi (HTTP ${res.status}).`));
  }
  return blobToCanvas(await res.blob(), maxSide);
}
