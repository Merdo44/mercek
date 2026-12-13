// Dialogs: open, export, projects, incoming image and Gemini API settings.
import { useEffect, useState } from 'preact/hooks';
import { RATIOS, nearestRatio } from '../img/composite';
import { checkConnection, connection, getStoredApiKey, setStoredApiKey } from '../gemini/client';
import { addImageLayer, addReference, exportRegen, lastExport, MAX_REFS, openFile, openUrl, regenParams, renderExport, safeName, saveFile, type LocalExport, type RegenExport } from '../app/media';
import { fitResolution, imageModel, sizeLabel, type Format } from '../app/models';
import { deleteProject, listProjects, renameProject, storage, type ProjectSummary } from '../app/persist';
import { dialog, doc, locked, openProject, project, runTask, startSide, tasks, toast, updateProject, type Task } from '../app/store';
import { Btn, CostButton, Dialog, Field, Icon, pickFiles, Segmented, Slider, useElapsed } from './common';
import { ImageModelPick } from './Panels';

const close = () => (dialog.value = null);

function Jobs() {
  const list = tasks.value.filter((t) => t.scope === 'side');
  if (!list.length) return null;
  return (
    <div class="jobs" aria-live="polite">
      {list.map((t) => (
        <JobRow key={t.id} t={t} />
      ))}
    </div>
  );
}

function JobRow({ t }: { t: Task }) {
  const elapsed = useElapsed(t.started);
  return (
    <div class="job">
      <span class="spin" />
      <b>{t.title}</b>
      <span class="grow">{t.status}</span>
      <span class="dim mono">{elapsed}</span>
      <Btn icon="x" tip="İşlemi iptal et" onClick={t.cancel} />
    </div>
  );
}

// ---------------------------------------------------------------- open

