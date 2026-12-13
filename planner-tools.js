import {bands, macroProgress} from './daily-review.js';

export const measures = [
  'portion',
  'pièce',
  'pot',
  'biscuit',
  'tranche',
  'cuillère à soupe',
  'cuillère à café',
  'poignée',
  'verre',
  'bol',
  'dose',
  'sachet',
  'barre'
];
export const metrics = [{key: 'kcal', label: 'Énergie', unit: 'kcal'}, ...bands.map(b => ({...b, unit: 'g'}))];

export function weekTargets(dates, goalsForDate) {
  const days = dates.map(goalsForDate);
  const totals = {};
  for (const {key} of metrics) {
    const values = days.map(d => d?.targets?.[key]);
    totals[key] = values.every(v => Number.isFinite(v) && v > 0) ? values.reduce((a, b) => a + b, 0) : null;
  }
  return {totals, estimated: days.some(d => d?.estimated)};
}

export function targetStatus(value, goal, metric) {
  if (!Number.isFinite(value) || !Number.isFinite(goal) || goal <= 0) return 'Indisponible';
  if (metric.key === 'kcal') {
    const gap = Math.round(value) - Math.round(goal);
    return gap === 0 ? 'Cible atteinte' : gap > 0 ? 'Au-dessus' : 'En dessous';
  }
  return macroProgress(value, goal, metric).inside ? 'Dans la zone cible' : value < goal ? 'En dessous' : 'Au-dessus';
}
