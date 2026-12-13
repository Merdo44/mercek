// Gemini-powered image editing operations (Nano Banana / Nano Banana Pro).
// Sends canvas bitmaps, binary masks, and reference images as base64 inlineData
// and commits results to Mercek's non-destructive layer & version tree.
import { computed, effect, signal } from '@preact/signals';
import { cloneCanvas, ctx2d, hasTransparency, makeCanvas, scaled, type Canvas } from '../img/canvas';
import { alphaMask, applyPatch, buildPatch, changeMask, cropCanvas, differenceInside, luminanceMask, nearestRatio, planCrop, type CropPlan } from '../img/composite';
import { bbox, blur, clampRect, grow, islands, toBlackWhite, type Rect } from '../img/mask';
import { blobToInline, canvasToInline, inlineToCanvas, requestImageEdit, requestTextDetection, type InlineImage } from '../gemini/client';
import { defaultText, imageLayer, isPlain, uid, type Doc, type Layer, type RefImage, type RefRole } from './model';
import { imageModel, imageParams, missing, refRoom } from './models';
import {
  activeLayer,
  Cancelled,
  commit,
  currentNode,
  dirty,
  doc,
  drawLayer,
  flatten,
  flushCommit,
  foundTexts,
  getBlob,
  getCanvas,
  locked,
  measureText,
  mutate,
  project,
  putCanvas,
  selection,
  ticket,
  toast,
  type FoundText,
  type TaskHandle,
} from './store';

export { foundTexts, type FoundText };

export type Quality = '1k' | '2k' | '4k';
const QUALITY_ORDER: Quality[] = ['1k', '2k', '4k'];

export const genCount = signal<1 | 2 | 4>(1);
export const genQuality = signal<Quality>('1k');

export const selBox = computed<Rect | null>(() => (selection.value ? bbox(selection.value) : null));

/** Smallest output size that does not lose detail for a region this large, at least the chosen quality. */
export function resolutionFor(w: number, h: number, min: Quality = genQuality.value): Quality {
  const need: Quality = w * h <= 1.1e6 ? '1k' : w * h <= 4.4e6 ? '2k' : '4k';
  return QUALITY_ORDER[Math.max(QUALITY_ORDER.indexOf(need), QUALITY_ORDER.indexOf(min))];
}

function checkAborted(t: TaskHandle) {
  if (!t.signal.aborted) return;
  toast('İptal edildi.');
  throw new Cancelled();
}

/** Sends a multimodal image edit/generation request to Gemini API and decodes the returned images into canvases. */
export async function runGeminiEdit(
  t: TaskHandle,
  opts: {
    prompt: string;
    images: InlineImage[];
    hasMask?: boolean;
    count: number;
    aspectRatio?: string | null;
    resolution?: string;
    maxSide?: number;
  },
): Promise<{ canvases: Canvas[]; raw: InlineImage[] }> {
  const count = Math.min(4, Math.max(1, Math.round(opts.count)));
  checkAborted(t);
  t.set(count > 1 ? `Gemini ile ${count} seçenek üretiliyor` : 'Gemini ile üretiliyor');
  let res: { images: InlineImage[]; errors: string[] };
  try {
    res = await requestImageEdit(
      {
        model: imageModel.value.id,
        prompt: opts.prompt,
        images: opts.images,
        hasMask: opts.hasMask,
        count,
        aspectRatio: opts.aspectRatio,
        resolution: opts.resolution,
      },
      t.signal,
    );
  } catch (e: any) {
    if (t.signal.aborted || e?.name === 'AbortError') {
      toast('İptal edildi.');
      throw new Cancelled();
    }
    throw e;
  }
  t.sent?.();
  checkAborted(t);
  if (res.errors.length > 0 && res.images.length < count) {
    toast(`${count - res.images.length} seçenek üretilemedi.`, 'error');
  }
  t.set('Görsel işleniyor');
  const canvases: Canvas[] = [];
  for (const img of res.images) {
    const decoded = await inlineToCanvas(img, opts.maxSide ?? Infinity);
    canvases.push(decoded.canvas);
  }
  if (!canvases.length) throw new Error('Gemini API geçerli bir görsel döndürmedi.');
  return { canvases, raw: res.images };
}

function asOptions(layers: Layer[]): Layer[] {
  if (layers.length < 2) return layers;
  toast(`${layers.length} seçenek katman olarak geldi. Göz simgesiyle aralarında geç.`);
  const group = uid();
  return layers.map((l, i) => ({ ...l, name: `Seçenek ${i + 1}`, visible: i === 0, group }));
}

// ---------------------------------------------------------------- references

export const activeRefs = (): RefImage[] => (project.value?.refs ?? []).filter((r) => r.active);

const REF_WORDS: Record<RefRole, string> = { ürün: 'product', nesne: 'object', karakter: 'character', stil: 'style' };

export function refWord(r: RefImage): string {
  const word = Object.prototype.hasOwnProperty.call(REF_WORDS, r.role) ? REF_WORDS[r.role] : 'object';
  return `${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word} reference`;
}