export function OpenDialog() {
  const [tab, setTab] = useState<'file' | 'url'>('file');
  const [url, setUrl] = useState('');
  const pick = async () => {
    const [f] = await pickFiles('image/*', false);
    if (!f) return;
    close();
    runTask('Fotoğraf açılıyor', () => openFile(f, f.name));
  };
  const go = () => {
    if (!url.trim()) return;
    close();
    runTask('Fotoğraf açılıyor', (t) => openUrl(url, t));
  };
  return (
    <Dialog title="Fotoğraf aç" onClose={close}>
      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { value: 'file', label: 'Bilgisayar' },
          { value: 'url', label: 'Görsel adresi (URL)' },
        ]}
      />
      {tab === 'file' && (
        <button type="button" class="dropzone" onClick={pick}>
          <Icon name="upload" size={28} />
          Dosya seç ya da fotoğrafı çalışma alanına sürükle
        </button>
      )}
      {tab === 'url' && (
        <div class="row pad">
          <input
            type="url"
            class="grow"
            placeholder="https://..."
            value={url}
            onInput={(e) => setUrl(e.currentTarget.value)}
            onKeyDown={(e) => e.key === 'Enter' && go()}
            aria-label="Görsel adresi"
          />
          <Btn kind="accent" onClick={go} disabled={!url.trim()}>
            Aç
          </Btn>
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- export

const PRESETS: [string, number | null][] = [
  ['Orijinal', null],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['1:1', 1],
  ['4:3', 4 / 3],
  ['3:2', 3 / 2],
  ['21:9', 21 / 9],
  ['Özel', 0],
];

export function ExportDialog() {
  const d = doc.value!;
  const p = project.value!;
  const [format, setFormat] = useState<LocalExport['format']>('png');
  const [preset, setPreset] = useState('Orijinal');
  const [w, setW] = useState(d.w);
  const [h, setH] = useState(d.h);
  const [fit, setFit] = useState<LocalExport['fit']>('contain');
  const [quality, setQuality] = useState(92);
  const [regen, setRegen] = useState<RegenExport>({
    resolution: '2k',
    format: 'png',
    ratio: nearestRatio(d.w, d.h).name,
    transparent: false,
  });
  const file = lastExport.value?.project === p.id ? lastExport.value : null;
  const ratio = PRESETS.find((x) => x[0] === preset)![1];
  const long = Math.max(d.w, d.h);
  const choose = (name: string) => {
    setPreset(name);
    const r = PRESETS.find((x) => x[0] === name)![1];
    if (r == null) (setW(d.w), setH(d.h));
    else if (r > 0) (setW(Math.round(r >= 1 ? long : long * r)), setH(Math.round(r >= 1 ? long / r : long)));
  };
  const setWidth = (v: number) => {
    v = Math.max(1, Math.min(16384, Math.round(v) || 1));
    setW(v);
    if (ratio == null) setH(Math.round((v * d.h) / d.w));
    else if (ratio > 0) setH(Math.round(v / ratio));
  };
  const sameShape = Math.abs(w / h / (d.w / d.h) - 1) < 0.01;
  const m = imageModel.value;
  const formats = (['png', 'jpg', 'webp'] as Format[]).filter((f) => m.formats[f]);
  const shapes = RATIOS.filter((x) => m.ratios.includes(x[0]));
  const paidFormat: Format = formats.includes(regen.format) ? regen.format : 'png';
  const clear = m.transparent && paidFormat !== 'jpg';
  const ask: RegenExport = {
    resolution: fitResolution(regen.resolution, m) as RegenExport['resolution'],
    format: paidFormat,
    ratio: shapes.some((x) => x[0] === regen.ratio)
      ? regen.ratio
      : shapes.reduce((best, x) => (Math.abs(Math.log((x[1] * d.h) / d.w)) < Math.abs(Math.log((best[1] * d.h) / d.w)) ? x : best))[0],
    transparent: clear && regen.transparent,
  };
  const save = () =>
    runTask(
      'Dosya hazırlanıyor',
      async () => {
        const blob = await renderExport({ format, quality: quality / 100, w, h, fit: sameShape ? 'stretch' : fit, background: null });
        const ok = await saveFile(`${safeName(p.name, 'mercek')}.${format === 'jpeg' ? 'jpg' : format}`, blob);
        if (!ok) toast('Dosya kaydedilmedi.', 'error');
      },
      { side: true, only: 'save' },
    );
  const download = async () => {
    if (!file) return;
    if (!(await saveFile(file.fileName, file.blob))) toast('Dosya kaydedilmedi.', 'error');
  };
  return (
    <Dialog title="Dışa aktar" onClose={close} wide>
      <div class="cols">
        <section class="pane">
          <h3>Bu görüntüyü kaydet</h3>
          <Segmented
            value={format}
            onChange={setFormat}
            options={[
              { value: 'png', label: 'PNG' },
              { value: 'jpeg', label: 'JPG', tip: 'Şeffaflığı tutmaz, boş alan beyaz olur' },
              { value: 'webp', label: 'WebP' },
            ]}
          />
          <div class="chips four">
            {PRESETS.map(([name]) => (
              <button type="button" class={preset === name ? 'on' : ''} onClick={() => choose(name)}>
                {name}
              </button>
            ))}
          </div>
          <div class="row">
            <Field label="Genişlik">
              <input type="number" min={1} value={w} onInput={(e) => setWidth(Number(e.currentTarget.value))} />
            </Field>
            <Field label="Yükseklik">
              <input type="number" min={1} value={h} disabled={preset !== 'Özel'} onInput={(e) => setH(Math.max(1, Math.min(16384, Math.round(Number(e.currentTarget.value)) || 1)))} />
            </Field>
          </div>
          {!sameShape && (
            <Segmented
              value={fit}
              onChange={setFit}
              options={[
                { value: 'contain', label: 'Sığdır' },
                { value: 'cover', label: 'Doldur' },
                { value: 'stretch', label: 'Esnet' },
              ]}
            />
          )}
          {format !== 'png' && <Slider label="Kalite" value={quality} min={40} max={100} unit="%" onInput={setQuality} />}
          <Btn kind="accent" class="wide" icon="download" onClick={save}>
            Bilgisayara kaydet
          </Btn>
        </section>
        <section class="pane">
          <h3>Gemini ile yeniden üret</h3>
          <ImageModelPick />
          <Segmented<RegenExport['resolution']>
            value={ask.resolution}
            onChange={(v) => setRegen({ ...regen, resolution: v })}
            options={(['1k', '2k', '4k'] as RegenExport['resolution'][]).filter((r) => m.resolutions.includes(r)).map((r) => ({ value: r, label: sizeLabel(r) }))}
          />
          {formats.length > 0 && (
            <Segmented<Format>
              value={paidFormat}
              onChange={(v) => setRegen({ ...regen, format: v })}
              options={formats.map((f) => ({ value: f, label: f === 'webp' ? 'WebP' : f.toUpperCase() }))}
            />
          )}
          <Field label="Oran">
            <select value={ask.ratio} onChange={(e) => setRegen({ ...regen, ratio: e.currentTarget.value })}>
              {shapes.map(([name]) => (
                <option value={name}>{name}</option>
              ))}
            </select>
          </Field>
          {clear && (
            <label class="check">
              <input type="checkbox" checked={regen.transparent} onChange={(e) => setRegen({ ...regen, transparent: e.currentTarget.checked })} />
              Şeffaf arka plan
            </label>
          )}
          <p class="hint">Görsel seçili Nano Banana modeliyle yeniden çizilir (2K/4K için Nano Banana Pro seç)</p>
          <CostButton side requests={[{ kind: 'image', params: regenParams(ask), count: 1 }]} label="üret ve indir" onRun={() => startSide('Dışa aktarım', (t) => exportRegen(t, ask), 'regen')} />
          <Jobs />
          {file && (
            <div class="row filerow">
              <span class="grow mono">{file.fileName}</span>
              <Btn kind="solid" icon="download" tip="Tekrar indir" onClick={download} />
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- video fallback

export function AnimateDialog() {
  return (
    <Dialog
      title="Canlandır"
      onClose={close}
      footer={
        <Btn kind="accent" onClick={close}>
          Tamam
        </Btn>
      }
    >
      <p>
        Video üretimi (<b>Canlandır</b>) şu anda kullanılan Google Gemini görsel düzenleme modelleriyle (<b>Nano Banana</b> / <b>Nano Banana Pro</b>) desteklenmemektedir.
      </p>
      <p class="hint">Fotoğraf düzenleme, katman/maske (inpainting), referans görsel, arka plan/sahne değiştirme ve kadraj genişletme araçlarını doğrudan kullanabilirsin.</p>
    </Dialog>
  );
}

// ---------------------------------------------------------------- pasted or dropped image

function IncomingDialog({ file, name, preview }: { file: Blob; name: string; preview: string }) {
  const full = (project.value?.refs.length ?? 0) >= MAX_REFS;
  const held = locked.value && 'Süren işlem bitince yapılabilir';
  const run = (title: string, fn: () => Promise<unknown>, side = false) => {
    close();
    runTask(title, fn, { side });
  };
  return (
    <Dialog title="Görsel ne olsun?" onClose={close}>
      <img class="incoming" src={preview} alt="" />
      <Btn kind="accent" class="wide" icon="layers" disabled={!!held} tip={held || 'Fotoğrafın üstüne ayrı bir katman olarak gelir, taşıyıp boyutlandırabilirsin'} onClick={() => run('Katman ekleniyor', () => addImageLayer(file, name))}>
        Katman olarak ekle
      </Btn>
      <Btn
        kind="solid"
        class="wide"
        icon="refs"
        disabled={full}
        tip={full ? `En fazla ${MAX_REFS} referans eklenebilir` : 'Fotoğrafa girmez, yapay zekaya örnek olarak gider'}
        onClick={() => run('Referans ekleniyor', async () => void ((await addReference(file, name)) && toast('Referans eklendi.')), true)}
      >
        Referans olarak ekle
      </Btn>
      <Btn kind="solid" class="wide" icon="folder" disabled={!!held} tip={held || undefined} onClick={() => run('Fotoğraf açılıyor', () => openFile(file, name))}>
        Yeni proje olarak aç
      </Btn>
    </Dialog>
  );
}

// ---------------------------------------------------------------- projects

export function ProjectsDialog() {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const refresh = () => listProjects().then(setList);
  const rename = (id: string, name: string) => {
    if (id === project.value?.id) updateProject((pp) => ({ ...pp, name }));
    return renameProject(id, name).then(refresh);
  };
  useEffect(() => {
    refresh();
  }, []);
  const open = async (id: string) => {
    close();
    if (!(await openProject(id))) toast('Proje açılamadı.', 'error');
  };
  return (
    <Dialog
      title="Projeler"
      onClose={close}
      wide
      footer={
        <Btn kind="accent" icon="plus" onClick={() => (dialog.value = { type: 'open' })}>
          Yeni proje
        </Btn>
      }
    >
      {storage.value === 'none' && <p class="empty">Bu görünüm tarayıcı deposuna izin vermiyor, projeler yalnızca sekme açıkken durur</p>}
      {list && !list.length && storage.value !== 'none' && <p class="empty">Kayıtlı proje yok</p>}
      <div class="projects">
        {list?.map((s) => (
          <div class={`proj ${s.id === project.value?.id ? 'on' : ''}`}>
            <button type="button" class="pthumb" onClick={() => open(s.id)} aria-label={`${s.name} projesini aç`}>
              {s.thumb && <img src={s.thumb} alt="" />}
            </button>
            <input type="text" value={s.name} aria-label="Proje adı" onChange={(e) => rename(s.id, e.currentTarget.value.trim() || 'Adsız proje')} />
            <span class="dim">
              {s.versions} sürüm · {new Date(s.updated).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' })}
            </span>
            {asking === s.id ? (
              <Btn kind="danger" tip="Geri alınamaz" onClick={() => (setAsking(null), deleteProject(s.id).then(refresh))} onBlur={() => setAsking(null)}>
                Sil
              </Btn>
            ) : (
              <Btn icon="trash" tip={s.id === project.value?.id ? 'Açık proje silinemez' : 'Projeyi sil'} disabled={s.id === project.value?.id} onClick={() => setAsking(s.id)} />
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Gemini API settings & connection

export function ConnectionDialog() {
  const [keyInput, setKeyInput] = useState(() => getStoredApiKey());
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const conn = connection.value;
  const savedInBrowser = !!getStoredApiKey();

  const saveKey = async () => {
    setBusy(true);
    try {
      const st = await setStoredApiKey(keyInput);
      if (st.state === 'connected') {
        toast('Gemini API bağlantısı doğrulandı.');
      } else if (keyInput.trim()) {
        toast(st.error ?? 'Gemini API anahtarı doğrulanamadı.', 'error');
      } else {
        toast('Tarayıcıdaki API anahtarı temizlendi.');
      }
    } finally {
      setBusy(false);
    }
  };

  const clearKey = async () => {
    setKeyInput('');
    setBusy(true);
    try {
      await setStoredApiKey('');
      toast('Tarayıcıdaki API anahtarı kaldırıldı.');
    } finally {
      setBusy(false);
    }
  };

  const recheck = async () => {
    setBusy(true);
    try {
      await checkConnection(true);
    } finally {
      setBusy(false);
    }
  };

  const row = (label: string, value: string, ok: boolean | null) => (
    <tr>
      <th>{label}</th>
      <td class={ok === true ? 'ok' : ok === false ? 'bad' : ''}>{value}</td>
    </tr>
  );

  const sourceLabel =
    conn.source === 'browser'
      ? 'Tarayıcı (localStorage)'
      : conn.source === 'env'
        ? '.env dosyası (GEMINI_API_KEY)'
        : conn.hasEnvKey
          ? '.env dosyasında tanımlı'
          : 'Anahtar girilmedi';

  return (
    <Dialog
      title="Gemini API Ayarları"
      onClose={close}
      footer={
        <div class="row">
          <Btn kind="solid" icon="refresh" disabled={busy} onClick={recheck}>
            Yeniden doğrula
          </Btn>
          <Btn kind="accent" icon="check" disabled={busy} onClick={saveKey}>
            Kaydet ve Bağlan
          </Btn>
        </div>
      }
    >
      <table class="report">
        <tbody>
          {row(
            'Gemini API durumu',
            conn.state === 'connected' ? 'Bağlı' : conn.state === 'loading' ? 'Doğrulanıyor...' : (conn.error ?? 'Bağlantı yok'),
            conn.state === 'connected' ? true : conn.state === 'loading' ? null : false,
          )}
          {row('Anahtar kaynağı', sourceLabel, conn.source !== 'none' ? true : null)}
          {row('Seçili görsel modeli', `${imageModel.value.name} (${imageModel.value.id})`, null)}
          {row(
            'Proje kaydı',
            storage.value === 'browser' ? 'Bu tarayıcıda (IndexedDB)' : storage.value === 'none' ? 'Kapalı, sekme kapanınca gider' : '...',
            storage.value === 'checking' ? null : storage.value === 'browser',
          )}
        </tbody>
      </table>

      <Field label="Gemini API Anahtarı (GEMINI_API_KEY)">
        <div class="row">
          <input
            type={showKey ? 'text' : 'password'}
            class="grow mono"
            value={keyInput}
            placeholder={conn.hasEnvKey ? '.env üzerinden GEMINI_API_KEY yüklü (üzerine yazmak için gir)' : 'AIzaSy... veya AQ....'}
            spellcheck={false}
            autoComplete="off"
            onInput={(e) => setKeyInput(e.currentTarget.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveKey()}
            aria-label="Gemini API Anahtarı"
          />
          <Btn kind="solid" icon={showKey ? 'eyeOff' : 'eye'} tip={showKey ? 'Anahtarı gizle' : 'Anahtarı göster'} onClick={() => setShowKey(!showKey)} />
          {savedInBrowser && (
            <Btn kind="solid" icon="trash" tip="Tarayıcıda kayıtlı anahtarı sil" disabled={busy} onClick={clearKey} />
          )}
        </div>
      </Field>

      <ImageModelPick />

      <p class="hint">
        Google AI Studio üzerinden aldığın <code>AIza...</code> ile başlayan API anahtarını buraya girebilir ya da proje kök dizinindeki <code>.env</code> dosyasına <code>GEMINI_API_KEY=AIza...</code> olarak ekleyebilirsin. Tarayıcıdan girilen anahtar yalnızca bu cihazın <code>localStorage</code> alanında saklanır.
      </p>
    </Dialog>
  );
}

export function Dialogs() {
  const d = dialog.value;
  if (!d) return null;
  switch (d.type) {
    case 'open':
      return <OpenDialog />;
    case 'export':
      return doc.value ? <ExportDialog key={`${doc.value.w}x${doc.value.h}`} /> : null;
    case 'animate':
      return <AnimateDialog />;
    case 'projects':
      return <ProjectsDialog />;
    case 'connection':
      return <ConnectionDialog />;
    case 'incoming':
      return doc.value ? <IncomingDialog file={d.file} name={d.name} preview={d.preview} /> : null;
  }
}
