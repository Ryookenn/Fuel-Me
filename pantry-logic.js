// Logique du frigo : niveaux, seuils, péremption, courses et va-et-vient du stock avec les repas.
// Module pur (aucun accès à l’écran ni au réseau) pour pouvoir le tester.
const round3 = v => Math.round(v * 1000) / 1000;
const known = q => q !== null && q !== undefined && Number.isFinite(Number(q)) && Number(q) >= 0;

// Jours entre deux dates ISO (AAAA-MM-JJ), négatif si dépassé.
export function daysUntil(date, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  return Math.round((Date.parse(date + 'T12:00:00Z') - Date.parse(today + 'T12:00:00Z')) / 86400000);
}

// Une mesure de l’aliment (un œuf, une portion…) : le pas des boutons − / +.
export function measureG(food) {
  const g = Number(food?.grams);
  return Number.isFinite(g) && g > 0 ? round3(g) : 100;
}

// Seuil « il en reste peu » : choisi par l’utilisateur, sinon une mesure.
export function lowThreshold(food, item) {
  return known(item?.lowG) ? Number(item.lowG) : measureG(food);
}

// État lisible d’un aliment dans une cuisine.
export function stockState(food, item, today) {
  const inStock = item?.selected === true;
  const qty = inStock && known(item?.quantityG) ? Number(item.quantityG) : inStock ? null : 0;
  const low = lowThreshold(food, item);
  const full = Math.max(Number(item?.fullG) || 0, qty || 0, low * 3);
  const daysLeft = inStock && item?.expires ? daysUntil(item.expires, today) : null;
  return {
    inStock,
    qty,
    known: qty !== null,
    low,
    isLow: inStock && qty !== null && qty <= low,
    ratio: qty === null ? null : Math.max(0, Math.min(1, qty / full)),
    daysLeft,
    expiring: daysLeft !== null && daysLeft <= 2,
    habitual: !!item?.habitual
  };
}

// Nouvel état après un ajout ou un retrait (en grammes). Un stock inconnu reste inconnu, sauf s’il était vide.
export function applyDelta(item, food, deltaG, {at = new Date().toISOString(), profile, setFull = false} = {}) {
  const base = item || {profile, foodId: food.id, selected: false};
  const wasKnown = !base.selected || known(base.quantityG);
  if (!wasKnown) return {...base, selected: deltaG > 0 ? true : base.selected, habitual: true};
  const before = base.selected ? Number(base.quantityG) || 0 : 0;
  const after = Math.max(0, round3(before + deltaG));
  const next = {
    ...base,
    selected: after > 0,
    habitual: true,
    quantityG: after,
    quantityUpdatedAt: at
  };
  if (after > (Number(base.fullG) || 0) || setFull) next.fullG = after;
  if (after === 0) delete next.expires;
  return next;
}

// Quantités d’un repas, regroupées par aliment (l’eau n’est jamais suivie).
function usedBy(meal) {
  const used = new Map();
  for (const l of meal?.lines || [])
    if (l.id !== 'water' && Number.isFinite(l.g) && l.g > 0) used.set(l.id, (used.get(l.id) || 0) + l.g);
  return used;
}

// Ce qu’un repas retire réellement du stock : seulement les aliments dont la quantité est connue,
// et jamais plus que ce qu’il reste. Le résultat est gardé sur le repas pour pouvoir le rendre à l’identique.
export function deductionFor(meal, stockFor) {
  const out = [];
  for (const [id, g] of usedBy(meal)) {
    const own = stockFor(id);
    if (!own?.selected || !known(own.quantityG)) continue;
    const taken = round3(Math.min(Number(own.quantityG), g));
    if (taken > 0) out.push({id, g: taken});
  }
  return out;
}

// Passage d’un repas d’un état à l’autre : que faut-il retirer ou rendre au stock ?
// - validé (et déduction voulue) → on retire et on note ce qui a été retiré ;
// - dévalidé, supprimé → on rend exactement ce qui avait été retiré.
export function mealStockMove(before, after, stockFor, {deduct = false} = {}) {
  const wasEaten = before?.status === 'consumed',
    isEaten = after?.status === 'consumed';
  const already = Array.isArray(before?.deducted) ? before.deducted : [];
  if (isEaten && wasEaten) return {deltas: [], deducted: already};
  if (!isEaten && already.length) return {deltas: already.map(x => ({id: x.id, g: x.g})), deducted: []};
  if (isEaten && !wasEaten && deduct) {
    const taken = deductionFor(after, stockFor);
    return {deltas: taken.map(x => ({id: x.id, g: -x.g})), deducted: taken};
  }
  return {deltas: [], deducted: isEaten ? already : []};
}

// Aliments à racheter : déjà utilisés dans cette cuisine, et épuisés ou sous leur seuil.
export function restockIds(foods, itemFor, today) {
  return foods
    .filter(f => {
      const item = itemFor(f.id);
      if (!item?.habitual) return false;
      const s = stockState(f, item, today);
      return !s.inStock || s.isLow;
    })
    .map(f => f.id);
}

// Liste de courses unifiée : besoins du planning, aliments à racheter, ajouts à la main.
// needs : [{id, toBuyG}] ; restock : [id] ; manual : {clé: {foodId?, text?, g?, addedAt}}
export function shoppingList({needs = [], restock = [], manual = {}, checked = {}, hidden = {}}) {
  const rows = new Map();
  const add = (key, data) => {
    if (hidden[key]) return;
    const prev = rows.get(key);
    rows.set(
      key,
      prev ? {...prev, g: prev.g ?? data.g, sources: [...new Set([...prev.sources, ...data.sources])]} : data
    );
  };
  for (const n of needs)
    if (n.toBuyG === null || n.toBuyG > 0) add(n.id, {key: n.id, foodId: n.id, g: n.toBuyG, sources: ['planning']});
  for (const id of restock) add(id, {key: id, foodId: id, g: null, sources: ['restock']});
  for (const [key, m] of Object.entries(manual)) {
    if (!m) continue;
    const id = m.foodId || null,
      k = id || key;
    const prev = rows.get(k);
    if (prev) rows.set(k, {...prev, sources: [...new Set([...prev.sources, 'manual'])], manualKey: key});
    else
      add(k, {
        key: k,
        foodId: id,
        text: m.text || '',
        g: known(m.g) ? Number(m.g) : null,
        sources: ['manual'],
        manualKey: key
      });
  }
  return [...rows.values()].map(r => ({...r, checked: !!checked[r.key]}));
}

// Recettes qui utilisent un aliment, les faisables d’abord.
export function recipesUsing(recipes, foodId, isFeasible) {
  return recipes
    .filter(r => r.lines?.some(l => l.id === foodId))
    .map(r => ({r, ok: !!isFeasible(r)}))
    .sort((a, b) => Number(b.ok) - Number(a.ok) || a.r.name.localeCompare(b.r.name, 'fr'))
    .map(x => x.r);
}