async function prepareReferenceImages(refs: RefImage[], firstIndex: number): Promise<{ images: InlineImage[]; note: string }> {
  if (!refs.length) return { images: [], note: '' };
  const images: InlineImage[] = [];
  for (const r of refs) {
    images.push(await blobToInline(await getBlob(r.blob)));
  }
  const notes = refs.map((r, i) => `image ${i + firstIndex} is ${refWord(r)}`);
  return {
    images,
    note: ` Reference images: image 1 is the photo being edited; ${notes.join('; ')}. Use the references only as a guide for what is asked.`,
  };
}

function dropSelection(used: Canvas | null) {
  const s = selection.value;
  const d = doc.value;
  if (s && (s === used || !d || s.width !== d.w || s.height !== d.h)) selection.value = null;
}

function need(what: 'mask' | 'transparent') {
  const why = missing(what);
  if (why) throw new Error(why);
}

/** Binary mask canvas: white marks the area to change, black marks the area to keep unchanged. */
function maskFile(mask: Canvas, rect?: Rect): Canvas {
  const out = toBlackWhite(mask, rect);
  if (imageModel.value.mask?.edits === 'black') {
    const ctx = ctx2d(out);
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
  }
  return out;
}

export const activeRefCount = computed(() => (project.value?.refs ?? []).filter((r) => r.active).length);

async function encodeSourceCanvas(c: Canvas): Promise<InlineImage> {
  const png = hasTransparency(c);
  return canvasToInline(c, png ? 'image/png' : 'image/jpeg', png ? undefined : 0.93);
}

// ---------------------------------------------------------------- regional edits

export interface RegionPlan {
  crop: CropPlan;
  resolution: Quality;
  growPx: number;
  featherPx: number;
}

export function planRegion(d: Doc, box: Rect, extraGrow = 0): RegionPlan {
  const size = Math.max(box.w, box.h);
  const featherPx = Math.round(Math.max(3, Math.min(14, size * 0.015)));
  const growPx = Math.round(Math.max(4, Math.min(28, size * 0.03))) + featherPx + extraGrow;
  const grown = clampRect({ x: box.x - growPx, y: box.y - growPx, w: box.w + 2 * growPx, h: box.h + 2 * growPx }, d.w, d.h);
  const crop = planCrop(d.w, d.h, grown);
  return { crop, resolution: resolutionFor(crop.rect.w, crop.rect.h), growPx, featherPx };
}

export function regionParams(plan: RegionPlan, thinking?: string): Record<string, unknown> {
  return imageParams({ resolution: plan.resolution, ratio: plan.crop.ratio, thinking });
}

export interface RegionOpts {
  label: string;
  prompt: string;
  approved?: number;
  count: number;
  thinking?: string;
  extraGrow?: number;
  refs?: false | RefImage[];
  after?: (d: Doc) => void;
  mask?: Canvas;
  box?: Rect;
}

/**
 * Edits only the selected area. Gemini receives the cropped source image + binary white/black mask + optional references;
 * the returned result is aligned, tone-matched, cut to the feathered mask, and composited onto the original pixels.
 */
export async function regionEdit(t: TaskHandle, o: RegionOpts): Promise<boolean> {
  need('mask');
  const sel = o.mask ?? selection.value;
  const box = o.mask ? (o.box ?? bbox(o.mask)) : selBox.value;
  const picked = o.refs === false ? [] : (o.refs ?? activeRefs()).slice(0, refRoom(true, 2));
  await flushCommit();
  const tk = ticket();
  const d = doc.value;
  if (!d || !sel || !box) throw new Error('Önce bir alan seç.');
  const plan = planRegion(d, box, o.extraGrow);
  const flat = await flatten(d);
  const editMask = grow(sel, plan.growPx);
  const rect = plan.crop.rect;
  t.set('Seçili alan hazırlanıyor');
  const [cropImg, maskImg, refs] = await Promise.all([
    encodeSourceCanvas(cropCanvas(flat, rect)),
    canvasToInline(maskFile(editMask, rect), 'image/png'),
    prepareReferenceImages(picked, 3),
  ]);
  const { canvases } = await runGeminiEdit(t, {
    prompt: o.prompt + refs.note,
    images: [cropImg, maskImg, ...refs.images],
    hasMask: true,
    count: o.count,
    aspectRatio: plan.crop.ratio,
    resolution: plan.resolution,
    maxSide: Math.max(rect.w, rect.h, 1024),
  });
  const patches = canvases.map((c) => buildPatch(flat, c, editMask, rect, plan.featherPx));
  tk.check();
  const single = patches.length === 1 && d.layers.length === 1 && isPlain(d.layers[0], d) ? d.layers[0] : null;
  if (single) {
    const merged = applyPatch(await getCanvas(single.blob!), patches[0]);
    const key = putCanvas(merged);
    mutate((nd) => {
      const l = nd.layers[0];
      l.blob = key;
      l.remote = undefined;
      o.after?.(nd);
    });
  } else {
    const layers = asOptions(patches.map((p) => imageLayer(o.label, putCanvas(p.patch), rect.w, rect.h, rect.x + rect.w / 2, rect.y + rect.h / 2)));
    mutate((nd) => {
      nd.layers.push(...layers);
      o.after?.(nd);
    });
    activeLayer.value = layers[0].id;
  }
  if (!o.mask) dropSelection(sel);
  await commit(o.label, 'ai');
  return true;
}

