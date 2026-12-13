// Opening images, reference images, export and layer operations.
import { signal } from '@preact/signals';
import { blobToCanvas, canvasToBlob, cloneCanvas, ctx2d, flattenOnWhite, hasTransparency, makeCanvas, scaled, thumbnail, type Canvas } from '../img/canvas';
import { blur } from '../img/mask';
import { cutout, lightnessFor, luminanceMask, recolor } from '../img/composite';
import { canvasToInline, downloadRemoteImage } from '../gemini/client';
import { baseLayer, imageLayer, isPlain, uid, type Layer, type RefImage, type RefRole } from './model';
import { PROMPTS, runGeminiEdit, type Quality } from './ops';
import { imageParams, type Format } from './models';
import {
  activeLayer,
  commit,
  compare,
  compareRef,
  dialog,
  doc,
  drawLayer,
  flatten,
  flushCommit,
  getBlob,
  getCanvas,
  layerPicks,
  locked,
  mutate,
  newProject,
  project,
  putBlob,
  putCanvas,
  runTask,
  selection,
  toast,
  tool,
  updateProject,
  type TaskHandle,
} from './store';

export const workMax = () => 4096;

/** A project name from a file name. Machine-made names (ids, hashes, timestamps) say nothing, so they are dropped. */
const baseName = (s: string) => {
  const n = s.replace(/\.[a-z0-9]+$/i, '').trim().slice(0, 60);
  return !n || /^[0-9a-f_-]{12,}$/i.test(n) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(n) || /^(hf|mercek|image|img)[_-]?[0-9a-f_-]{6,}$/i.test(n) ? 'Adsız proje' : n;
};

/** A file name that is safe to hand to the browser's save dialog. */
export const safeName = (s: string, fallback: string) =>
  s
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || fallback;

function noteShrunk(r: { canvas: Canvas; fullW: number; fullH: number }, where = '') {
  if (r.fullW <= r.canvas.width) return;
  const kept = where ? ` ${where} duruyor` : '';
  toast(`Çalışma kopyası ${r.canvas.width}×${r.canvas.height}. Orijinal ${r.fullW}×${r.fullH}${kept}.`);
}

export async function openFile(file: Blob, name = 'Adsız') {
  const r = await blobToCanvas(file, 4096);
  await newProject(baseName(name), r.canvas, r.fullW === r.canvas.width ? { blob: file } : {});
  noteShrunk(r);
}

export async function openUrl(url: string, t: TaskHandle) {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('Bu geçerli bir adres değil.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Yalnızca https adresleri açılabilir.');
  const r = await downloadRemoteImage(parsed.href, workMax(), t.set);
  await newProject(baseName(parsed.pathname.split('/').pop() ?? ''), r.canvas, {});
  noteShrunk(r, 'açtığın adreste');
}

// ---------------------------------------------------------------- references

export const MAX_REFS = 30;

export async function addReference(file: Blob, name: string, role: RefRole = 'nesne', active = true): Promise<string | undefined> {
  const pid = project.value?.id;
  if (!pid) return;
  if (project.value!.refs.length >= MAX_REFS) return void toast(`En fazla ${MAX_REFS} referans eklenebilir.`, 'error');
  const { canvas } = await blobToCanvas(file, 1536);
  if (project.value?.id !== pid || project.value.refs.length >= MAX_REFS) return;
  const png = hasTransparency(canvas);
  const blob = await canvasToBlob(canvas, png ? 'image/png' : 'image/jpeg', 0.9);
  if (project.value?.id !== pid || project.value.refs.length >= MAX_REFS) return;
  const ref: RefImage = { id: uid(), name: baseName(name), role, blob: putBlob(blob, canvas), thumb: thumbnail(canvas, 120), active };
  updateProject((pp) => ({ ...pp, refs: [...pp.refs, ref] }));
  return ref.id;
}

const pieceName = (name: string) => {
  const n = baseName(name);
  return n === 'Adsız proje' ? 'Görsel' : n;
};

export async function incomingImage(file: Blob, name: string) {
  if (!project.value || !doc.value) return void runTask('Fotoğraf açılıyor', () => openFile(file, name));
  try {
    const { canvas } = await blobToCanvas(file, 1024);
    dialog.value = { type: 'incoming', file, name, preview: previewOf(canvas, 480) };
  } catch (e: any) {
    toast(e?.message ?? 'Görsel açılamadı.', 'error');
  }
}

export async function addImageLayer(file: Blob, name: string) {
  const d = doc.value;
  if (!d) return;
  const { canvas } = await blobToCanvas(file, 4096);
  const layer = imageLayer(pieceName(name), putCanvas(canvas), canvas.width, canvas.height, d.w / 2, d.h / 2);
  layer.scale = Math.min(1, d.w / canvas.width, d.h / canvas.height);
  mutate((nd) => {
    nd.layers.push(layer);
  }, 'Görsel katman olarak eklendi');
  activeLayer.value = layer.id;
  tool.value = 'move';
}

