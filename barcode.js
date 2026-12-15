// Scan de code-barres : la lecture se fait sur l’appareil (aucun serveur),
// la fiche produit vient d’Open Food Facts (base ouverte, gratuite, sans clé).
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
let detectorPromise = null;

async function createDetector() {
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      if (FORMATS.some(f => supported.includes(f)))
        return new window.BarcodeDetector({formats: FORMATS.filter(f => supported.includes(f))});
    } catch {
      /* lecteur natif indisponible : on passe au lecteur embarqué */
    }
  }
  // iPhone et navigateurs sans lecteur natif : ZXing compilé en WebAssembly, servi par l’app.
  const mod = await import('./vendor/barcode.js');
  const wasm = new URL('./vendor/zxing_reader.wasm', import.meta.url).href;
  mod.setZXingModuleOverrides({locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasm : prefix + path)});
  return new mod.BarcodeDetector({formats: FORMATS});
}
const detector = () => (detectorPromise ||= createDetector());

// Cherche un code valide dans une image (vidéo, canevas, photo).
async function readCodes(source) {
  const codes = await (await detector()).detect(source);
  return codes.map(c => c.rawValue).find(validBarcode) || null;
}

// Recadre le centre de l’image : le code y est plus gros, la lecture plus rapide et plus fiable.
function crop(source, sw, sh, {ratio = 0.86, max = 1600, rotate = false} = {}) {
  const full = ratio >= 1,
    w = full ? sw : Math.round(sw * ratio),
    h = full ? sh : Math.round(Math.min(sh * ratio, sw * ratio * 0.75));
  const scale = Math.min(1, max / Math.max(w, h)),
    cw = Math.round(w * scale),
    ch = Math.round(h * scale);
  const canvas = document.createElement('canvas');
  canvas.width = rotate ? ch : cw;
  canvas.height = rotate ? cw : ch;
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  if (rotate) {
    ctx.translate(ch / 2, cw / 2);
    ctx.rotate(Math.PI / 2);
    ctx.translate(-cw / 2, -ch / 2);
  }
  ctx.drawImage(source, (sw - w) / 2, (sh - h) / 2, w, h, 0, 0, cw, ch);
  return canvas;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

async function openCamera() {
  const base = {facingMode: {ideal: 'environment'}, width: {ideal: 1920}, height: {ideal: 1080}};
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {...base, advanced: [{focusMode: 'continuous'}]},
      audio: false
    });
  } catch (err) {
    if (err?.name === 'NotAllowedError') throw err;
    return navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: 'environment'}}, audio: false});
  }
}

// Démarre la caméra arrière et appelle onCode au premier code valide.
// Renvoie un contrôleur : arrêt, zoom, lampe et mise au point au toucher quand l’appareil les propose.
// Avec continuous, la caméra reste ouverte : chaque nouveau code est signalé (un même code est ignoré 2,5 s).
export async function startScan(video, onCode, {continuous = false} = {}) {
  if (!navigator.mediaDevices?.getUserMedia) throw Error('La caméra n’est pas disponible sur cet appareil.');
  const stream = await openCamera();
  const track = stream.getVideoTracks()[0];
  let stopped = false,
    timer = null,
    turn = 0,
    torch = false,
    last = '',
    lastAt = 0;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
  };
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  await video.play();
  const caps = track.getCapabilities?.() || {};
  const apply = c => track.applyConstraints({advanced: [c]}).catch(() => {});
  if (caps.focusMode?.includes('continuous')) await apply({focusMode: 'continuous'});
  const zoom = caps.zoom && caps.zoom.max > caps.zoom.min ? caps.zoom : null;
  // Un léger zoom permet de rester à bonne distance : l’objectif fait la mise au point et le code reste gros.
  const zoomLevels = zoom
    ? [...new Set([1, 1.5, 2, 3].map(z => clamp(z, zoom.min, zoom.max)))].filter(z => z <= zoom.max)
    : [];
  let zoomValue = track.getSettings?.().zoom ?? 1;
  if (zoom) {
    zoomValue = clamp(2, zoom.min, zoom.max);
    await apply({zoom: zoomValue});
  }
  await detector();
  const tick = async () => {
    if (stopped) return;
    try {
      const vw = video.videoWidth,
        vh = video.videoHeight;
      if (vw && vh) {
        // On alterne : centre recadré, image entière, centre tourné (code tenu à la verticale).
        const step = turn++ % 3;
        const source =
          step === 0
            ? crop(video, vw, vh)
            : step === 1
              ? video
              : crop(video, vw, vh, {ratio: 1, max: 1280, rotate: true});
        const hit = await readCodes(source);
        if (hit && !stopped && continuous) {
          if (hit !== last || Date.now() - lastAt > 2500) {
            last = hit;
            lastAt = Date.now();
            navigator.vibrate?.(30);
            onCode(hit);
          }
          timer = setTimeout(tick, 600);
          return;
        }
        if (hit && !stopped) {
          navigator.vibrate?.(30);
          stop();
          onCode(hit);
          return;
        }
      }
    } catch {
      /* image pas encore prête */
    }
    timer = setTimeout(tick, 120);
  };
  tick();
  return {
    stop,
    zoomLevels,
    get zoom() {
      return zoomValue;
    },
    setZoom: async value => {
      if (!zoom) return;
      zoomValue = clamp(value, zoom.min, zoom.max);
      await apply({zoom: zoomValue});
    },
    hasTorch: !!caps.torch,
    toggleTorch: async () => {
      torch = !torch;
      await apply({torch});
      return torch;
    },
    // Toucher l’image relance la mise au point à cet endroit (ou partout si l’appareil ne sait pas cibler).
    focusAt: async (x, y) => {
      const modes = caps.focusMode || [];
      if (caps.pointsOfInterest || modes.includes('single-shot')) {
        await apply({
          pointsOfInterest: [{x, y}],
          focusMode: modes.includes('single-shot') ? 'single-shot' : 'continuous'
        });
        if (modes.includes('continuous')) setTimeout(() => !stopped && apply({focusMode: 'continuous'}), 1500);
      } else if (modes.includes('continuous')) await apply({focusMode: 'continuous'});
    }
  };
}