export function settleBox(l: Layer, d: Doc): Rect {
  const a = (l.rot * Math.PI) / 180;
  const hw = (l.w * l.scale) / 2;
  const hh = (l.h * l.scale) / 2;
  const ex = Math.abs(hw * Math.cos(a)) + Math.abs(hh * Math.sin(a));
  const ey = Math.abs(hw * Math.sin(a)) + Math.abs(hh * Math.cos(a));
  const pad = settlePad(l);
  return clampRect({ x: l.x - ex - pad, y: l.y - ey - pad, w: 2 * (ex + pad), h: 2 * (ey + pad) }, d.w, d.h);
}

export async function layerOutline(l: Layer, d: Doc): Promise<Canvas> {
  const bitmap = l.blob ? await getCanvas(l.blob) : undefined;
  const alone = makeCanvas(d.w, d.h);
  drawLayer(ctx2d(alone), { ...l, visible: true, opacity: 1 }, () => bitmap);
  return alphaMask(alone);
}

const settlePad = (l: Layer) => Math.round(Math.max(24, Math.max(l.w, l.h) * l.scale * 0.22));

export async function settleLayer(t: TaskHandle, id: string, _approved: number, count: number, note: string): Promise<boolean> {
  const refs = activeRefs();
  await flushCommit();
  const d = doc.value;
  const l = d?.layers.find((x) => x.id === id);
  if (!d || !l) throw new Error('Katman bulunamadı.');
  if (!l.visible || l.opacity <= 0) throw new Error('Katman gizli. Önce görünür yap.');
  const outline = await layerOutline(l, d);
  if (!bbox(outline)) throw new Error('Katman fotoğrafın dışında kalıyor.');
  const mask = grow(outline, settlePad(l) * 0.8);
  const lettering = l.kind === 'text' && l.text?.content.replace(/"/g, '').trim();
  return regionEdit(t, {
    label: 'Sahneye oturtuldu',
    prompt: lettering ? PROMPTS.settleText(lettering, note) : PROMPTS.settle(note),
    thinking: settleThinking(l),
    count,
    refs,
    mask,
    box: settleBox(l, d),
    after: lettering ? (nd) => void nd.layers.filter((x) => x.id === id).forEach((x) => (x.visible = false)) : undefined,
  });
}

export const settleThinking = (l: Layer): 'high' | undefined => (l.kind === 'text' ? 'high' : undefined);

export const PROMPTS = {
  remove:
    'Remove everything inside the masked area and fill it with a natural continuation of the surrounding background, matching lighting, texture, perspective and grain. Do not add any new object. Keep everything outside the mask exactly unchanged.',
  replace: (what: string) =>
    `Replace the content of the masked area with: ${what}. Match the scene's lighting, perspective, scale, shadows and reflections so it looks photographed in place. Keep everything outside the mask exactly unchanged.`,
  recolor: (hex: string) =>
    `Change the colour of the object in the masked area to ${hex}. Keep its material, texture, shading, highlights, reflections and shape exactly as they are; only the colour changes. Keep everything outside the mask exactly unchanged.`,
  resize: (pct: number) =>
    `Make the object in the masked area ${pct}% of its current size, keeping it centred where it is and keeping its look identical. Fill any background that becomes visible naturally. Keep everything outside the mask exactly unchanged.`,
  custom: (text: string) => `${text}. Apply this only inside the masked area and keep everything outside it exactly unchanged.`,
  text: (from: string, to: string) =>
    `In the masked area, replace the text ${from ? `"${from}"` : ''} with "${to}". Keep the same lettering style, weight, colour, size, perspective and curvature, and keep the surface the text sits on: texture, reflections, embossing, water droplets and lighting must stay on top of the new letters as before. Spell the new text exactly, character by character, including any Turkish letters (ç, ğ, ı, İ, ö, ş, ü): "${to}". Keep everything else exactly unchanged.`,
  eraseText: 'Remove the text in the masked area and restore the surface behind it, continuing its colour, texture, reflections and lighting. Add no new text. Keep everything outside the mask exactly unchanged.',
  move: (what: string) =>
    `The first image is the photo to edit. The second image is the same photo with one object marked by an orange outline. Do this with the marked object: ${what}. Fill the place it leaves naturally. Do not draw the outline in the result and keep everything else in the photo exactly unchanged.`,
  background: (what: string) =>
    `Replace the background with: ${what}. Keep the main subject exactly as it is: same identity, shape, pose, colours, texture and details, same position and size in the frame. Only adapt the light on the subject's edges so it sits naturally in the new scene.`,
  scene: (what: string) => `${what}. Keep the main subject's identity, shape, pose and details, and keep the composition.`,
  settle: (note: string) =>
    `The object in the middle of the masked area was pasted into this photo and still looks pasted. Make it belong to the scene: relight it to match the scene's light direction, colour temperature and contrast, and add the contact shadow, the cast shadow and any reflection it would have on the surface it rests on.${note.trim() ? ` ${note.trim()}.` : ''} Keep the object itself the same: identity, shape, size, position, texture, text and details. Keep everything outside the mask exactly unchanged.`,
  settleText: (content: string, note: string) => {
    const lines = content
      .split('\n')
      .map((x) => x.replace(/"/g, '').trim())
      .filter(Boolean)
      .map((x) => `"${x}"`)
      .join(', then on the next line ');
    const how = note.trim() ? `Make it: ${note.trim()}.` : 'Make it real lettering painted or printed on the surface directly behind it.';
    return `The lettering in the middle of the masked area is a flat graphic laid over this photo; it is not part of the scene yet. Turn it into something that physically exists in the scene. ${how} It must follow the perspective, curvature and texture of what it sits on, be lit by the scene's light, and have the shadows, highlights or glow such lettering would really have. Keep the wording exactly, character by character, including any Turkish letters (ç, ğ, ı, İ, ö, ş, ü): ${lines}. Keep it at about the same place and size. Keep everything outside the mask exactly unchanged.`;
  },
  maskMain:
    'Create a precise pixel-aligned binary foreground segmentation mask for this photo. Fill the main foreground subject completely with pure solid white (#FFFFFF) and fill the entire background and everything else with pure solid black (#000000). Maintain the exact framing, position, scale and fine edge detail of the original image. Output only the black-and-white silhouette mask.',
  maskAll:
    'Create a precise pixel-aligned binary foreground segmentation mask for this photo. Fill every distinct movable foreground object (products, dishes, food, people, animals and objects) with pure solid white (#FFFFFF), leaving clear black space between objects that do not touch, and fill the background and supporting surfaces (walls, floor, table top, ground, sky) with pure solid black (#000000). Maintain the exact framing, position and scale of the original image. Output only the black-and-white silhouette mask.',
  maskNamed: (what: string) =>
    `Create a precise pixel-aligned binary segmentation mask for this photo. Fill ONLY these things with pure solid white (#FFFFFF): ${what}. Fill everything else (the background, surfaces and all other objects) with pure solid black (#000000), leaving clear black space between items that do not touch. Maintain the exact framing, position and scale of the original image. Output only the black-and-white silhouette mask.`,
  expand:
    'Extend the photo into the masked area as a natural continuation of the scene, matching perspective, lighting, texture and style. Keep the existing part of the photo exactly unchanged.',
  upscale:
    'Reproduce this image faithfully: same content, composition, colours and text, with clean natural detail at the requested resolution and aspect ratio. Do not add, remove or restyle anything.',
};

// ---------------------------------------------------------------- full-frame edits

export function frameParams(d: { w: number; h: number }, transparent = false): Record<string, unknown> {
  const near = nearestRatio(d.w, d.h);
  return imageParams({ resolution: resolutionFor(d.w, d.h), ratio: near.exact ? near.name : null, transparent });
}

export interface FrameOpts {
  label: string;
  prompt: string;
  approved?: number;
  count: number;
  keep?: 'changes' | 'selection';
  mark?: Canvas;
}

function fitResult(result: Canvas, d: Doc): { canvas: Canvas; sameFrame: boolean } {
  const same = Math.abs(result.width / result.height / (d.w / d.h) - 1) < 0.03;
  if (!same) return { canvas: result, sameFrame: false };
  if (result.width === d.w && result.height === d.h) return { canvas: result, sameFrame: true };
  return { canvas: scaled(result, d.w, d.h), sameFrame: true };
}

/** Edits the whole frame from a prompt and commits the result as a new version in Sürümler. */
export async function frameEdit(t: TaskHandle, o: FrameOpts): Promise<boolean> {
  const sel = selection.value;
  const own = o.mark ? 2 : 1;
  const picked = activeRefs().slice(0, refRoom(false, own));
  await flushCommit();
  const tk = ticket();
  const d = doc.value;
  if (!d) throw new Error('Önce bir fotoğraf aç.');
  t.set('Görsel hazırlanıyor');
  const flat = await flatten(d);
  const images: InlineImage[] = [await encodeSourceCanvas(flat)];
  if (o.mark) {
    images.push(await canvasToInline(markedCopy(flat, o.mark), 'image/jpeg', 0.92));
  }
  const refs = await prepareReferenceImages(picked, own + 1);
  const near = nearestRatio(d.w, d.h);
  const { canvases } = await runGeminiEdit(t, {
    prompt: o.prompt + refs.note,
    images: [...images, ...refs.images],
    hasMask: false,
    count: o.count,
    aspectRatio: near.exact ? near.name : null,
    resolution: resolutionFor(d.w, d.h),
    maxSide: Math.max(d.w, d.h, 2048),
  });
  const finals = canvases.map((resCanvas) => {
    const fit = fitResult(resCanvas, d);
    let canvas = fit.canvas;
    if (fit.sameFrame && o.keep === 'changes') {
      const cm = changeMask(flat, canvas);
      if (cm.share < 0.6) {
        const patch = cloneCanvas(canvas);
        const pctx = ctx2d(patch);
        pctx.globalCompositeOperation = 'destination-in';
        pctx.drawImage(blur(grow(cm.mask, 6), 5), 0, 0);
        canvas = applyPatch(flat, { patch, rect: { x: 0, y: 0, w: d.w, h: d.h } });
      }
    } else if (fit.sameFrame && o.keep === 'selection' && sel) {
      const subject = cloneCanvas(flat);
      const sctx = ctx2d(subject);
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(blur(grow(sel, -2), 1.5), 0, 0);
      canvas = applyPatch(canvas, { patch: subject, rect: { x: 0, y: 0, w: d.w, h: d.h } });
    }
    return { canvas };
  });
  tk.check();
  const sizes = new Map<string, number>();
  for (const f of finals) sizes.set(`${f.canvas.width}x${f.canvas.height}`, (sizes.get(`${f.canvas.width}x${f.canvas.height}`) ?? 0) + 1);
  const same = `${d.w}x${d.h}`;
  const size = sizes.has(same) ? same : [...sizes].sort((a, b) => b[1] - a[1])[0][0];
  const fits = finals.filter((f) => `${f.canvas.width}x${f.canvas.height}` === size);
  const { width: w, height: h } = fits[0].canvas;
  const layers = asOptions(fits.map((f) => imageLayer('Fotoğraf', putCanvas(f.canvas), w, h)));
  mutate((nd) => {
    nd.w = w;
    nd.h = h;
    nd.layers = layers;
  });
  activeLayer.value = layers[0].id;
  dropSelection(sel);
  await commit(o.label, 'ai');
  return true;
}

function markedCopy(flat: Canvas, sel: Canvas): Canvas {
  const out = cloneCanvas(flat);
  const ctx = ctx2d(out);
  const w = Math.max(4, Math.round(Math.max(flat.width, flat.height) * 0.006));
  const ring = grow(sel, w);
  const rctx = ctx2d(ring);
  rctx.globalCompositeOperation = 'destination-out';
  rctx.drawImage(sel, 0, 0);
  rctx.globalCompositeOperation = 'source-in';
  rctx.fillStyle = '#ff7a1a';
  rctx.fillRect(0, 0, ring.width, ring.height);
  ctx.drawImage(ring, 0, 0);
  return out;
}

// ---------------------------------------------------------------- background and layers

export const cutoutParams = (d: { w: number; h: number }) => frameParams(d, true);

interface Matte {
  mask: Canvas;
  source: Canvas;
  original: boolean;
}

async function subjectMatte(t: TaskHandle, d: Doc, prompt = PROMPTS.maskMain): Promise<Matte> {
  need('transparent');
  const flat = await flatten(d);
  const baseImg = await encodeSourceCanvas(flat);
  const near = nearestRatio(d.w, d.h);
  const { canvases } = await runGeminiEdit(t, {
    prompt,
    images: [baseImg],
    hasMask: false,
    count: 1,
    aspectRatio: near.exact ? near.name : null,
    resolution: resolutionFor(d.w, d.h),
    maxSide: Math.max(d.w, d.h, 2048),
  });
  const res = canvases[0];
  const aligned = res.width === d.w && res.height === d.h ? res : scaled(res, d.w, d.h);
  if (hasTransparency(aligned)) {
    const mask = alphaMask(aligned);
    const inner = grow(mask, -3);
    const original = differenceInside(flat, aligned, inner) < 14;
    return { mask, source: original ? flat : aligned, original };
  }
  const mask = luminanceMask(aligned);
  if (!bbox(mask)) throw new Error('Ön plan nesnesi algılanamadı.');
  return { mask, source: flat, original: true };
}

/** Removes the background, leaving the subject on transparency. */
export async function removeBackground(t: TaskHandle, _approved?: number): Promise<void> {
  const sel = selection.value;
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  const m = await subjectMatte(t, d, PROMPTS.maskMain);
  tk.check();
  const out = cloneCanvas(m.source);
  const octx = ctx2d(out);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(m.mask, 0, 0);
  const layer = imageLayer('Ön plan', putCanvas(out), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  });
  activeLayer.value = layer.id;
  dropSelection(sel);
  await commit('Arka plan kaldırıldı', 'ai');
}

/** Free version: keeps the selected pixels and makes the rest transparent. */
export async function keepSelectionOnly(): Promise<void> {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const flat = await flatten(d);
  const out = cloneCanvas(flat);
  const octx = ctx2d(out);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(blur(sel, 0.8), 0, 0);
  const layer = imageLayer('Ön plan', putCanvas(out), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  });
  activeLayer.value = layer.id;
  selection.value = null;
  await commit('Seçim dışı silindi');
}

export function separateBlock(box: Rect | null): string {
  const m = imageModel.value;
  if (!m.mask) return missing('mask').replace('seçili alanı düzenleyemiyor', 'katmanlara ayıramıyor');
  if (!box && !m.transparent) return `${m.name} nesneleri kendisi bulamıyor. Ayırmak istediğin nesneyi seç.`;
  return '';
}

const heldMatte = signal<{ node: string; what: string; matte: Matte } | null>(null);

effect(() => {
  const h = heldMatte.value;
  if (h && currentNode.value?.id !== h.node) heldMatte.value = null;
});

const namedThings = (what: string) => what.replace(/\s+/g, ' ').trim();

function heldFor(what: string): Matte | null {
  const h = heldMatte.value;
  return h && !dirty.value && h.node === currentNode.value?.id && h.what === namedThings(what) ? h.matte : null;
}

export function separatePlan(d: Doc, box: Rect | null, what = ''): { cutoutParams: Record<string, unknown> | null; fillParams: Record<string, unknown> } {
  if (box) return { cutoutParams: null, fillParams: regionParams(planRegion(d, box, 6)) };
  return { cutoutParams: heldFor(what) ? null : cutoutParams(d), fillParams: frameParams(d) };
}

export async function separateLayers(t: TaskHandle, _approvedCutout = 0, _approvedFill = 0, what = ''): Promise<void> {
  const selRect = selBox.value;
  const selected = selRect ? selection.value : null;
  const blocked = separateBlock(selRect);
  if (blocked) throw new Error(blocked);
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  const { base, pixels: basePixels, above } = await photoBase(d);
  if (selected && (selected.width !== d.w || selected.height !== d.h)) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  if (above.length && !selected) throw new Error('Fotoğrafın üstünde başka katmanlar var. Ayırmak istediğin nesneyi seç ya da önce katmanları birleştir.');
  let mask = selected;
  let drawn: Canvas | null = null;
  if (!mask) {
    const named = namedThings(what);
    let m = heldFor(what);
    if (!m) {
      heldMatte.value = null;
      t.set('Nesneler ayrılıyor');
      m = await subjectMatte(t, d, named ? PROMPTS.maskNamed(named) : PROMPTS.maskAll);
      const node = currentNode.value?.id;
      if (node && !dirty.value) heldMatte.value = { node, what: named, matte: m };
    }
    mask = m.mask;
    if (!m.original) drawn = m.source;
  }

  const found = selected ? islands(mask, 0, 24) : islands(mask);
  const objs: { canvas: Canvas; rect: Rect }[] = [];
  const kept = makeCanvas(d.w, d.h);
  const kctx = ctx2d(kept);
  for (const part of found.parts) {
    const obj = drawn ? cutPart(drawn, part, part.region) : cutPart(basePixels, part);
    if (!obj) continue;
    objs.push(obj);
    kctx.drawImage(part.mask, part.rect.x, part.rect.y);
  }
  if (!objs.length) {
    heldMatte.value = null;
    throw new Error('Ayrılacak bir nesne bulunamadı.');
  }
  const box = (selected ? selRect : bbox(kept))!;
  const plan = planRegion(d, box, 6);
  const editMask = grow(kept, plan.growPx);
  const rect = plan.crop.rect;
  for (const l of above) {
    const over = cloneCanvas(editMask);
    const octx = ctx2d(over);
    octx.globalCompositeOperation = 'destination-in';
    octx.drawImage(await layerOutline(l, d), 0, 0);
    if (bbox(over)) throw new Error(`Seçtiğin alanın üstünde "${l.name}" katmanı var. Önce katmanları birleştir.`);
  }
  t.set('Arka plan tamamlanıyor');
  const seen = above.length ? await flatten(d) : basePixels;
  const [cropImg, maskImg] = await Promise.all([
    encodeSourceCanvas(cropCanvas(seen, rect)),
    canvasToInline(maskFile(editMask, rect), 'image/png'),
  ]);
  const { canvases } = await runGeminiEdit(t, {
    prompt: PROMPTS.remove,
    images: [cropImg, maskImg],
    hasMask: true,
    count: 1,
    aspectRatio: plan.crop.ratio,
    resolution: plan.resolution,
    maxSide: Math.max(rect.w, rect.h, 1024),
  });
  const filled = applyPatch(basePixels, buildPatch(basePixels, canvases[0], editMask, rect, plan.featherPx));
  tk.check();
  const baseId = base?.id;
  const objLayers = objs.map((o) => imageLayer('Nesne', putCanvas(o.canvas), o.rect.w, o.rect.h, o.rect.x + o.rect.w / 2, o.rect.y + o.rect.h / 2));
  const filledKey = putCanvas(filled);
  mutate((nd) => {
    let n = 0;
    for (const l of nd.layers) {
      const m = /^Nesne(?: (\d+))?$/.exec(l.name);
      if (m) n = Math.max(n, Number(m[1] ?? 1));
    }
    for (const l of objLayers) {
      n++;
      if (n > 1) l.name = `Nesne ${n}`;
    }
    const i = nd.layers.findIndex((l) => l.id === baseId);
    if (i < 0) {
      nd.layers = [imageLayer('Arka plan', filledKey, nd.w, nd.h), ...objLayers];
      return;
    }
    const b = nd.layers[i];
    b.blob = filledKey;
    b.remote = undefined;
    if (b.name === 'Fotoğraf') b.name = 'Arka plan';
    if (b.group) {
      nd.layers = nd.layers.filter((l) => l.group !== b.group || l === b);
      b.group = undefined;
    }
    nd.layers.splice(nd.layers.indexOf(b) + 1, 0, ...objLayers);
  });
  activeLayer.value = objLayers[0].id;
  dropSelection(selected);
  heldMatte.value = null;
  if (found.dropped > 0 && selected) toast(`Çok küçük ya da fazla olduğu için ${found.dropped} parça arka planda kaldı.`);
  await commit(objLayers.length > 1 ? `${objLayers.length} nesne ayrıldı` : 'Katmanlara ayrıldı', 'ai');
}

async function photoBase(d: Doc): Promise<{ base: Layer | null; pixels: Canvas; above: Layer[] }> {
  for (let i = d.layers.length - 1; i >= 0; i--) {
    const l = d.layers[i];
    if (!l.visible || l.opacity < 1 || !l.blob || !isPlain(l, d)) continue;
    const pixels = await getCanvas(l.blob);
    if (hasTransparency(pixels)) continue;
    return { base: l, pixels, above: d.layers.slice(i + 1).filter((x) => x.visible && x.opacity > 0) };
  }
  return { base: null, pixels: await flatten(d), above: [] };
}

function cutPart(source: Canvas, part: { rect: Rect; mask: Canvas }, region?: Canvas): { canvas: Canvas; rect: Rect } | null {
  const soft = region ?? blur(part.mask, 0.8);
  const b = bbox(part.mask);
  if (!b) return null;
  const rect = { x: part.rect.x + b.x, y: part.rect.y + b.y, w: b.w, h: b.h };
  const canvas = cropCanvas(source, rect);
  const ctx = ctx2d(canvas);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(soft, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  return { canvas, rect };
}

// ---------------------------------------------------------------- expand

export interface ExpandPlan {
  w: number;
  h: number;
  x: number;
  y: number;
  ratio: string;
}

export function planExpand(d: { w: number; h: number }, ratio: [string, number], anchorX: number, anchorY: number, extra = 0): ExpandPlan {
  const r = ratio[1];
  let w = Math.max(d.w, d.h * r) * (1 + extra);
  let h = w / r;
  w = Math.round(w);
  h = Math.round(h);
  return { w, h, x: Math.round((w - d.w) * anchorX), y: Math.round((h - d.h) * anchorY), ratio: ratio[0] };
}

export const expandParams = (p: ExpandPlan) => imageParams({ resolution: resolutionFor(p.w, p.h), ratio: p.ratio });

export async function expand(t: TaskHandle, plan: ExpandPlan, _approved: number, count: number, hint: string): Promise<boolean> {
  need('mask');
  const sel = selection.value;
  const picked = activeRefs().slice(0, refRoom(true, 2));
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  const flat = await flatten(d);
  const k = Math.min(1, 4096 / Math.max(plan.w, plan.h));
  const W = Math.round(plan.w * k);
  const H = Math.round(plan.h * k);
  const inner = { x: Math.round(plan.x * k), y: Math.round(plan.y * k), w: Math.round(d.w * k), h: Math.round(d.h * k) };
  const canvas = makeCanvas(W, H);
  const cctx = ctx2d(canvas);
  cctx.fillStyle = '#808080';
  cctx.fillRect(0, 0, W, H);
  const soften = Math.round(Math.max(W, H) * 0.04);
  cctx.filter = `blur(${soften}px)`;
  cctx.drawImage(flat, -3 * soften, -3 * soften, W + 6 * soften, H + 6 * soften);
  cctx.filter = 'none';
  cctx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
  const overlap = Math.round(Math.max(6, Math.min(inner.w, inner.h) * 0.012));
  const mask = makeCanvas(W, H);
  const mctx = ctx2d(mask);
  mctx.fillStyle = '#fff';
  mctx.fillRect(0, 0, W, H);
  mctx.clearRect(inner.x + overlap, inner.y + overlap, inner.w - 2 * overlap, inner.h - 2 * overlap);
  if (hasTransparency(flat)) {
    const holes = makeCanvas(W, H);
    const hctx = ctx2d(holes);
    hctx.fillStyle = '#fff';
    hctx.fillRect(inner.x, inner.y, inner.w, inner.h);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
    mctx.drawImage(holes, 0, 0);
  }
  t.set('Kadraj hazırlanıyor');
  const [frameImg, maskImg, refs] = await Promise.all([
    canvasToInline(canvas, 'image/jpeg', 0.93),
    canvasToInline(maskFile(mask), 'image/png'),
    prepareReferenceImages(picked, 3),
  ]);
  const { canvases } = await runGeminiEdit(t, {
    prompt: PROMPTS.expand + (hint.trim() ? ` In the new area: ${hint.trim()}.` : '') + refs.note,
    images: [frameImg, maskImg, ...refs.images],
    hasMask: true,
    count,
    aspectRatio: plan.ratio,
    resolution: resolutionFor(plan.w, plan.h),
    maxSide: Math.max(W, H),
  });
  const keep = makeCanvas(W, H);
  const kctx = ctx2d(keep);
  kctx.fillStyle = '#fff';
  kctx.fillRect(inner.x + overlap, inner.y + overlap, inner.w - 2 * overlap, inner.h - 2 * overlap);
  const soft = blur(keep, overlap * 0.5);
  const orig = makeCanvas(W, H);
  const octx = ctx2d(orig);
  octx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(soft, 0, 0);
  const finals = canvases.map((resCanvas) => {
    const out = scaled(resCanvas, W, H);
    ctx2d(out).drawImage(orig, 0, 0);
    return out;
  });
  tk.check();
  const layers = asOptions(finals.map((f) => imageLayer('Fotoğraf', putCanvas(f), W, H)));
  mutate((nd) => {
    nd.w = W;
    nd.h = H;
    nd.layers = layers;
  });
  activeLayer.value = layers[0].id;
  dropSelection(sel);
  await commit(`Genişletildi (${plan.ratio})`, 'ai');
  if (k < 1) toast(`Kadraj çalışma boyutunu aştığı için ${W}×${H} piksele küçültüldü.`);
  return true;
}

// ---------------------------------------------------------------- text

export async function canDetectText(): Promise<boolean> {
  return true;
}

/** Finds printed text in the photo using Gemini API. */
export async function detectText(t: TaskHandle): Promise<void> {
  const d = doc.value!;
  const flat = await flatten(d);
  const k = Math.min(1, 1568 / Math.max(d.w, d.h));
  const small = scaled(flat, d.w * k, d.h * k);
  const inline = await canvasToInline(small, 'image/jpeg', 0.85);
  t.set('Metinler Gemini ile okunuyor');
  const raw = await requestTextDetection(inline, t.signal);
  const m = raw.match(/\[[\s\S]*\]/);
  let list: any[] = [];
  try {
    list = m ? JSON.parse(m[0]) : [];
  } catch {
    throw new Error('Metin listesi okunamadı.');
  }
  foundTexts.value = list
    .filter((x) => x && typeof x.text === 'string' && [x.x, x.y, x.w, x.h].every((n) => typeof n === 'number' && isFinite(n)))
    .slice(0, 40)
    .map((x) => ({
      text: String(x.text).slice(0, 200),
      box: clampRect({ x: x.x * d.w, y: x.y * d.h, w: x.w * d.w, h: x.h * d.h }, d.w, d.h),
      color: /^#[0-9a-f]{6}$/i.test(x.color) ? x.color : '#ffffff',
    }));
}

export function addTextLayer(x?: number, y?: number, content?: string, size?: number, color?: string): Layer | null {
  const d = doc.value;
  if (!d || locked.value) return null;
  const text = defaultText(Math.round(size ?? Math.max(24, d.h * 0.07)));
  if (content) text.content = content;
  if (color) text.color = color;
  const m = measureText(text);
  const layer: Layer = { id: uid(), name: text.content.replace(/\s+/g, ' '), kind: 'text', visible: true, locked: false, opacity: 1, x: x ?? d.w / 2, y: y ?? d.h / 2, scale: 1, rot: 0, w: m.w, h: m.h, text };
  mutate((nd) => {
    nd.layers.push(layer);
  }, 'Metin eklendi');
  activeLayer.value = layer.id;
  return layer;
}

export function textLayerFor(f: FoundText): Layer {
  const lines = Math.max(1, f.text.split('\n').length);
  const text = defaultText(Math.max(10, Math.round((f.box.h / lines) * 0.82)));
  text.content = f.text;
  text.color = f.color;
  const m = measureText(text);
  const s = Math.min(1.6, Math.max(0.5, f.box.w / m.w));
  text.size = Math.max(10, Math.round(text.size * s));
  const m2 = measureText(text);
  return { id: uid(), name: f.text.replace(/\s+/g, ' '), kind: 'text', visible: true, locked: false, opacity: 1, x: f.box.x + f.box.w / 2, y: f.box.y + f.box.h / 2, scale: 1, rot: 0, w: m2.w, h: m2.h, text };
}