export function copyImage() {
  const d = doc.value;
  if (!d) return;
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return toast('Bu görünüm panoya kopyalamaya izin vermiyor.', 'error');
  let what = 'Görüntü';
  let nothing = false;
  const png = (async () => {
    const sel = selection.value;
    const l = d.layers.find((x) => x.id === activeLayer.value);
    let c: Canvas;
    if (sel && sel.width === d.w && sel.height === d.h) {
      const piece = cutout(await flatten(d), blur(sel, 0.8));
      if (!piece) {
        nothing = true;
        throw new Error('empty');
      }
      c = piece.canvas;
      what = 'Seçim';
    } else if (l && l.visible && l.opacity > 0 && d.layers.length > 1 && !isPlain(l, d)) {
      c = l.kind === 'image' && l.blob ? await getCanvas(l.blob) : await rasterize([{ ...l, visible: true }], d.w, d.h);
      what = 'Katman';
    } else c = await flatten(d);
    return canvasToBlob(c, 'image/png');
  })();
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
    () => toast(`${what} kopyalandı.`),
    () => toast(nothing ? 'Kopyalanacak bir şey yok.' : 'Bu görünüm panoya kopyalamaya izin vermiyor.', 'error'),
  );
}

export const patchReference = (id: string, patch: Partial<RefImage>) => updateProject((p) => ({ ...p, refs: p.refs.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));
export const removeReference = (id: string) =>
  updateProject((p) => {
    const gone = p.refs.find((r) => r.id === id);
    return gone ? { ...p, refs: p.refs.filter((r) => r !== gone), goneRefs: [...(p.goneRefs ?? []), gone.blob] } : p;
  });

export async function setCompareReference(file: Blob) {
  const { canvas } = await blobToCanvas(file, 4096);
  compareRef.value = canvas;
  compare.value = { ...compare.value, a: 'ref', mode: compare.value.mode === 'off' ? 'slider' : compare.value.mode };
}

// ---------------------------------------------------------------- saving files

export async function saveFile(filename: string, blob: Blob): Promise<boolean> {
  try {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    return true;
  } catch {
    return false;
  }
}

export interface LocalExport {
  format: 'png' | 'jpeg' | 'webp';
  quality: number;
  w: number;
  h: number;
  fit: 'contain' | 'cover' | 'stretch';
  background: string | null;
}

export async function renderExport(o: LocalExport): Promise<Blob> {
  const d = doc.value!;
  const flat = await flatten(d);
  const out = makeCanvas(o.w, o.h);
  const ctx = ctx2d(out);
  const bg = o.format === 'jpeg' ? (o.background ?? '#ffffff') : o.background;
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, o.w, o.h);
  }
  ctx.imageSmoothingQuality = 'high';
  if (o.fit === 'stretch') ctx.drawImage(flat, 0, 0, o.w, o.h);
  else {
    const s = o.fit === 'contain' ? Math.min(o.w / d.w, o.h / d.h) : Math.max(o.w / d.w, o.h / d.h);
    ctx.drawImage(flat, (o.w - d.w * s) / 2, (o.h - d.h * s) / 2, d.w * s, d.h * s);
  }
  return canvasToBlob(out, `image/${o.format}`, o.quality);
}

export interface RegenExport {
  resolution: Quality;
  format: Format;
  ratio: string;
  transparent: boolean;
}

export const regenParams = (o: RegenExport) => imageParams({ resolution: o.resolution, ratio: o.ratio, format: o.format, transparent: o.transparent && o.format !== 'jpg' });

export interface GeneratedExportFile {
  project: string;
  blob: Blob;
  fileName: string;
}

