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

// Démarre la caméra arrière et appelle onCode au premier code valide. Renvoie une fonction d’arrêt.
export async function startScan(video, onCode) {
  if (!navigator.mediaDevices?.getUserMedia) throw Error('La caméra n’est pas disponible sur cet appareil.');
  const stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: 'environment'}}, audio: false});
  let stopped = false,
    timer = null;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
  };
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  await video.play();
  const reader = await detector();
  const tick = async () => {
    if (stopped) return;
    try {
      const codes = await reader.detect(video);
      const hit = codes.map(c => c.rawValue).find(validBarcode);
      if (hit) {
        stop();
        onCode(hit);
        return;
      }
    } catch {
      /* image pas encore prête */
    }
    timer = setTimeout(tick, 220);
  };
  tick();
  return stop;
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
