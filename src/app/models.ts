// Google Gemini image generation and editing models (Nano Banana & Nano Banana Pro).
import { computed, signal } from '@preact/signals';
import { locked } from './store';

export type Format = 'png' | 'jpg' | 'webp';

export interface ImageModel {
  id: string;
  name: string;
  /** Output sizes the model offers, smallest first. */
  resolutions: string[];
  /** Supported aspect ratios ('auto' follows the input image). */
  ratios: string[];
  /** How many images one request may carry, the photo included. */
  maxImages: number;
  /** Masked edits: the colour that marks the area to change, and the image limit when a mask is sent. */
  mask?: { edits: 'white' | 'black'; maxImages?: number };
  /** Supports foreground extraction / transparent cutout workflows. */
  transparent: boolean;
  /** Output formats supported when exporting. */
  formats: Partial<Record<Format, string>>;
  /** Supports extended thinking on complex edits. */
  thinking: boolean;
}

const GEMINI_RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '4:5', '5:4', '9:16', '16:9', '21:9'];

export const IMAGE_MODELS: ImageModel[] = [
  {
    id: 'gemini-2.5-flash-image',
    name: 'Nano Banana (2.5 Flash)',
    resolutions: ['1k'],
    ratios: GEMINI_RATIOS,
    maxImages: 14,
    mask: { edits: 'white', maxImages: 14 },
    transparent: true,
    formats: { png: 'png', jpg: 'jpg', webp: 'webp' },
    thinking: false,
  },
  {
    id: 'gemini-3-pro-image-preview',
    name: 'Nano Banana Pro (3 Pro)',
    resolutions: ['1k', '2k', '4k'],
    ratios: GEMINI_RATIOS,
    maxImages: 14,
    mask: { edits: 'white', maxImages: 14 },
    transparent: true,
    formats: { png: 'png', jpg: 'jpg', webp: 'webp' },
    thinking: true,
  },
  {
    id: 'gemini-3.1-flash-image',
    name: 'Nano Banana 2 (3.1 Flash)',
    resolutions: ['1k', '2k', '4k'],
    ratios: GEMINI_RATIOS,
    maxImages: 14,
    mask: { edits: 'white', maxImages: 14 },
    transparent: true,
    formats: { png: 'png', jpg: 'jpg', webp: 'webp' },
    thinking: true,
  },
  {
    id: 'gemini-nano-banana-3',
    name: 'Nano Banana 3',
    resolutions: ['1k', '2k', '4k'],
    ratios: GEMINI_RATIOS,
    maxImages: 14,
    mask: { edits: 'white', maxImages: 14 },
    transparent: true,
    formats: { png: 'png', jpg: 'jpg', webp: 'webp' },
    thinking: true,
  },
];

function saved<T extends { id: string }>(key: string, list: T[]): string {
  try {
    const v = localStorage.getItem(key);
    if (v && list.some((m) => m.id === v)) return v;
  } catch {
    /* localStorage unavailable */
  }
  return list[0].id;
}

function keep(key: string, id: string) {
  try {
    localStorage.setItem(key, id);
  } catch {
    /* ignore */
  }
}

const imageId = signal(saved('mercek.imageModel', IMAGE_MODELS));

export const imageModel = computed(() => IMAGE_MODELS.find((m) => m.id === imageId.value) ?? IMAGE_MODELS[0]);

export function setImageModel(id: string) {
  if (locked.value || !IMAGE_MODELS.some((m) => m.id === id)) return;
  imageId.value = id;
  keep('mercek.imageModel', id);
}

const SIZES = ['1k', '2k', '4k'];

/** The size that is sent for a wanted one: the same if the model has it, otherwise the next larger, otherwise its largest. */
export function fitResolution(want: string, m: ImageModel = imageModel.value): string {
  if (m.resolutions.includes(want)) return want;
  const i = SIZES.indexOf(want);
  return m.resolutions.find((r) => SIZES.indexOf(r) > i) ?? m.resolutions[m.resolutions.length - 1];
}

export interface ImageAsk {
  resolution: string;
  ratio?: string | null;
  format?: Format;
  transparent?: boolean;
  thinking?: string;
}

export function imageParams(o: ImageAsk, m: ImageModel = imageModel.value): Record<string, unknown> {
  const p: Record<string, unknown> = {
    model: m.id,
    resolution: fitResolution(o.resolution, m),
    aspect_ratio: o.ratio && m.ratios.includes(o.ratio) ? o.ratio : 'auto',
  };
  const format = m.formats[o.format ?? 'png'];
  if (format) p.output_format = format;
  if (o.transparent && m.transparent) p.background = 'transparent';
  if (o.thinking && m.thinking) p.thinking_level = o.thinking;
  return p;
}

const oneOf = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} ya da ${names[names.length - 1]}` : names[0]);

/** Why the chosen image model cannot do something, in words for the user. Empty when it can. */
export function missing(need: 'mask' | 'transparent', m: ImageModel = imageModel.value): string {
  const can = (x: ImageModel) => (need === 'mask' ? !!x.mask : x.transparent);
  if (can(m)) return '';
  const others = oneOf(IMAGE_MODELS.filter(can).map((x) => x.name));
  return need === 'mask' ? `${m.name} seçili alanı düzenleyemiyor. ${others} seç.` : `${m.name} şeffaf arka plan üretemiyor. ${others} seç.`;
}

/** How many reference images fit next to the photo: `taken` is what the request already carries. */
export function refRoom(masked: boolean, taken = 1, m: ImageModel = imageModel.value): number {
  return Math.max(0, ((masked && m.mask?.maxImages) || m.maxImages) - taken);
}

export const SIZE_LABELS: Record<string, string> = { '1k': 'Standart', '2k': '2K', '4k': '4K', basic: 'Temel', high: 'Yüksek', ultra: 'Ultra' };
export const sizeLabel = (v: string) => (Object.prototype.hasOwnProperty.call(SIZE_LABELS, v) ? SIZE_LABELS[v] : String(v));