/** Regenerates the image at the chosen resolution/aspect ratio with Gemini and prepares it for download. */
export async function exportRegen(t: TaskHandle, o: RegenExport): Promise<GeneratedExportFile> {
  const pid = project.value?.id ?? '';
  const pname = project.value?.name ?? 'mercek';
  await flushCommit();
  const d = doc.value;
  if (!d || (project.value?.id ?? '') !== pid) throw new Error('Bu sırada başka bir projeye geçildi, dosya üretilmedi.');
  const flat = await flatten(d);
  const png = hasTransparency(flat);
  const srcImg = await canvasToInline(flat, png ? 'image/png' : 'image/jpeg', png ? undefined : 0.95);
  const { canvases } = await runGeminiEdit(t, {
    prompt: PROMPTS.upscale,
    images: [srcImg],
    hasMask: false,
    count: 1,
    aspectRatio: o.ratio,
    resolution: o.resolution,
  });
  let outCanvas = canvases[0];
  if (o.transparent && o.format !== 'jpg' && !hasTransparency(outCanvas)) {
    const { canvases: maskCanvases } = await runGeminiEdit(t, {
      prompt: PROMPTS.maskMain,
      images: [await canvasToInline(outCanvas, 'image/jpeg', 0.92)],
      hasMask: false,
      count: 1,
      aspectRatio: o.ratio,
      resolution: '1k',
    });
    const maskAligned = scaled(maskCanvases[0], outCanvas.width, outCanvas.height);
    const masked = cloneCanvas(outCanvas);
    const mctx = ctx2d(masked);
    mctx.globalCompositeOperation = 'destination-in';
    mctx.drawImage(luminanceMask(maskAligned), 0, 0);
    outCanvas = masked;
  }
  const mime = o.format === 'jpg' ? 'image/jpeg' : o.format === 'webp' ? 'image/webp' : 'image/png';
  const finalCanvas = o.format === 'jpg' ? flattenOnWhite(outCanvas) : outCanvas;
  const blob = await canvasToBlob(finalCanvas, mime, o.format === 'png' ? undefined : 0.94);
  const file: GeneratedExportFile = {
    project: pid,
    blob,
    fileName: `${safeName(pname, 'mercek')}-${o.resolution}.${o.format}`,
  };
  lastExport.value = file;
  await saveFile(file.fileName, file.blob);
  toast('Dosya üretildi ve indirildi.');
  return file;
}

export const lastExport = signal<GeneratedExportFile | null>(null);

// ---------------------------------------------------------------- layers

export function duplicateLayer(id: string) {
  if (locked.value) return;
  const copyId = uid();
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const l = d.layers[i];
    d.layers.splice(i + 1, 0, { ...l, id: copyId, name: l.name + ' kopya', x: l.x + 20, y: l.y + 20, text: l.text ? { ...l.text } : undefined, remote: undefined, group: undefined });
  }, 'Katman çoğaltıldı');
  activeLayer.value = copyId;
}

export function deleteLayers(ids: string[]) {
  const d = doc.value;
  if (!d || locked.value) return;
  const picked = d.layers.filter((l) => ids.includes(l.id));
  const gone = picked.filter((l) => !l.locked).map((l) => l.id);
  if (!gone.length) return picked.length ? toast('Kilitli katman silinmez. Önce kilidini aç.') : undefined;
  if (gone.length >= d.layers.length) return toast('En az bir katman kalmalı.');
  const at = d.layers.findIndex((l) => gone.includes(l.id));
  const left = d.layers.filter((l) => !gone.includes(l.id));
  const next = left[Math.min(left.length - 1, Math.max(0, at - 1))];
  const show = new Set<string>();
  for (const l of d.layers) {
    if (!gone.includes(l.id) || !l.visible || !l.group) continue;
    const sibling = left.find((x) => x.group === l.group && x.id === activeLayer.value) ?? left.findLast((x) => x.group === l.group);
    if (sibling && !left.some((x) => x.group === l.group && x.visible)) show.add(sibling.id);
  }
  if (!show.size && !left.some((l) => l.visible)) show.add(next.id);
  mutate((nd) => {
    nd.layers = nd.layers.filter((l) => !gone.includes(l.id));
    for (const l of nd.layers) if (show.has(l.id)) l.visible = true;
  }, gone.length > 1 ? `${gone.length} katman silindi` : 'Katman silindi');
  layerPicks.value = [];
  if (!left.some((l) => l.id === activeLayer.value)) activeLayer.value = show.size ? [...show][0] : next.id;
  if (gone.length < picked.length) toast('Kilitli katmanlar silinmedi.');
}

export const deleteLayer = (id: string) => deleteLayers([id]);

export function showLayers(ids: string[], visible: boolean) {
  const d = doc.value;
  if (!d || locked.value) return;
  const n = d.layers.filter((l) => ids.includes(l.id) && l.visible !== visible).length;
  if (!n) return;
  const shown = new Map<string, string>();
  if (visible) for (const l of d.layers) if (ids.includes(l.id) && l.group) shown.set(l.group, l.id);
  mutate((nd) => {
    for (const l of nd.layers) {
      if (l.group && shown.has(l.group)) l.visible = shown.get(l.group) === l.id;
      else if (ids.includes(l.id)) l.visible = visible;
    }
  }, `${n > 1 ? `${n} katman` : 'Katman'} ${visible ? 'gösterildi' : 'gizlendi'}`);
  const act = d.layers.find((l) => l.id === activeLayer.value);
  if (act?.group && shown.has(act.group) && shown.get(act.group) !== act.id) activeLayer.value = shown.get(act.group)!;
}