// Lit un code-barres sur une photo prise avec l’appareil photo du téléphone
// (mise au point, macro et netteté gérées par l’appareil lui-même).
export async function readBarcodeImage(file) {
  const bitmap = await createImageBitmap(file);
  const {width: w, height: h} = bitmap;
  const attempts = [
    () => crop(bitmap, w, h, {ratio: 1, max: 2000}),
    () => crop(bitmap, w, h, {ratio: 0.6, max: 1600}),
    () => crop(bitmap, w, h, {ratio: 1, max: 1000}),
    () => crop(bitmap, w, h, {ratio: 1, max: 2000, rotate: true}),
    () => crop(bitmap, w, h, {ratio: 0.6, max: 1600, rotate: true})
  ];
  try {
    for (const make of attempts) {
      const hit = await readCodes(make()).catch(() => null);
      if (hit) return hit;
    }
    return null;
  } finally {
    bitmap.close?.();
  }
}

// Clé de contrôle EAN-8 / EAN-13 / UPC-A.
export function validBarcode(code) {
  const digits = String(code || '').trim();
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(digits)) return false;
  const nums = [...digits].map(Number),
    check = nums.pop();
  const sum = nums.reverse().reduce((s, n, i) => s + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

const num = v => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
const clean = v => Math.round(v * 10) / 10;

// Convertit une fiche Open Food Facts en aliment Fuel me (valeurs pour 100 g).
export function toFood(product, code) {
  if (!product) return null;
  const n = product.nutriments || {};
  const kcal = num(n['energy-kcal_100g']) ?? (num(n.energy_100g) !== null ? n.energy_100g / 4.184 : null);
  const brand = String(product.brands || '')
    .split(',')[0]
    .trim();
  const base = String(product.product_name_fr || product.product_name || '').trim();
  const serving = num(product.serving_quantity),
    pack = num(product.product_quantity);
  const values = {p: num(n.proteins_100g), c: num(n.carbohydrates_100g), f: num(n.fat_100g)};
  return {
    name: [base || 'Produit ' + code, brand && !base.toLowerCase().includes(brand.toLowerCase()) ? brand : '']
      .filter(Boolean)
      .join(' — ')
      .slice(0, 100),
    p: values.p === null ? null : clean(values.p),
    c: values.c === null ? null : clean(values.c),
    f: values.f === null ? null : clean(values.f),
    kcal: kcal === null ? null : Math.round(kcal),
    unit: serving ? 'portion' : pack ? 'paquet' : 'portion',
    grams: clean(serving || pack || 100),
    ...(pack ? {packG: clean(pack)} : {}),
    source: `Open Food Facts · ${code}`,
    barcode: code,
    complete: [values.p, values.c, values.f, kcal].every(v => v !== null)
  };
}

export async function lookupBarcode(code) {
  const fields = 'product_name,product_name_fr,brands,nutriments,product_quantity,serving_quantity';
  const res = await fetch(
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=${fields}`
  );
  if (!res.ok && res.status !== 404) throw Error('Open Food Facts ne répond pas. Réessaie dans un instant.');
  const data = await res.json().catch(() => ({}));
  return data.status === 1 ? toFood(data.product, code) : null;
}
