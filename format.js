// Affichage des nombres à la française : virgule décimale, arrondis lisibles.
const nf = new Map();
function formatter(digits) {
  if (!nf.has(digits)) nf.set(digits, new Intl.NumberFormat('fr-FR', {maximumFractionDigits: digits}));
  return nf.get(digits);
}
// Nombre quelconque, '—' si inconnu.
export function fmt(value, digits = 0, empty = '—') {
  const n = Number(value);
  return value === null || value === undefined || value === '' || !Number.isFinite(n)
    ? empty
    : formatter(digits).format(n);
}
// Grammes de macros : entier dès 10 g, une décimale en dessous.
export function fmtG(value, empty = '—') {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) return empty;
  return fmt(n, Math.abs(n) >= 10 ? 0 : 1);
}
// Énergie : toujours entière.
export const fmtKcal = (value, empty = '—') => fmt(value, 0, empty);