export function reorderLayer(id: string, to: number) {
  if (locked.value) return;
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const [l] = d.layers.splice(i, 1);
    d.layers.splice(Math.max(0, Math.min(d.layers.length, to)), 0, l);
  }, 'Katman sırası değişti');
}

async function rasterize(layers: Layer[], w: number, h: number): Promise<Canvas> {
  const held = new Map<string, Canvas>();
  await Promise.all(layers.filter((l) => l.blob).map(async (l) => held.set(l.blob!, await getCanvas(l.blob!))));
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  for (const l of layers) if (l.visible) drawLayer(ctx, l, (k) => (k ? held.get(k) : undefined));
  return c;
}

export async function mergeDown(id: string) {
  const d = doc.value;
  if (!d) return;
  const i = d.layers.findIndex((l) => l.id === id);
  if (i < 1) return;
  const merged = await rasterize([d.layers[i - 1], d.layers[i]], d.w, d.h);
  const layer = imageLayer(d.layers[i - 1].name, putCanvas(merged), d.w, d.h);
  mutate((nd) => {
    nd.layers.splice(i - 1, 2, layer);
  }, 'Katmanlar birleştirildi');
  activeLayer.value = layer.id;
}

export async function mergeVisible() {
  const d = doc.value;
  if (!d || d.layers.length < 2) return;
  const merged = await rasterize(d.layers, d.w, d.h);
  const layer = imageLayer('Fotoğraf', putCanvas(merged), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  }, 'Tüm katmanlar birleştirildi');
  activeLayer.value = layer.id;
}

export async function downloadLayer(id: string) {
  const d = doc.value;
  const l = d?.layers.find((x) => x.id === id);
  if (!d || !l) return;
  let blob: Blob;
  if (l.kind === 'image' && l.blob) {
    const c = await getCanvas(l.blob);
    blob = await canvasToBlob(c, 'image/png');
  } else {
    blob = await canvasToBlob(await rasterize([{ ...l, visible: true }], d.w, d.h), 'image/png');
  }
  if (!(await saveFile(`${safeName(l.name, 'katman')}.png`, blob))) toast('Dosya kaydedilemedi.', 'error');
}

export async function selectionToLayer(cut: boolean) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const top = baseLayer(d);
  const target = d.layers.find((l) => l.id === activeLayer.value && isPlain(l, d) && l.visible && d.layers.indexOf(l) >= (top ? d.layers.indexOf(top) : 0)) ?? top ?? undefined;
  if (cut && !target) throw new Error('Kesilecek düz bir fotoğraf katmanı yok. Önce katmanları birleştir ya da kopyala.');
  const source = target ? await getCanvas(target.blob!) : await flatten(d);
  const soft = blur(sel, 0.8);
  const obj = cutout(cut ? source : await flatten(d), soft);
  if (!obj) return;
  const layer = imageLayer('Nesne', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
  if (cut && target) layer.opacity = target.opacity;
  let holeKey: string | undefined;
  if (cut && target) {
    const hole = cloneCanvas(source);
    const hctx = ctx2d(hole);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(soft, 0, 0);
    holeKey = putCanvas(hole);
  }
  mutate((nd) => {
    let i = target ? nd.layers.findIndex((l) => l.id === target.id) : nd.layers.length - 1;
    const b = nd.layers[i];
    if (holeKey && target) {
      b.blob = holeKey;
      b.remote = undefined;
      if (b.group) {
        nd.layers = nd.layers.filter((l) => l.group !== b.group || l === b);
        b.group = undefined;
        i = nd.layers.indexOf(b);
      }
    }
    nd.layers.splice(cut ? i + 1 : nd.layers.length, 0, layer);
  });
  activeLayer.value = layer.id;
  selection.value = null;
  await commit(cut ? 'Seçim katmana kesildi' : 'Seçim katmana kopyalandı');
}

export function previewOf(c: Canvas, side = 480): string {
  const s = Math.min(1, side / Math.max(c.width, c.height));
  return scaled(c, c.width * s, c.height * s).toDataURL('image/jpeg', 0.85);
}

export { getBlob };

export async function recolorLocal(hex: string, strength: number) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const single = d.layers.length === 1 && isPlain(d.layers[0], d) ? d.layers[0] : null;
  const source = single ? await getCanvas(single.blob!) : await flatten(d);
  const out = recolor(source, sel, hex, strength, lightnessFor(hex));
  if (single) {
    const key = putCanvas(out);
    mutate((nd) => {
      nd.layers[0].blob = key;
      nd.layers[0].remote = undefined;
    });
  } else {
    const obj = cutout(out, blur(sel, 1.2));
    if (!obj) return;
    const layer = imageLayer('Renk', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
    mutate((nd) => {
      nd.layers.push(layer);
    });
    activeLayer.value = layer.id;
  }
  await commit('Renk değişti');
}
