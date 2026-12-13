import {nutrition} from './engine.js';
import {nutrients} from './portions-journal.js';

export const bands = [
  {key: 'p', label: 'Protéines', weight: 40, low: 0.9, high: 1.1},
  {key: 'c', label: 'Glucides', weight: 30, low: 0.85, high: 1.15},
  {key: 'f', label: 'Lipides', weight: 30, low: 0.85, high: 1.15}
];

export function macroProgress(total, target, band) {
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(target) || target <= 0) return null;
  const ratio = total / target;
  const inside = ratio >= band.low - 1e-10 && ratio <= band.high + 1e-10;
  const distance = Math.max(0, band.low - ratio, ratio - band.high);
  return {inside, points: band.weight * Math.max(0, 1 - distance / band.low)};
}

export function dayScore(total, target) {
  const values = bands.map(b => macroProgress(total?.[b.key], target?.[b.key], b));
  return values.every(Boolean) ? Math.round(values.reduce((sum, v) => sum + v.points, 0)) : null;
}

export function dayTotals(meals, profile, date, skip = new Set()) {
  const empty = () => ({kcal: 0, p: 0, c: 0, f: 0});
  const consumed = empty(),
    projected = empty();
  let pending = 0,
    eaten = 0;
  for (const {key, payload: m} of meals) {
    if (m.profile !== profile || m.date !== date || skip.has(key)) continue;
    if (m.status === 'consumed') eaten++;
    else pending++;
    for (const k of nutrients) {
      const value = Number.isFinite(m.n?.[k]) ? m.n[k] : null;
      projected[k] = projected[k] === null || value === null ? null : projected[k] + value;
      if (m.status === 'consumed') consumed[k] = consumed[k] === null || value === null ? null : consumed[k] + value;
    }
  }
  return {consumed, projected, pending, eaten};
}

export function targetReached(value, target) {
  if (!Number.isFinite(value) || value < 0 || !Number.isFinite(target) || target <= 0) return null;
  // Absorbe uniquement les erreurs d’arrondi des additions en virgule flottante.
  return value >= target - Number.EPSILON * Math.max(1, target) * 8;
}

export function newMilestones(before, after, targets) {
  const reached = (total, b) => targetReached(total?.[b.key], targets?.[b.key]);
  const crossed = bands.filter(b => reached(before, b) === false && reached(after, b) === true);
  const keys = crossed.map(b => b.key);
  if (crossed.length && bands.every(b => reached(after, b))) keys.push('all');
  return keys;
}

export function snapshotLine(line, food) {
  const per100 = Object.fromEntries(nutrients.map(k => [k, food[k] ?? null]));
  return {...line, name: food.name, per100, measure: {grams: food.grams, unit: food.unit, step: food.step}};
}

export function mealVariant(meal, included, foods) {
  const source = meal.originalLines || meal.lines || [];
  const originalLines = source.map((line, index) => {
    const food = foods.find(f => f.id === line.id);
    const saved = line.per100 || !food ? line : {...snapshotLine(line, food), ...line};
    return {...saved, originalIndex: index};
  });
  const lines = originalLines.filter((_, index) => included.has(index));
  if (!lines.some(l => l.g > 0)) throw Error('Garde au moins un ingrédient avec une quantité positive.');
  if (lines.some(l => !l.per100 || nutrients.some(k => !Number.isFinite(l.per100[k])))) {
    throw Error('Il manque des valeurs nutritionnelles pour un ingrédient conservé.');
  }
  return {
    ...meal,
    originalLines,
    lines,
    n: nutrition(
      lines,
      lines.map(l => ({id: l.id, ...l.per100}))
    ),
    nutritionVersion: 6
  };
}
