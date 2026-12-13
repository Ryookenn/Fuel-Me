// Logique pure de l’écran « Aujourd’hui » : moment de la journée, rappels, séries, stock.
export const slotOrder = ['breakfast', 'lunch', 'snack', 'dinner'];
// Heure (en minutes) après laquelle un repas prévu non validé mérite un rappel.
export const slotDeadline = {breakfast: 10 * 60 + 30, lunch: 14 * 60 + 30, snack: 17 * 60 + 30, dinner: 21 * 60 + 30};

export function minutesOf(date) {
  return date.getHours() * 60 + date.getMinutes();
}

// Le repas « du moment » selon l’heure locale.
export function slotNow(date = new Date()) {
  const m = minutesOf(date);
  return slotOrder.find(s => m < slotDeadline[s]) || 'dinner';
}

// Repas prévus aujourd’hui dont l’heure est passée sans validation.
export function overdueMeals(meals, profile, date, now = new Date()) {
  const m = minutesOf(now);
  return meals.filter(
    ({payload: p}) =>
      p.profile === profile &&
      p.date === date &&
      p.status !== 'consumed' &&
      p.entryType !== 'extra' &&
      slotDeadline[p.slot] !== undefined &&
      m >= slotDeadline[p.slot]
  );
}

// Nombre de jours consécutifs (jusqu’à hier, ou aujourd’hui s’il est déjà réussi) au-dessus du seuil.
export function streak(scores, today, threshold = 80) {
  const day = d => {
    const x = new Date(d + 'T12:00:00');
    return x;
  };
  const iso = x =>
    `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  let count = scores.get(today) >= threshold ? 1 : 0;
  const cursor = day(today);
  for (;;) {
    cursor.setDate(cursor.getDate() - 1);
    const s = scores.get(iso(cursor));
    if (!(s >= threshold)) return count;
    count++;
  }
}

// Les 7 dates qui finissent à `today` (incluse), de la plus ancienne à la plus récente.
export function lastDays(today, n = 7) {
  const out = [],
    d = new Date(today + 'T12:00:00');
  for (let i = n - 1; i >= 0; i--) {
    const x = new Date(d);
    x.setDate(d.getDate() - i);
    out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`);
  }
  return out;
}

// Nouvelles quantités de stock après un repas : seuls les stocks connus sont déduits, jamais sous zéro.
export function stockDeductions(lines, stockFor) {
  const used = new Map();
  for (const l of lines || [])
    if (l.id !== 'water' && Number.isFinite(l.g) && l.g > 0) used.set(l.id, (used.get(l.id) || 0) + l.g);
  const out = [];
  for (const [id, g] of used) {
    const own = stockFor(id);
    if (!own?.selected || !Number.isFinite(own.quantityG)) continue;
    const next = Math.max(0, Math.round((own.quantityG - g) * 1000) / 1000);
    out.push({id, before: own.quantityG, after: next});
  }
  return out;
}

// Idées pour le moment de la journée : recettes faisables, adaptées au créneau, protéinées d’abord.
export function momentIdeas(recipes, slot, isFeasible, proteinOf, limit = 3) {
  const kind = slot === 'breakfast' ? 'breakfast' : slot === 'snack' ? 'snack' : 'main';
  return recipes
    .filter(r => r.kind === kind && isFeasible(r))
    .map(r => ({r, p: proteinOf(r)}))
    .sort((a, b) => b.p - a.p)
    .slice(0, limit)
    .map(x => x.r);
}
