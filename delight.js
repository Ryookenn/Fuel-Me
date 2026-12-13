// Petits plaisirs : retour haptique, éclats, chiffres et anneaux animés, messages du jour, bilan de semaine.
// Tout est natif (aucune bibliothèque) et s’efface si le téléphone demande de réduire les animations.
import {fmt, fmtG, fmtKcal} from './format.js';

export const calm = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Vibration courte : Android uniquement (Safari sur iPhone ne la propose pas).
export function haptic(pattern = 12) {
  if (calm()) return;
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* non disponible */
  }
}

// Éclat de petites pastilles autour d’un élément (validation d’un repas).
export function burst(el, {count = 14, colors = ['#e7794b', '#517d63', '#d99546', '#ad87aa', '#ffc268']} = {}) {
  if (!el || calm()) return;
  const r = el.getBoundingClientRect(),
    layer = document.createElement('div');
  layer.className = 'burst';
  layer.style.left = r.left + r.width / 2 + 'px';
  layer.style.top = r.top + r.height / 2 + 'px';
  for (let i = 0; i < count; i++) {
    const dot = document.createElement('i'),
      angle = (Math.PI * 2 * i) / count + Math.random() * 0.4,
      dist = 34 + Math.random() * 34;
    dot.style.setProperty('--x', Math.cos(angle) * dist + 'px');
    dot.style.setProperty('--y', Math.sin(angle) * dist + 'px');
    dot.style.background = colors[i % colors.length];
    if (i % 3 === 0) dot.style.borderRadius = '2px';
    layer.append(dot);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 900);
}

// Pluie de confettis légère, sans bloquer l’écran.
export function sprinkle(count = 46) {
  if (calm()) return;
  const layer = document.createElement('div'),
    colors = ['#ffc268', '#d8fa99', '#ff8a66', '#87dfc6', '#e7794b'];
  layer.className = 'sprinkle';
  layer.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < count; i++) {
    const p = document.createElement('i');
    p.style.left = Math.random() * 100 + '%';
    p.style.background = colors[i % colors.length];
    p.style.setProperty('--delay', Math.random() * 0.5 + 's');
    p.style.setProperty('--drift', Math.random() * 140 - 70 + 'px');
    p.style.setProperty('--spin', Math.round(Math.random() * 720 - 360) + 'deg');
    layer.append(p);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 2600);
}

// Mémoire des dernières valeurs affichées : chiffres et anneaux partent de là où ils étaient.
const memory = new Map();
const formats = {kcal: v => fmtKcal(v), g: v => fmtG(v), int: v => fmt(v)};

export function animateNumbers(root) {
  for (const el of root.querySelectorAll('[data-count]')) {
    const key = el.dataset.key,
      target = Number(el.dataset.count),
      format = formats[el.dataset.fmt] || formats.int;
    if (!Number.isFinite(target)) continue;
    const from = memory.has('n:' + key) ? memory.get('n:' + key) : 0;
    memory.set('n:' + key, target);
    if (calm() || from === target) {
      el.textContent = format(target);
      continue;
    }
    const start = performance.now(),
      duration = 700;
    const step = now => {
      const t = Math.min(1, (now - start) / duration),
        eased = 1 - Math.pow(1 - t, 3);
      el.textContent = format(from + (target - from) * eased);
      if (t < 1 && el.isConnected) requestAnimationFrame(step);
    };
    el.textContent = format(from);
    requestAnimationFrame(step);
  }
}

export function animateRings(root) {
  for (const circle of root.querySelectorAll('.ring-value[data-key]')) {
    const key = 'r:' + circle.dataset.key,
      target = Number(circle.getAttribute('stroke-dashoffset')),
      full = Number(circle.getAttribute('stroke-dasharray'));
    const from = memory.has(key) ? memory.get(key) : full;
    memory.set(key, target);
    if (calm() || from === target) continue;
    circle.style.transition = 'none';
    circle.style.strokeDashoffset = from;
    circle.getBoundingClientRect();
    requestAnimationFrame(() => {
      circle.style.transition = '';
      circle.style.strokeDashoffset = target;
    });
  }
}

// Un mot du jour : stable pour la journée, adapté à l’heure et à l’avancée.
const pick = (list, seed) => list[Math.abs(seed) % list.length];
const hash = text => [...String(text)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);

export function dailyMessage({date, hour, eaten, pending, score, series}) {
  const seed = hash(date);
  if (score !== null && score >= 90)
    return pick(['Journée exemplaire. Savoure.', 'Tout est aligné aujourd’hui.', 'Du grand art nutritionnel.'], seed);
  if (score !== null && score >= 80)
    return pick(
      ['Belle journée, continue comme ça.', 'Tu tiens le rythme, bravo.', 'Solide. Le corps te dit merci.'],
      seed
    );
  if (series >= 3 && !eaten)
    return pick([`${series} jours d’affilée : on garde la flamme ?`, `Série de ${series} jours. Tu remets ça ?`], seed);
  if (eaten && score !== null && score >= 60)
    return pick(
      ['Tu y es presque, encore un petit effort.', 'Belle lancée : garde le cap ce soir.', 'Plus très loin des 80 !'],
      seed
    );
  if (eaten)
    return pick(
      ['C’est lancé. Un repas après l’autre.', 'Bien parti pour aujourd’hui.', 'Chaque repas validé compte.'],
      seed
    );
  if (pending && hour < 11)
    return pick(['Ta journée est prête, il n’y a plus qu’à la vivre.', 'Le planning est prêt. Bon appétit !'], seed);
  if (pending) return 'Tes repas t’attendent : valide-les d’un geste.';
  if (hour < 11) return pick(['Nouvelle journée, nouvelles envies.', 'On commence par un bon petit-déj ?'], seed);
  if (hour < 18) return pick(['Qu’est-ce qui te ferait plaisir ?', 'Une idée de repas ? Regarde plus bas.'], seed);
  return pick(['Un bon dîner pour finir en beauté ?', 'Encore le temps de bien terminer la journée.'], seed);
}

// Bilan d’une semaine (lundi → dimanche) à partir des scores quotidiens.
export function weekRecap(days, scores, mealsDone) {
  const values = days.map(d => scores.get(d)).filter(v => v !== undefined && v !== null);
  if (!values.length) return null;
  const best = days.reduce((b, d) => (scores.has(d) && (b === null || scores.get(d) > scores.get(b)) ? d : b), null);
  return {
    average: Math.round(values.reduce((s, v) => s + v, 0) / values.length),
    tracked: values.length,
    good: values.filter(v => v >= 80).length,
    best,
    bestScore: best ? scores.get(best) : null,
    meals: mealsDone
  };
}
