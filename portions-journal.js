import {formatQuantity, isoDate, weekDates} from './engine.js';

export function decimal(value) {
  const clean = String(value ?? '')
    .trim()
    .replace(',', '.');
  return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(clean) ? Number(clean) : NaN;
}

export function bothUnits(grams, food) {
  const weight = grams.toLocaleString('fr-FR', {maximumFractionDigits: 2});
  return `${weight} g · ${formatQuantity(grams, food, false).amount}`;
}

export function splitBatch(lines, servings) {
  if (!Number.isSafeInteger(servings) || servings < 1) throw Error('Indique un nombre entier de portions.');
  const result = lines.map(({id, g}) => ({id, g: g / servings}));
  if (!result.some(l => l.g > 0) || result.some(l => !Number.isFinite(l.g) || l.g < 0 || l.g > 2000)) {
    throw Error('Vérifie les quantités. Chaque portion accepte jusqu’à 2 000 g par ingrédient.');
  }
  return result;
}

export function periodBounds(day, period) {
  const date = new Date(day + 'T12:00:00');
  const y = date.getFullYear(),
    m = date.getMonth();
  if (period === 'week') {
    const dates = weekDates(day);
    return [dates[0], dates[6]];
  }
  if (period === 'month') return [isoDate(new Date(y, m, 1)), isoDate(new Date(y, m + 1, 0))];
  if (period === 'year') return [isoDate(new Date(y, 0, 1)), isoDate(new Date(y, 11, 31))];
  return [day, day];
}

export const nutrients = ['kcal', 'p', 'c', 'f'];
const emptyTotals = () => ({kcal: 0, p: 0, c: 0, f: 0});
function addNutrients(total, values) {
  for (const k of nutrients) total[k] = total[k] !== null && Number.isFinite(values?.[k]) ? total[k] + values[k] : null;
}

export function consumptionReport(meals, profileId, from, to) {
  const totals = emptyTotals(),
    days = new Map();
  let count = 0;
  for (const {payload: meal} of meals) {
    if (meal.profile !== profileId || meal.status !== 'consumed' || meal.date < from || meal.date > to) continue;
    if (!days.has(meal.date)) days.set(meal.date, emptyTotals());
    addNutrients(days.get(meal.date), meal.n);
    addNutrients(totals, meal.n);
    count++;
  }
  return {totals, days, count};
}

export const normalizeSearch = text =>
  String(text)
    .toLocaleLowerCase('fr')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/œ/g, 'oe')
    .trim();
