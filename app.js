import {createClient} from './vendor/supabase.js';
import {measures, metrics, weekTargets, targetStatus} from './planner-tools.js';
import {bands, targetReached, dayScore, dayTotals, newMilestones, snapshotLine, mealVariant} from './daily-review.js';
import {icon} from './icons.js';
import {startScan, readBarcodeImage, validBarcode, lookupBarcode} from './barcode.js';
import {fmt, fmtG, fmtKcal} from './format.js';
import {haptic, burst, sprinkle, animateNumbers, animateRings, dailyMessage, weekRecap, calm} from './delight.js';
import {slotNow, overdueMeals, streak, lastDays, momentIdeas} from './today.js';
import {
  daysUntil,
  measureG,
  stockState,
  applyDelta,
  deductionFor,
  mealStockMove,
  restockIds,
  shoppingList,
  recipesUsing
} from './pantry-logic.js';
import {decimal, bothUnits, splitBatch, periodBounds, consumptionReport, normalizeSearch} from './portions-journal.js';
import {CONFIG} from './config.js';
import {FOODS, RECIPES} from './data.js';
import {
  nutrition,
  targets,
  mealTarget,
  feasible,
  round,
  isoDate,
  weekDates,
  useGrams,
  restoredPortion,
  shoppingNeeds,
  portion,
  portionStep,
  formatQuantity,
  stockKey,
  profileStock
} from './engine.js';
const $ = s => document.querySelector(s),
  e = s =>
    String(s ?? '').replace(
      /[&<>"']/g,
      c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]
    );
const catalogImage = u => /^\.\/images\/recipes\/[a-z\d_-]+\.webp$/.test(u);
const safeURL = u => {
  try {
    if (catalogImage(u)) return new URL(u, document.baseURI).href;
    const x = new URL(u);
    return x.protocol === 'https:' ? x.href : '';
  } catch {
    return '';
  }
};
const app = $('#app'),
  modal = $('#modal');
let db,
  session,
  members = [],
  rows = [],
  foods = [],
  recipes = [],
  stock = new Set(),
  route = 'today',
  active = '',
  search = '',
  foodSearch = '',
  filters = new Set(),
  detail = null,
  polling = false,
  editing = false;
let day = isoDate(),
  slot = 'dinner',
  timer,
  refreshBusy = false,
  lastFocus = null;
let dataSignature = '',
  lastChanged = true;
const signedPhotos = new Map();
let pantryView = 'available',
  undoTask = null,
  writeState = 'À jour',
  unitModes = {};
let recipeKind = 'all',
  proteinFilter = 'all',
  sortOrder = 'default',
  visibleLimit = 24;
const labels = {breakfast: 'Petit déjeuner', lunch: 'Déjeuner', dinner: 'Dîner', snack: 'Collation'};
const num = (fd, k) => decimal(fd.get(k) || 0);
const list = kind => rows.filter(x => x.kind === kind);
const row = (kind, key) => rows.find(x => x.kind === kind && x.key === key);
const payload = (kind, key) => row(kind, key)?.payload;
const name = id => payload('profile', id)?.name || members.find(m => m.user_id === id)?.display_name || 'Profil';
const profile = id => payload('profile', id);
function daily(id = active) {
  try {
    return targets(profile(id) || {});
  } catch {
    return null;
  }
}
function toast(text) {
  clearTimeout(timer);
  if (modal.open) {
    if (!modal.querySelector('.dialog-feedback'))
      modal.insertAdjacentHTML('beforeend', '<div class="dialog-feedback" role="status" aria-live="polite"></div>');
    const message = modal.querySelector('.dialog-feedback');
    message.textContent = text;
    message.hidden = false;
    timer = setTimeout(() => {
      if (message.isConnected) message.hidden = true;
    }, 5500);
  } else {
    $('#toast').textContent = text;
    $('#toast').style.display = 'block';
    timer = setTimeout(() => ($('#toast').style.display = 'none'), 5000);
  }
}
function fail(err) {
  console.error(err);
  toast(err.message || 'Une erreur est survenue.');
  if (retryWrite && modal.open)
    modal
      .querySelector('.dialog-feedback')
      ?.insertAdjacentHTML('beforeend', '<button data-action="retry-write">Réessayer l’enregistrement</button>');
}
function assertOnline() {
  if (!navigator.onLine) throw Error('Connexion nécessaire : aucune modification hors ligne n’est enregistrée.');
}
function checked(result) {
  if (result.error) throw result.error;
  return result.data;
}
let stickerOwner = '',
  stickerUrls = [];
async function loadStickers() {
  const owner = session?.user.id;
  if (!owner || (owner === stickerOwner && stickerUrls.length === 2)) return;
  const {data, error} = await db
    .from('fuel_stickers')
    .select('position,webp')
    .eq('space_id', CONFIG.space)
    .order('position');
  if (error || session?.user.id !== owner) return;
  stickerUrls = (data || [])
    .filter(s => /^[A-Za-z0-9+/]+=*$/.test(s.webp))
    .map(s => 'data:image/webp;base64,' + s.webp);
  stickerOwner = owner;
}
async function reload() {
  if (refreshBusy) return;
  refreshBusy = true;
  try {
    const [a, b] = await Promise.all([db.from('fuel_members').select('*').eq('space_id', CONFIG.space), loadItems()]);
    const nextMembers = checked(a) || [],
      nextRows = checked(b) || [];
    const signature = JSON.stringify([nextMembers, nextRows]);
    lastChanged = signature !== dataSignature;
    dataSignature = signature;
    members = nextMembers;
    rows = nextRows;
    if (!members.length) throw Error('Cet utilisateur n’a pas accès à Fuel me. Vérifie les deux emails du script SQL.');
    if (!members.some(m => m.user_id === active)) active = session.user.id;
    if (!members.some(m => m.user_id === active)) active = members[0].user_id;
    localStorage.setItem('fuel-profile', active);
    foods = foodsFor(active);
    recipes = mergeRecipes().filter(r => !r.hidden);
    await Promise.all([seedPastGoals(), loadStickers()]);
    await ensureProfileStock(active);
    stock = profileStock(foods.filter(isIngredient), rows, active);
  } finally {
    refreshBusy = false;
  }
}

async function loadItems() {
  const all = [];
  for (let from = 0; ; from += 500) {
    const result = await db
      .from('fuel_items')
      .select('*')
      .eq('space_id', CONFIG.space)
      .order('kind')
      .order('key')
      .range(from, from + 499);
    if (result.error) return result;
    all.push(...result.data);
    if (result.data.length < 500) return {data: all};
  }
}
async function ensureProfileStock(profileId) {
  const marker = stockKey(profileId, '__initialized');
  if (row('stock', marker)) return;
  assertOnline();
  const previous = profileStock(foods.filter(isIngredient), rows, profileId);
  const initial = foods.filter(isIngredient).map(f => ({
    space_id: CONFIG.space,
    kind: 'stock',
    key: stockKey(profileId, f.id),
    payload: {profile: profileId, foodId: f.id, selected: previous.has(f.id)}
  }));
  initial.push({space_id: CONFIG.space, kind: 'stock', key: marker, payload: {profile: profileId, initialized: true}});
  checked(await db.from('fuel_items').upsert(initial, {onConflict: 'space_id,kind,key', ignoreDuplicates: true}));
  rows = checked(await loadItems());
}
function mergeRecipes() {
  const base = new Map(RECIPES.map(r => [r.id, r]));
  for (const item of list('recipe')) {
    const initial = base.get(item.key),
      own = {...item.payload};
    if (
      own.photo?.startsWith('https://images.unsplash.com/photo-') &&
      (own.photoCredit?.startsWith('Photo d’ambiance Unsplash') || own.photoPath)
    ) {
      own.photo = initial?.photo || '';
      if (!own.photoPath) own.photoCredit = initial?.photoCredit || '';
    }
    const signature = ls =>
      (ls || [])
        .map(l => l.id)
        .sort()
        .join('|');
    const same = initial && signature(initial.lines) === signature(own.lines);
    const steps = own.steps?.length ? own.steps : same ? initial.steps : [];
    base.set(item.key, {
      ...initial,
      ...own,
      id: item.key,
      kind: own.kind || 'main',
      steps,
      rest: own.rest ?? (same ? initial.rest : 0),
      tags: own.tags || []
    });
  }
  return [...base.values()];
}

// Les surcharges « profil:aliment » ne concernent que ce profil ; les autres sont partagées.
const ownFoodKey = (profileId, foodId) => profileId + ':' + foodId;
function foodsFor(profileId) {
  const all = list('food'),
    shared = all.filter(x => !x.key.includes(':')),
    own = all
      .filter(x => x.key.startsWith(profileId + ':'))
      .map(x => ({...x, key: x.key.slice(profileId.length + 1), own: true}));
  return merge(FOODS, [...shared, ...own]);
}
function merge(base, overrides) {
  const m = new Map(base.map(x => [x.id, x]));
  overrides.forEach(x => {
    const b = m.get(x.key);
    m.set(x.key, {
      ...b,
      ...x.payload,
      id: x.key,
      ownOverride: !!x.own,
      sharedOverride: !x.own,
      kcal: x.payload.kcal ?? null,
      category: x.payload.category === 'Épices' ? 'Basiques' : x.payload.category,
      energySource: x.payload.kcal == null ? 'Valeur énergétique à renseigner' : x.payload.source
    });
  });
  return [...m.values()];
}
async function saveRaw(kind, key, data) {
  assertOnline();
  const old = row(kind, key);
  let result;
  if (old) {
    result = await db
      .from('fuel_items')
      .update({payload: data, rev: old.rev + 1})
      .eq('space_id', CONFIG.space)
      .eq('kind', kind)
      .eq('key', key)
      .eq('rev', old.rev)
      .select();
  } else {
    result = await db.from('fuel_items').insert({space_id: CONFIG.space, kind, key, payload: data}).select();
  }
  if (result.error?.code === '23505') {
    await reload();
    throw Error('Modifié sur un autre appareil. Réessaie après actualisation.');
  }
  const changed = checked(result);
  if (!changed?.length) {
    await reload();
    throw Error('Modification concurrente : actualise avant de réessayer.');
  }
  rows = rows.filter(x => !(x.kind === kind && x.key === key)).concat(changed);
}
async function removeRaw(kind, key) {
  const old = row(kind, key);
  if (!old) return;
  assertOnline();
  const r = checked(
    await db
      .from('fuel_items')
      .delete()
      .eq('space_id', CONFIG.space)
      .eq('kind', kind)
      .eq('key', key)
      .eq('rev', old.rev)
      .select()
  );
  if (!r?.length) {
    await reload();
    throw Error('Cette donnée a changé. Actualise et réessaie.');
  }
  rows = rows.filter(x => !(x.kind === kind && x.key === key));
}

const signed = n => `${n > 0 ? '+' : ''}${round(n, 1)}`;
function hydratePhotos(root) {
  root.querySelectorAll('img').forEach(img => {
    img.onerror = () => {
      img.hidden = true;
    };
    img.onload = () => {
      img.hidden = false;
    };
    const path = img.dataset.photo;
    if (!path) return;
    const cached = signedPhotos.get(path);
    if (cached && cached.until > Date.now()) {
      img.src = cached.url;
      return;
    }
    db.storage
      .from('fuel-me-photos')
      .createSignedUrl(path, 3600)
      .then(r => {
        if (!r.error) {
          signedPhotos.set(path, {url: r.data.signedUrl, until: Date.now() + 3300000});
          if (img.isConnected) img.src = r.data.signedUrl;
        }
      });
  });
}

function targetForm(t) {
  return `<div class="macro-inputs">${[
    ['p', 'Protéines'],
    ['c', 'Glucides'],
    ['f', 'Lipides']
  ]
    .map(
      ([k, label]) =>
        `<label>${label} (g / 100 g)<input name="${k}" type="text" data-decimal inputmode="decimal" data-min="0" data-max="100" step="any" value="${t[k] ?? ''}" required></label>`
    )
    .join(
      ''
    )}</div><label>Énergie (kcal / 100 g)<input name="kcal" type="text" data-decimal inputmode="decimal" data-min="0" data-max="1000" step=".1" value="${t.kcal ?? ''}" required placeholder="Valeur kcal de l’étiquette"></label>`;
}
function macros(n) {
  return `<div class="nutri"><div class="metric metric-energy"><span>${icon('flame')}Énergie</span><strong>${n.kcal == null ? 'À renseigner' : fmtKcal(n.kcal)}<small> kcal</small></strong></div>${[
    ['p', 'Protéines'],
    ['c', 'Glucides'],
    ['f', 'Lipides']
  ]
    .map(
      ([k, label]) =>
        `<div class="metric metric-${k}"><span><i class="macro-dot"></i>${label}</span><strong>${n[k] == null ? 'Inconnu' : fmtG(n[k])}<small> g</small></strong></div>`
    )
    .join(
      ''
    )}</div>${n.missingEnergy?.length ? `<p class="notice">Kcal/100 g à compléter : ${e(n.missingEnergy.map(id => foods.find(f => f.id === id)?.name || id).join(', '))}. Va dans Aliments → Gérer calories et mesures.</p>` : ''}`;
}

let sheetGen = 0;
function open(html) {
  sheetGen++;
  modal.classList.remove('is-closing');
  stopCamera();
  if (!modal.open) lastFocus = document.activeElement;
  editing = true;
  modal.innerHTML = `<button type="button" class="close icon-button" data-action="close" aria-label="Fermer">${icon('close')}</button><div class="modal-content">${html}</div>`;
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
}

function close() {
  modal.close();
  editing = false;
  detail = null;
}
modal.addEventListener('close', () => {
  stopCamera();
  if (modal.open) return;
  if (restockLog.length && route === 'pantry') {
    restockLog = [];
    pantry();
  }
  editing = false;
  detail = null;
  lastFocus?.focus?.();
});
modal.addEventListener('click', ev => {
  if (ev.target === modal) {
    const r = modal.getBoundingClientRect();
    if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeSheet();
  }
});

let navShown = '';
function shell() {
  document.body.dataset.auth = 'yes';
  const current = {
    today: 'Aujourd’hui',
    ideas: 'À la carte',
    pantry: 'Mes aliments',
    favorites: 'Mes favoris',
    planner: 'Mon planning',
    profiles: 'Nos profils'
  }[route];
  $('#account').innerHTML =
    `<label class="global-profile"><span class="sr">Cuisine et profil</span><select id="global-profile" aria-label="Cuisine et profil">${members.map(m => `<option value="${m.user_id}" ${active === m.user_id ? 'selected' : ''}>Chez ${e(name(m.user_id))}</option>`).join('')}</select></label><button class="connection-status" id="save-status" type="button" aria-label="État de l’enregistrement. Cliquer pour réessayer en cas d’échec.">${e(writeState)}</button><button class="account-avatar" data-action="route" data-route="profiles" aria-label="Ouvrir les profils">${e(name(active).slice(0, 1).toUpperCase())}</button><button class="icon-button logout-button" data-action="logout" aria-label="Se déconnecter" title="Se déconnecter">${icon('logout')}</button>`;
  $('#page-context').textContent = current;
  const t = daily();
  const navRoute = route === 'favorites' ? 'ideas' : route;
  // La barre n’est reconstruite que si son contenu change : changer d’onglet ne fait que déplacer la pastille.
  const html = `<a class="nav-brand" href="#" data-action="route" data-route="today">Fuel me<span>●</span></a><span class="nav-caption">TON QUOTIDIEN</span><div class="nav-links"><span class="nav-indicator" aria-hidden="true"></span>${navTabs
    .map(
      ([r, i, n]) =>
        `<button data-action="route" data-route="${r}" class="nav-link"><span class="nav-icon">${icon(i)}</span><span class="nav-label">${n}</span>${icon('chevron', 'nav-chevron')}</button>`
    )
    .join(
      ''
    )}</div><div class="nav-bottom"><div class="nav-profile"><span class="account-avatar">${e(name(active).slice(0, 1).toUpperCase())}</span><div><strong>${e(name(active))}</strong><small>${t ? fmtKcal(t.kcal) + ' kcal · repère / jour' : 'Ton énergie, à ton rythme'}</small></div></div><span class="nav-footnote">Un peu de préparation.<br>Beaucoup de bonnes habitudes.</span></div>`;
  const nav = $('#nav');
  if (nav.dataset.html !== html) {
    nav.innerHTML = html;
    nav.dataset.html = html;
  }
  const index = navTabs.findIndex(([r]) => r === navRoute);
  nav.querySelector('.nav-links').style.setProperty('--i', Math.max(0, index));
  nav.querySelector('.nav-indicator').hidden = index < 0;
  for (const link of nav.querySelectorAll('.nav-link')) {
    const on = link.dataset.route === navRoute;
    link.classList.toggle('active', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    if (on && navShown && navShown !== navRoute && !calm())
      link
        .querySelector('.nav-icon')
        .animate([{transform: 'scale(.75)'}, {transform: 'scale(1.12)'}, {transform: 'none'}], {
          duration: 420,
          easing: 'cubic-bezier(.34,1.56,.64,1)'
        });
  }
  navShown = navRoute;
}
const navTabs = [
  ['today', 'home', 'Aujourd’hui'],
  ['ideas', 'spark', 'Idées'],
  ['planner', 'calendar', 'Planning'],
  ['pantry', 'pantry', 'Aliments'],
  ['profiles', 'user', 'Profil']
];

// Bandeau de félicitations éphémère, en haut de l’écran.
function cheerPill(text) {
  document.querySelector('.cheer-pill')?.remove();
  const pill = document.createElement('div');
  pill.className = 'cheer-pill';
  pill.setAttribute('role', 'status');
  pill.textContent = text;
  document.body.append(pill);
  setTimeout(() => pill.classList.add('is-leaving'), 2800);
  setTimeout(() => pill.remove(), 3200);
}
// Transitions entre écrans : le nouvel écran s’affiche tout de suite et glisse légèrement en place.
// Seul le contenu bouge : l’en-tête et la barre d’onglets restent fixes.
const navOrder = r => ['today', 'ideas', 'favorites', 'planner', 'pantry', 'profiles'].indexOf(r);
let pageAnimation = null;
function navigate(update, direction = 'forward') {
  pageAnimation?.cancel();
  window.scrollTo({top: 0, behavior: 'instant'});
  update();
  if (calm() || !app.animate) return;
  const x = direction === 'back' ? -14 : 14;
  pageAnimation = app.animate(
    [
      {opacity: 0, transform: `translate3d(${x}px,0,0)`},
      {opacity: 1, transform: 'none'}
    ],
    {duration: 240, easing: 'cubic-bezier(.22,1,.36,1)'}
  );
  pageAnimation.finished.then(() => (pageAnimation = null)).catch(() => {});
}
function profileSelect() {
  return `<label class="profile-select"><span>Le profil</span><select id="active-profile">${members.map(m => `<option value="${m.user_id}" ${active === m.user_id ? 'selected' : ''}>${e(name(m.user_id))}</option>`).join('')}</select></label>`;
}

// ——— Écran « Aujourd’hui » : la journée en un regard, valider en un geste. ———
const slotWords = {breakfast: 'petit déjeuner', lunch: 'déjeuner', snack: 'goûter', dinner: 'dîner'};
function ring(value, goal, {size = 56, stroke = 6, cls = '', key = ''} = {}) {
  const r = (size - stroke) / 2,
    c = 2 * Math.PI * r,
    ratio = Number.isFinite(value) && goal > 0 ? Math.min(1, value / goal) : 0;
  return `<svg class="ring ${cls}" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true"><circle class="ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"/><circle class="ring-value" ${key ? `data-key="${e(key)}"` : ''} cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - ratio)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
}
function pastScores(date, n = 7) {
  const days = lastDays(date, n),
    report = consumptionReport(list('meal'), active, days[0], date),
    scores = new Map();
  for (const [d, total] of report.days) {
    const s = dayScore(total, dayGoals(active, d));
    if (s !== null) scores.set(d, s);
  }
  return {days, scores};
}
function todayMeal({key, payload: m}) {
  const done = m.status === 'consumed';
  return `<article class="today-meal ${done ? 'is-done' : ''}" data-swipe="${e(key)}"><div class="today-meal-copy"><small>${e(m.entryType === 'extra' ? extraCaption(m) : labels[m.slot])}</small><strong>${e(m.name)}</strong><span>${fmtKcal(m.n?.kcal, '?')} kcal · ${fmtG(m.n?.p, '?')} g prot.</span></div><button class="consume-button ${done ? 'is-consumed' : ''}" data-action="meal-toggle" data-id="${e(key)}" aria-pressed="${done}" aria-label="${done ? 'Annuler la consommation de' : 'Valider'} ${e(m.name)}">${icon('check')}<span>${done ? 'Mangé' : 'Valider'}</span></button></article>`;
}
// ——— Bilan de la semaine : le dimanche et le lundi, jusqu’à ce qu’on le referme. ———
function recapWeek(date) {
  const d = new Date(date + 'T12:00:00'),
    dow = d.getDay();
  if (dow !== 0 && dow !== 1) return null;
  if (dow === 1) d.setDate(d.getDate() - 1);
  return weekDates(isoDate(d));
}
function recapCard(date) {
  const days = recapWeek(date);
  if (!days) return '';
  const id = active + ':' + days[0];
  try {
    if (localStorage.getItem('fuel-recap') === id) return '';
  } catch {}
  const report = consumptionReport(list('meal'), active, days[0], days[6]),
    scores = new Map();
  for (const [d, total] of report.days) {
    const s = dayScore(total, dayGoals(active, d));
    if (s !== null) scores.set(d, s);
  }
  const done = list('meal').filter(
    m => m.payload.profile === active && m.payload.status === 'consumed' && days.includes(m.payload.date)
  ).length;
  const r = weekRecap(days, scores, done);
  if (!r) return '';
  const weights = weightHistory(profile(active)).filter(w => w.date && w.date <= days[6]),
    before = [...weights].reverse().find(w => w.date < days[0]) || weights.find(w => days.includes(w.date)),
    after = [...weights].reverse().find(w => days.includes(w.date)),
    delta = before && after && before !== after ? after.kg - before.kg : null;
  const word = r.average >= 85 ? 'Semaine en or.' : r.average >= 70 ? 'Belle semaine.' : 'Une semaine pour apprendre.';
  const dayName = d => new Date(d + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'long'});
  return `<section class="panel recap-card" id="recap-card"><button class="close icon-button" data-action="recap-dismiss" data-id="${e(id)}" aria-label="Fermer le bilan">${icon('close')}</button><span class="eyebrow">BILAN DE TA SEMAINE</span><h2>${word}</h2><div class="recap-grid"><div><strong data-count="${r.average}" data-key="recap-avg">${r.average}</strong><small>score moyen</small></div><div><strong>${r.good}<small>/${r.tracked}</small></strong><small>jours à 80+</small></div><div><strong>${r.meals}</strong><small>repas validés</small></div>${delta !== null ? `<div><strong>${delta > 0 ? '+' : ''}${fmt(delta, 1)}<small> kg</small></strong><small>sur la semaine</small></div>` : ''}</div>${r.best ? `<p class="recap-best">${icon('spark')}Meilleur jour : <strong class="first-cap">${e(dayName(r.best))}</strong> avec ${r.bestScore}/100.</p>` : ''}</section>`;
}
// ——— À deux : voir où en est l’autre et lui envoyer un encouragement. ———
const cheerWords = {'💪': 'Force !', '👏': 'Bravo !', '🔥': 'En feu !', '❤️': 'Avec toi !'};
function partnerOf(id) {
  return members.find(m => m.user_id !== id)?.user_id || '';
}
function duoCard(date) {
  const me = session?.user.id,
    other = partnerOf(me);
  if (!other || active !== me) return '';
  const all = list('meal'),
    {consumed, eaten} = dayTotals(all, other, date),
    goals = dayGoals(other, date),
    score = eaten ? dayScore(consumed, goals) : null;
  const done = all
    .filter(m => m.payload.profile === other && m.payload.date === date && m.payload.status === 'consumed')
    .sort((a, b) => slotOrderIndex(b.payload) - slotOrderIndex(a.payload));
  const sent = row('cheer', other)?.payload,
    sentToday = sent?.from === me && String(sent.at || '').slice(0, 10) === date;
  return `<section class="panel duo-card"><div class="duo-head"><span class="duo-avatar">${e(name(other).slice(0, 1).toUpperCase())}</span><div><span class="eyebrow">ET ${e(name(other)).toUpperCase()} ?</span><p>${done.length ? `${done.length} repas validé${done.length > 1 ? 's' : ''} · dernier : <strong>${e(done[0].payload.name)}</strong>` : 'Pas encore de repas validé aujourd’hui.'}</p></div>${score !== null ? `<div class="duo-score">${ring(score, 100, {size: 52, stroke: 6, cls: 'ring-score', key: 'duo'})}<strong>${score}</strong></div>` : ''}</div><div class="duo-cheers" role="group" aria-label="Encourager ${e(name(other))}">${Object.keys(
    cheerWords
  )
    .map(
      emo =>
        `<button class="cheer-button ${sentToday && sent.emoji === emo ? 'is-sent' : ''}" data-action="cheer" data-id="${emo}" aria-label="Envoyer ${emo} à ${e(name(other))}">${emo}</button>`
    )
    .join(
      ''
    )}<small>${sentToday ? 'Encouragement envoyé ✓' : 'Un petit mot pour ' + e(name(other)) + ' ?'}</small></div></section>`;
}
function cheerBanner() {
  const me = session?.user.id,
    c = row('cheer', me)?.payload;
  if (!c?.at || Date.now() - Date.parse(c.at) > 36 * 3600e3) return '';
  try {
    if (localStorage.getItem('fuel-cheer-seen') === c.at) return '';
  } catch {}
  return `<section class="cheer-banner" role="status"><span class="cheer-emoji">${e(c.emoji || '💪')}</span><div><strong>${e(name(c.from))} t’encourage : ${e(cheerWords[c.emoji] || 'Courage !')}</strong><small>${e(new Date(c.at).toLocaleTimeString('fr-FR', {hour: '2-digit', minute: '2-digit'}))}</small></div><button class="icon-button" data-action="cheer-seen" data-id="${e(c.at)}" aria-label="Merci !">${icon('check')}</button></section>`;
}
// Aliments à finir vite (péremption dans 2 jours ou moins) et recettes qui les utilisent.
function expiringFoods(owner = active) {
  const today = isoDate();
  return foods
    .filter(isIngredient)
    .map(f => ({f, s: stockState(f, owner === active ? pantryItem(f.id) : stockItem(owner, f.id), today)}))
    .filter(x => x.s.expiring)
    .sort((a, b) => a.s.daysLeft - b.s.daysLeft);
}
function antiWasteCard() {
  const soon = expiringFoods();
  if (!soon.length) return '';
  const ids = new Set(soon.map(x => x.f.id));
  const rs = recipes
    .filter(r => feasible(r, stock) && r.lines.some(l => ids.has(l.id)))
    .sort((a, b) => b.lines.filter(l => ids.has(l.id)).length - a.lines.filter(l => ids.has(l.id)).length)
    .slice(0, 3);
  return `<section class="panel antiwaste-card"><div class="antiwaste-head">${icon('leaf')}<div><span class="eyebrow">À FINIR BIENTÔT</span><p>${soon
    .slice(0, 4)
    .map(
      x =>
        `<button class="text-link" data-action="food-sheet" data-id="${e(x.f.id)}">${e(x.f.name)}</button> <small>(${e(expiryLabel(x.s.daysLeft).toLowerCase())})</small>`
    )
    .join(
      ', '
    )}</p></div></div>${rs.length ? `<div class="antiwaste-ideas">${rs.map(r => `<button class="idea-line" data-action="detail" data-id="${e(r.id)}"><span>${e(r.name)}</span>${icon('chevron')}</button>`).join('')}</div>` : ''}</section>`;
}
function today() {
  const date = isoDate(),
    now = new Date(),
    all = list('meal');
  const mine = all
    .filter(x => x.payload.profile === active && x.payload.date === date)
    .sort((a, b) => slotOrderIndex(a.payload) - slotOrderIndex(b.payload));
  const t = dayGoals(active, date),
    {consumed, projected, eaten, pending} = dayTotals(all, active, date);
  const score = eaten ? dayScore(consumed, t) : null,
    {days, scores} = pastScores(date),
    series = streak(scores, date);
  const current = slotNow(now),
    late = overdueMeals(all, active, date, now);
  const ideasNow = momentIdeas(
    recipes,
    current,
    r => feasible(r, stock),
    r => nutrition(r.lines, foods).p || 0
  );
  const missing = foods.filter(
    f => f.kcal == null && (stock.has(f.id) || (isExtra(f) && !FOODS.some(x => x.id === f.id)))
  );
  const hour = now.getHours(),
    hello = hour < 5 || hour >= 18 ? 'Bonsoir' : 'Bonjour';
  const metric = (k, label, unit) => {
    const v = consumed[k],
      g = t?.[k];
    return `<div class="today-metric metric-${k}">${ring(v, g, {key: k})}<div><span>${label}</span><strong><b ${Number.isFinite(v) ? `data-count="${v}" data-key="${k}" data-fmt="${k === 'kcal' ? 'kcal' : 'g'}"` : ''}>${k === 'kcal' ? fmtKcal(v, '?') : fmtG(v, '?')}</b><small> / ${g ? (k === 'kcal' ? fmtKcal(g) : fmtG(g)) : '—'} ${unit}</small></strong></div></div>`;
  };
  const bars = days
    .map(d => {
      const s = scores.get(d);
      return `<span class="trend-bar ${d === date ? 'is-today' : ''}" title="${e(shortDay(d))} · ${s ?? '—'}"><i style="height:${s ? Math.max(8, s) : 4}%"></i><small>${new Date(d + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'narrow'})}</small></span>`;
    })
    .join('');
  const proteinLeft = t && Number.isFinite(consumed.p) ? Math.ceil(t.p - consumed.p) : null;
  app.innerHTML = `<section class="page-heading compact-heading today-heading"><span class="eyebrow">${e(now.toLocaleDateString('fr-FR', {weekday: 'long', day: 'numeric', month: 'long'}).toUpperCase())}</span><h1>${hello} ${e(name(active))}.</h1><p class="today-message">${e(dailyMessage({date, hour, eaten, pending, score, series}))}</p></section>
 ${cheerBanner()}
 ${late.length ? `<section class="reminder" role="status">${icon('bell')}<div><strong>${late.length === 1 ? 'Ton ' + slotWords[late[0].payload.slot] + ' n’est pas encore validé.' : late.length + ' repas attendent ta validation.'}</strong><small>Un geste suffit : valide-les ci-dessous.</small></div></section>` : ''}
 <section class="panel today-hero">
  <div class="today-score">${ring(score ?? 0, 100, {size: 112, stroke: 10, cls: 'ring-score', key: 'score'})}<div class="today-score-value"><strong ${score !== null ? `data-count="${score}" data-key="score"` : ''}>${score ?? '—'}</strong><small>/ 100</small></div></div>
  <div class="today-summary"><span class="eyebrow">SCORE DU JOUR</span><p>${!t ? 'Complète ton profil pour suivre tes repères.' : !eaten ? (pending ? 'Valide ton premier repas pour lancer ton score.' : 'Prévois un repas pour bien démarrer.') : proteinLeft > 0 ? 'Encore <strong>' + fmt(proteinLeft) + ' g</strong> de protéines pour ta cible.' : 'Cible de protéines atteinte. Bravo !'}</p>
   ${series ? `<span class="streak ${series >= 3 ? 'is-hot' : ''}">${icon('flame')}${series} jour${series > 1 ? 's' : ''} d’affilée à 80+</span>` : ''}
   <div class="trend" aria-label="Score des 7 derniers jours">${bars}</div></div>
 </section>
 ${recapCard(date)}
 <section class="today-metrics">${metric('kcal', 'Énergie', 'kcal')}${metric('p', 'Protéines', 'g')}${metric('c', 'Glucides', 'g')}${metric('f', 'Lipides', 'g')}</section>
 ${projected.kcal != null && t?.kcal && projected.kcal > t.kcal ? `<p class="calorie-notice">${e(calorieNotice(projected.kcal, t.kcal))}</p>` : ''}
 <section class="panel today-meals"><div class="agenda-heading"><h2>Tes repas du jour</h2><button class="text-button" data-action="route" data-route="planner">Planning ${icon('chevron')}</button></div>
  ${mine.length ? mine.map(todayMeal).join('') + '<p class="swipe-hint">Astuce : fais glisser un repas vers la droite pour le valider.</p>' : `<p class="muted">Rien de prévu aujourd’hui.</p>`}
  <div class="today-actions"><button class="primary" data-action="catalog">${icon('plus')}Ajouter un plat</button><button class="secondary" data-action="extra">${icon('plus')}Un à-côté</button></div>
 </section>
 ${antiWasteCard()}
 ${
   ideasNow.length
     ? `<section class="today-ideas"><div class="agenda-heading"><h2>Idées pour ton ${slotWords[current]}</h2><button class="text-button" data-action="route" data-route="ideas">Toutes ${icon('chevron')}</button></div><div class="idea-scroll">${ideasNow
         .map(r => {
           const n = nutrition(r.lines, foods);
           return `<button class="idea-card" data-action="detail" data-id="${e(r.id)}">${safeURL(r.photo) || r.photoPath ? `<img ${safeURL(r.photo) ? `src="${e(safeURL(r.photo))}"` : ''} ${r.photoPath ? `data-photo="${e(r.photoPath)}"` : ''} alt="" loading="lazy">` : `<span class="card-placeholder">${icon('dish')}</span>`}<span class="idea-copy"><strong>${e(r.name)}</strong><small>${r.prep + r.cook} min · ${fmtG(n.p)} g prot.</small></span></button>`;
         })
         .join('')}</div></section>`
     : ''
 }
 ${
   missing.length
     ? `<section class="notice missing-kcal"><strong>${missing.length} aliment${missing.length > 1 ? 's' : ''} sans calories</strong><p>Tant qu’elles manquent, les totaux restent incomplets : ${e(
         missing
           .slice(0, 4)
           .map(f => f.name)
           .join(', ')
       )}${missing.length > 4 ? '…' : ''}</p><button data-action="food-edit" data-id="${e(missing[0].id)}">Compléter ${e(missing[0].name)}</button></section>`
     : ''
 }
 ${duoCard(date)}
 ${pushCard()}`;
  hydratePhotos(app);
  animateRings(app);
  animateNumbers(app);
}
function slotOrderIndex(m) {
  return (m.entryType === 'extra' ? 0.5 : 0) + ['breakfast', 'lunch', 'snack', 'dinner'].indexOf(m.slot);
}

// ——— Rappels push : une notification si un repas prévu n’est pas validé après son heure. ———
const reminderSlots = [
  ['breakfast', 'Petit déj · 10h30'],
  ['lunch', 'Déjeuner · 14h30'],
  ['snack', 'Goûter · 17h30'],
  ['dinner', 'Dîner · 21h30'],
  ['expiry', 'Péremption · 10h']
];
const iosBrowser = () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
async function pushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
    return {state: iosBrowser() ? 'install' : 'unsupported'};
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) return {state: 'on', sub};
  return {state: Notification.permission === 'denied' ? 'denied' : 'off'};
}
const b64bytes = s => {
  const b = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};
async function enablePush(slots) {
  assertOnline();
  if ((await Notification.requestPermission()) !== 'granted')
    throw Error('Notifications refusées. Autorise-les dans les réglages du téléphone.');
  const {data, error} = await db.functions.invoke('fuel-reminders', {body: {action: 'key'}});
  if (error || !data?.publicKey) throw Error('Le service de rappels ne répond pas. Réessaie plus tard.');
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64bytes(data.publicKey)});
  await savePushSubscription(sub, slots);
}
async function savePushSubscription(sub, slots) {
  const j = sub.toJSON();
  checked(
    await db.from('fuel_push_subscriptions').upsert(
      {
        endpoint: j.endpoint,
        user_id: session.user.id,
        space_id: CONFIG.space,
        p256dh: j.keys.p256dh,
        auth: j.keys.auth,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Paris',
        slots
      },
      {onConflict: 'endpoint'}
    )
  );
}
async function disablePush(sub) {
  checked(await db.from('fuel_push_subscriptions').delete().eq('endpoint', sub.endpoint));
  await sub.unsubscribe();
}
function pushSlotsSaved() {
  try {
    return JSON.parse(localStorage.getItem('fuel-push-slots')) || ['breakfast', 'lunch', 'snack', 'dinner'];
  } catch {
    return ['breakfast', 'lunch', 'snack', 'dinner'];
  }
}
function pushSetting() {
  return `<section class="panel settings-panel" id="push-setting"><span class="eyebrow">RAPPELS</span><h3>Ne plus oublier de valider</h3><p class="muted">Chargement…</p></section>`;
}
async function refreshPushSetting() {
  const box = $('#push-setting');
  if (!box) return;
  const {state} = await pushSubscription().catch(() => ({state: 'unsupported'}));
  if (!box.isConnected) return;
  const slots = pushSlotsSaved();
  const intro =
    '<p class="muted">Une notification si un repas prévu n’est pas validé après son heure. Au plus une par repas et par jour, uniquement sur cet appareil.</p>';
  const body = {
    install:
      '<p class="notice">Sur iPhone, ajoute d’abord Fuel me à l’écran d’accueil (Partager → « Sur l’écran d’accueil »), puis ouvre-la depuis l’icône pour activer les rappels.</p>',
    unsupported:
      '<p class="notice">Ce navigateur ne gère pas les notifications. Essaie depuis l’app installée sur ton téléphone.</p>',
    denied:
      '<p class="notice">Les notifications sont bloquées pour Fuel me. Réautorise-les dans les réglages du téléphone, puis reviens ici.</p>',
    off: `<div class="chips push-slots">${reminderSlots.map(([k, l]) => `<label class="chip ${slots.includes(k) ? 'active' : ''}"><input type="checkbox" name="push-slot" value="${k}" ${slots.includes(k) ? 'checked' : ''}>${l}</label>`).join('')}</div><button class="primary" data-action="push-on">${icon('bell')}Activer les rappels</button>`,
    on: `<p class="badge">${icon('check')}Rappels actifs sur cet appareil</p><div class="chips push-slots">${reminderSlots.map(([k, l]) => `<label class="chip ${slots.includes(k) ? 'active' : ''}"><input type="checkbox" name="push-slot" value="${k}" ${slots.includes(k) ? 'checked' : ''}>${l}</label>`).join('')}</div><button class="text-button" data-action="push-off">Désactiver</button>`
  }[state];
  box.innerHTML = `<span class="eyebrow">RAPPELS</span><h3>Ne plus oublier de valider</h3>${intro}${body}`;
}
function chosenPushSlots() {
  const s = [...document.querySelectorAll('[name=push-slot]:checked')].map(x => x.value);
  try {
    localStorage.setItem('fuel-push-slots', JSON.stringify(s));
  } catch {}
  return s;
}
function pushCard() {
  let dismissed = false;
  try {
    dismissed = !!localStorage.getItem('fuel-push-card');
  } catch {}
  if (dismissed || (!('Notification' in window) && !iosBrowser())) return '';
  queueMicrotask(async () => {
    const box = $('#push-card');
    if (!box) return;
    const {state} = await pushSubscription().catch(() => ({state: 'unsupported'}));
    if (box.isConnected && (state === 'off' || state === 'install')) box.hidden = false;
  });
  return `<section class="panel push-card" id="push-card" hidden>${icon('bell')}<div><strong>Un rappel quand tu oublies de valider ?</strong><small>Une notification si un repas prévu n’est pas validé après son heure.</small></div><div class="push-card-actions"><button class="secondary" data-action="route" data-route="profiles">Activer</button><button class="text-button" data-action="push-dismiss">Plus tard</button></div></section>`;
}
// ——— Suivi du poids : chaque pesée met à jour le profil et les repères à partir d’aujourd’hui. ———
function weightHistory(p) {
  const list = [...(p?.weights || [])]
    .filter(w => w?.date && Number.isFinite(w.kg))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!list.length && Number.isFinite(Number(p?.weight))) list.push({date: null, kg: Number(p.weight)});
  return list;
}
function sparkline(values, w = 260, h = 64) {
  if (values.length < 2) return '';
  const min = Math.min(...values),
    max = Math.max(...values),
    span = max - min || 1;
  const pts = values
    .map(
      (v, i) =>
        `${((i / (values.length - 1)) * (w - 8) + 4).toFixed(1)},${(h - 6 - ((v - min) / span) * (h - 12)).toFixed(1)}`
    )
    .join(' ');
  return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
function weightPanel() {
  const p = profile(active);
  if (!p) return '';
  const list = weightHistory(p),
    last = list.at(-1),
    first = list[0],
    dated = list.filter(w => w.date),
    diff = last && first && list.length > 1 ? last.kg - first.kg : null;
  return `<section class="panel settings-panel weight-panel"><span class="eyebrow">SUIVI DU POIDS</span><div class="weight-head"><h3>${fmt(last?.kg, 1)} kg</h3>${diff !== null ? `<span class="badge">${diff > 0 ? '+' : ''}${fmt(diff, 1)} kg depuis le ${e(new Date(first.date + 'T12:00:00').toLocaleDateString('fr-FR', {day: 'numeric', month: 'short'}))}</span>` : ''}${p.goalWeight ? `<span class="badge">Objectif ${fmt(p.goalWeight, 1)} kg</span>` : ''}</div>
 ${sparkline(dated.slice(-20).map(w => w.kg))}
 <form id="weight-form" class="weight-form"><label>Nouvelle pesée (kg)<input name="kg" type="text" data-decimal inputmode="decimal" data-min="35" data-max="250" required placeholder="${fmt(last?.kg, 1, '')}"></label><button class="secondary">${icon('check')}Enregistrer</button></form>
 <p class="muted footnote">Tes repères caloriques et macros sont recalculés à partir d’aujourd’hui. L’historique garde ses anciens objectifs.</p>
 ${
   dated.length
     ? `<details><summary>Dernières pesées</summary><ul class="weight-list">${dated
         .slice(-8)
         .reverse()
         .map(
           w =>
             `<li><span>${e(new Date(w.date + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'short', day: 'numeric', month: 'short'}))}</span><strong>${fmt(w.kg, 1)} kg</strong></li>`
         )
         .join('')}</ul></details>`
     : ''
 }</section>`;
}
function withWeight(p, kg, date = isoDate()) {
  const weights = (p.weights || []).filter(w => w.date !== date);
  // Première pesée suivie : l'ancien poids du profil est daté du début de ses objectifs.
  const since =
    p.weightDate ||
    list('scoreday')
      .map(r => r.payload)
      .filter(x => x.owner === active && x.effectiveDate)
      .map(x => x.effectiveDate)
      .sort()[0];
  if (!weights.length && since && since < date && Number.isFinite(Number(p.weight)) && Number(p.weight) !== kg)
    weights.push({date: since, kg: Number(p.weight)});
  weights.push({date, kg});
  weights.sort((a, b) => a.date.localeCompare(b.date));
  return {...p, weight: kg, weightDate: date, weights: weights.slice(-120)};
}
async function saveProfileAndGoals(p) {
  const {kcal, p: protein, c, f} = targets(p),
    date = isoDate(),
    key = effectiveKey(active, date);
  await commitItems([
    {kind: 'profile', key: active, expectedRev: row('profile', active)?.rev ?? null, payload: p},
    {
      kind: 'scoreday',
      key,
      expectedRev: row('scoreday', key)?.rev ?? null,
      payload: {owner: active, effectiveDate: date, targets: {kcal, p: protein, c, f}}
    }
  ]);
}
// Thème : auto (suit le téléphone), clair ou sombre. Préférence propre à l'appareil.
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function themeChoice() {
  try {
    return localStorage.getItem('fuel-theme') || 'auto';
  } catch {
    return 'auto';
  }
}
function applyTheme() {
  const t = themeChoice(),
    dark = t === 'dark' || (t === 'auto' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelectorAll('meta[name=theme-color]').forEach(m => (m.content = dark ? '#101a17' : '#173e35'));
}
darkQuery.addEventListener?.('change', applyTheme);
function themeSetting() {
  return `<section class="panel settings-panel"><span class="eyebrow">APPARENCE</span><h3>Thème de l’application</h3><div class="segmented theme-switch" role="group" aria-label="Thème">${[
    ['auto', 'Auto'],
    ['light', 'Clair'],
    ['dark', 'Sombre']
  ]
    .map(
      ([v, l]) =>
        `<button data-action="theme" data-id="${v}" aria-pressed="${themeChoice() === v}">${icon(v === 'dark' ? 'moon' : v === 'light' ? 'sun' : 'spark')}${l}</button>`
    )
    .join(
      ''
    )}</div><p class="muted footnote">« Auto » suit le réglage de ton téléphone. Ce choix ne concerne que cet appareil.</p></section>`;
}
function render() {
  if (!session) return login();
  localStorage.setItem('fuel-route:' + session.user.id, route);
  shell();
  if (route === 'today') return today();
  if (route === 'pantry') return pantry();
  if (route === 'profiles') return profiles();
  if (route === 'planner') return planner();
  ideas();
}
function login() {
  document.body.dataset.auth = 'no';
  $('#nav').innerHTML = '';
  $('#account').innerHTML = '';
  $('#page-context').textContent = '';
  app.innerHTML = `<section class="login-layout"><div class="login-story"><span class="eyebrow">BIEN MANGER. SE SENTIR BIEN.</span><h1>Le plein de<br>bonnes<br><em>habitudes.</em></h1><p>Des idées à ton goût. Des portions pour toi.<br>Et le plaisir de cuisiner ce que tu as déjà.</p><div class="login-signature">${icon('leaf')} Simple, savoureux, à ton rythme.</div></div><div class="login-form-wrap"><form id="login" class="panel"><span class="eyebrow">TON ESPACE PARTAGÉ</span><h2>Content de te retrouver.</h2><p class="muted">Connecte-toi pour retrouver tes envies.</p><label>Email<input type="email" name="email" autocomplete="username" placeholder="toi@exemple.fr" required></label><label>Mot de passe<input name="password" type="password" autocomplete="current-password" placeholder="Ton mot de passe" required></label><button class="primary">Entrer dans Fuel me ${icon('arrow')}</button><small class="login-help">Vos deux comptes, un espace commun.<br>Pour réinitialiser un mot de passe, passe par le propriétaire du projet Supabase.</small></form></div></section>`;
}

const kindLabels = [
  ['all', 'Tout'],
  ['breakfast', 'Petit-déj'],
  ['main', 'Plats'],
  ['snack', 'Collations']
];
const filterLabels = {
  protein: '≥ 20 g de protéines',
  quick: '20 min max',
  vegetarian: 'Végétarien',
  nocook: 'Sans cuisson',
  nooven: 'Sans four',
  sweetSavory: 'Sucré-salé',
  noWhey: 'Sans whey',
  antiwaste: 'À finir bientôt'
};
function moreMenu(items) {
  return `<details class="more-menu"><summary aria-label="Plus d’actions">${icon('more')}</summary><div class="menu-panel">${items.map(([action, ic, label]) => `<button data-action="${action}">${icon(ic)}${label}</button>`).join('')}</div></details>`;
}
function ideas() {
  const fav = route === 'favorites',
    hidden =
      [...filters].filter(id => !['quick', 'protein'].includes(id)).length +
      (proteinFilter !== 'all') +
      (sortOrder !== 'default');
  app.innerHTML = `<section class="page-heading compact-heading split-heading"><div><span class="eyebrow">CHEZ ${e(name(active)).toUpperCase()} · ${stock.size} ALIMENTS</span><h1>${fav ? 'Tes favoris.' : 'Qu’est-ce qu’on mange ?'}</h1></div>${moreMenu(
    [
      ['new-recipe', 'plus', 'Créer ma recette'],
      ['shared-recipes', 'dish', 'Nos recettes partagées']
    ]
  )}</section>
 <section class="toolbar ideas-toolbar"><div class="search-row"><label class="search-field"><span class="sr">Trouver une recette</span><input id="recipe-search" value="${e(search)}" placeholder="Thon, pancakes, sucré-salé…" type="search"></label><button class="icon-button filter-button" data-action="filters" aria-label="Filtres et tri${hidden ? ' · ' + hidden + ' actif(s)' : ''}">${icon('filter')}${hidden ? `<span class="count">${hidden}</span>` : ''}</button></div>
 <div class="chip-scroll" role="group" aria-label="Affiner les idées"><button class="chip ${fav ? 'active' : ''}" data-action="route" data-route="${fav ? 'ideas' : 'favorites'}" aria-pressed="${fav}">${icon('heart')}Favoris</button>${kindLabels.map(([key, label]) => `<button class="chip ${recipeKind === key ? 'active' : ''}" data-action="kind" data-kind="${key}" aria-pressed="${recipeKind === key}">${label}</button>`).join('')}${(expiringFoods().length || filters.has('antiwaste') ? ['antiwaste', 'protein', 'quick'] : ['protein', 'quick']).map(id => `<button class="chip ${filters.has(id) ? 'active' : ''}" data-action="filter" data-id="${id}" aria-pressed="${filters.has(id)}">${filters.has(id) ? icon('check') : ''}${filterLabels[id]}</button>`).join('')}${fav ? '' : `<button class="chip chip-accent" data-action="random">${icon('spark')}Surprends-moi</button>`}</div>
 <div id="active-filters" class="chips"></div></section>
 <section class="results-heading"><h2>${fav ? 'Tes favoris' : 'Faisable chez ' + e(name(active))} <span id="results-count" class="count-badge"></span></h2></section><div id="cards" class="grid"></div><div id="more-recipes"></div>`;
  cards();
}
function filtersSheet() {
  open(`<div id="filters-sheet"><span class="eyebrow">AFFINER</span><h2>Filtres et tri</h2><div class="chips">${['vegetarian', 'nocook', 'nooven', 'sweetSavory', 'noWhey', 'protein', 'quick'].map(id => `<button class="chip ${filters.has(id) ? 'active' : ''}" data-action="filter" data-id="${id}" aria-pressed="${filters.has(id)}">${filters.has(id) ? icon('check') : ''}${filterLabels[id]}</button>`).join('')}</div>
 <div class="form-grid"><label>Source de protéines<select id="protein-filter">${[
   ['all', 'Toutes'],
   ['tuna', 'Thon'],
   ['chicken', 'Poulet'],
   ['beef', 'Bœuf'],
   ['egg', 'Œufs'],
   ['tofu', 'Tofu'],
   ['legumes', 'Légumineuses'],
   ['dairy', 'Skyr / fromage blanc'],
   ['whey', 'Whey']
 ]
   .map(([key, label]) => `<option value="${key}" ${proteinFilter === key ? 'selected' : ''}>${label}</option>`)
   .join('')}</select></label><label>Trier par<select id="recipe-sort">${[
   ['default', 'Suggestions'],
   ['time', 'Les plus rapides'],
   ['protein', 'Les plus protéinées'],
   ['name', 'Nom A → Z']
 ]
   .map(([key, label]) => `<option value="${key}" ${sortOrder === key ? 'selected' : ''}>${label}</option>`)
   .join('')}</select></label></div>
 <div class="sheet-actions"><button class="text-button" data-action="reset-filters">Tout réinitialiser</button><button class="primary" data-action="close">Voir ${shown().length} idée(s)</button></div></div>`);
}
function shown() {
  const soonIds = new Set(expiringFoods().map(x => x.f.id));
  const q = search.toLocaleLowerCase('fr'),
    sources = {
      beef: ['beef', 'beef_slice'],
      egg: ['egg', 'eggwhite'],
      legumes: ['lentil', 'redbean', 'chickpea'],
      dairy: ['skyr', 'fromageblanc']
    };
  let result = recipes.filter(r => {
    const n = nutrition(r.lines, foods),
      ids = r.lines.map(l => l.id),
      vegetarian = !ids.some(id => ['chicken', 'beef', 'beef_slice', 'tuna'].includes(id));
    const text = [
      r.name,
      ...(r.tags || []).map(t => (t === 'sweet-savory' ? 'sucré-salé' : t)),
      ...r.lines.map(l => foods.find(f => f.id === l.id)?.name || '')
    ]
      .join(' ')
      .toLocaleLowerCase('fr');
    return (
      (route === 'favorites' ? !!payload('favorite', active + '_' + r.id)?.yes : feasible(r, stock)) &&
      (recipeKind === 'all' || r.kind === recipeKind) &&
      (!q || text.includes(q)) &&
      (proteinFilter === 'all' || (sources[proteinFilter] || [proteinFilter]).some(id => ids.includes(id))) &&
      (!filters.has('protein') || n.p >= 20) &&
      (!filters.has('quick') || r.prep + r.cook + (r.rest || 0) <= 20) &&
      (!filters.has('vegetarian') || vegetarian) &&
      (!filters.has('nocook') || r.cook === 0) &&
      (!filters.has('nooven') || !r.equipment.toLowerCase().includes('four')) &&
      (!filters.has('sweetSavory') || r.tags?.includes('sweet-savory')) &&
      (!filters.has('noWhey') || !ids.includes('whey')) &&
      (!filters.has('antiwaste') || ids.some(id => soonIds.has(id)))
    );
  });
  if (sortOrder === 'time') result.sort((a, b) => a.prep + a.cook + (a.rest || 0) - (b.prep + b.cook + (b.rest || 0)));
  if (sortOrder === 'protein') result.sort((a, b) => nutrition(b.lines, foods).p - nutrition(a.lines, foods).p);
  if (sortOrder === 'name') result.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  return result;
}

function cards() {
  const all = shown(),
    rs = all.slice(0, visibleLimit);
  if ($('#results-count')) $('#results-count').textContent = all.length;
  $('#cards').innerHTML = rs.length
    ? rs
        .map(r => {
          const n = nutrition(r.lines, foods),
            fav = payload('favorite', active + '_' + r.id)?.yes;
          return `<article class="card"><div class="card-visual">${safeURL(r.photo) || r.photoPath ? `<img ${safeURL(r.photo) ? `src="${e(safeURL(r.photo))}"` : ''} alt="${e(r.name)}" ${r.photoPath ? `data-photo="${e(r.photoPath)}"` : ''} loading="lazy" referrerpolicy="no-referrer">` : `<div class="card-placeholder">${icon('dish')}</div>`}<button class="favorite-button ${fav ? 'is-favorite' : ''}" data-action="favorite" data-id="${r.id}" aria-pressed="${!!fav}" aria-label="${fav ? 'Retirer des' : 'Ajouter aux'} favoris">${icon('heart')}</button><span class="time-tag">${icon('clock')}${r.prep + r.cook} min${r.rest ? ' + repos' : ''}</span></div><div class="card-body"><div class="card-kicker">${e({main: 'Plat', breakfast: 'Petit déjeuner', snack: 'Collation'}[r.kind] || 'Recette')}${n.p >= 20 ? '<span>• Protéiné</span>' : ''}</div><h3>${e(r.name)}</h3>${!feasible(r, stock) ? '<span class="badge">Ingrédients à prévoir</span>' : ''}<div class="card-nutrition"><strong>${n.kcal == null ? 'À renseigner' : fmtKcal(n.kcal)} <span>kcal</span></strong><span><b>${fmtG(n.p)}</b> g protéines</span></div><div class="card-macros"><span><i class="dot dot-p"></i>P ${fmtG(n.p)} g</span><span><i class="dot dot-c"></i>G ${fmtG(n.c)} g</span><span><i class="dot dot-f"></i>L ${fmtG(n.f)} g</span></div><button class="open primary" data-action="detail" data-id="${r.id}">Composer ma portion ${icon('arrow')}</button><small class="reference-caption">Portion de référence · valeurs estimées</small></div></article>`;
        })
        .join('')
    : `<div class="empty"><div class="empty-icon">${icon('dish')}</div><span class="eyebrow">ON COMMENCE PAR L’ESSENTIEL</span><h3>Ton prochain bon plat<br>commence ici.</h3><p>Choisis les aliments que tu as chez toi.<br>On s’occupe de trouver les idées.</p><button class="primary" data-action="route" data-route="pantry">${icon('plus')}Choisir mes aliments</button></div>`;
  if ($('#active-filters'))
    $('#active-filters').innerHTML =
      [...filters]
        .filter(id => !['quick', 'protein'].includes(id))
        .map(
          id =>
            `<button class="chip active" data-action="filter" data-id="${id}">${e({protein: 'Protéiné', quick: '20 min max', vegetarian: 'Végétarien', nocook: 'Sans cuisson', nooven: 'Sans four', sweetSavory: 'Sucré-salé', noWhey: 'Sans whey'}[id])} ×</button>`
        )
        .join('') +
      (proteinFilter !== 'all'
        ? `<button data-action="relax" data-id="source">Source : ${e(proteinFilter)} ×</button>`
        : '') +
      (recipeKind !== 'all'
        ? `<button data-action="relax" data-id="kind">Moment : ${e({main: 'Plat', breakfast: 'Petit déjeuner', snack: 'Collation'}[recipeKind])} ×</button>`
        : '') +
      (search ? `<button data-action="relax" data-id="search">${e(search)} ×</button>` : '');
  if (
    !all.length &&
    route === 'favorites' &&
    !filters.size &&
    !search &&
    recipeKind === 'all' &&
    proteinFilter === 'all'
  )
    $('#cards').innerHTML =
      '<div class="empty"><h3>Tes préférés, à portée de main.</h3><p>Appuie sur le cœur d’une recette pour la retrouver ici.</p><button data-action="route" data-route="ideas">Explorer mes idées</button></div>';
  if (!all.length && (filters.size || search || recipeKind !== 'all' || proteinFilter !== 'all')) {
    const suggestions = [];
    for (const id of [...filters]) {
      filters.delete(id);
      const count = shown().length;
      filters.add(id);
      if (count)
        suggestions.push(
          `<button data-action="filter" data-id="${id}">Retirer ${e({protein: 'Protéiné', quick: '20 min max', vegetarian: 'Végétarien', nocook: 'Sans cuisson', nooven: 'Sans four', sweetSavory: 'Sucré-salé', noWhey: 'Sans whey'}[id])} · ${count} idées</button>`
        );
    }
    $('#cards').innerHTML =
      `<div class="empty"><h3>Aucune recette avec ces filtres.</h3><p>Essaie une sélection plus large.</p>${suggestions.join('')}<button data-action="reset-filters">Tout réinitialiser</button></div>`;
  }
  hydratePhotos($('#cards'));
  if ($('#more-recipes'))
    $('#more-recipes').innerHTML =
      all.length > visibleLimit
        ? `<button class="secondary" data-action="more-recipes">Afficher ${Math.min(24, all.length - visibleLimit)} autres recettes ${icon('plus')}</button>`
        : '';
}

// ——— Aliments : le frigo d’un coup d’œil, les quantités en un geste, les courses au même endroit. ———
let pantrySort = 'category';
const pantryCollapsed = new Set();
const qtyDraft = new Map();
let qtyTimer = null;
const pantryTabs = [
  ['available', 'En stock'],
  ['restock', 'À racheter'],
  ['all', 'Tout'],
  ['shopping', 'Courses']
];
function pantryItem(id) {
  return qtyDraft.get(id) || stockItem(active, id);
}
function pantryFoods() {
  return foods.filter(isIngredient);
}
function restockSet() {
  return new Set(restockIds(pantryFoods(), pantryItem, isoDate()));
}
function shoppingState(owner = active) {
  return payload('shopping', stockKey(owner, 'list')) || {};
}
function pantry() {
  if (pantryView === 'add') pantryView = 'all';
  const restock = restockSet(),
    listCount = shoppingRows().filter(r => !r.checked).length,
    counts = {available: stock.size, restock: restock.size, all: pantryFoods().length, shopping: listCount};
  app.innerHTML = `<section class="page-heading compact-heading split-heading"><div><span class="eyebrow">TON FRIGO, TES POSSIBILITÉS</span><h1>Chez ${e(name(active))}.</h1></div>${moreMenu(
    [
      ['scan-restock', 'barcode', 'Ranger mes courses en scannant'],
      ['inventory', 'check', 'Mettre à jour toutes les quantités'],
      ['food-editor', 'scale', 'Gérer calories et mesures'],
      ['auto-deduct', 'swap', autoDeduct(active) ? 'Déduire à la validation : oui' : 'Déduire à la validation : non'],
      ['clear-stock', 'close', 'Vider ce stock']
    ]
  )}</section>
 <div class="pantry-tabs segmented" role="tablist">${pantryTabs
   .map(
     ([id, label]) =>
       `<button role="tab" data-action="pantry-tab" data-id="${id}" aria-selected="${pantryView === id}" aria-pressed="${pantryView === id}">${label}${counts[id] ? `<span class="tab-count ${id === 'restock' || id === 'shopping' ? 'is-warm' : ''}">${counts[id]}</span>` : ''}</button>`
   )
   .join('')}</div>
 <div id="pantry-body"></div>`;
  if (pantryView === 'shopping') shoppingView();
  else pantryBody();
}
function pantryBody() {
  $('#pantry-body').innerHTML =
    `<div class="pantry-tools"><label class="search-field"><span class="sr">Rechercher un aliment</span><input id="food-search" type="search" value="${e(foodSearch)}" placeholder="Rechercher : riz, thon, banane…"></label><label class="sort-select"><span class="sr">Trier</span><select id="pantry-sort">${[
      ['category', 'Par catégorie'],
      ['level', 'Bientôt finis'],
      ['expiry', 'Péremption'],
      ['recent', 'Récents']
    ]
      .map(([v, l]) => `<option value="${v}" ${pantrySort === v ? 'selected' : ''}>${l}</option>`)
      .join(
        ''
      )}</select></label><button class="icon-button" data-action="scan" data-id="food" aria-label="Scanner un produit">${icon('barcode')}</button><button class="icon-button" data-action="new-food" aria-label="Créer un aliment">${icon('plus')}</button></div><div id="cat-chips"></div><div id="food-list"></div>`;
  foodList();
}
function qtyLabel(f, s) {
  if (!s.inStock) return s.habitual ? 'Épuisé' : 'Pas en stock';
  if (!s.known) return 'Quantité inconnue';
  if (s.qty === 0) return 'Épuisé';
  const g = `${fmt(s.qty, s.qty < 10 ? 1 : 0)} g`;
  return f.unit === 'g' ? g : `${formatQuantity(s.qty, f, false).amount} · ${g}`;
}
function expiryLabel(days) {
  if (days === null) return '';
  if (days < 0) return 'Périmé';
  if (days === 0) return 'À finir aujourd’hui';
  if (days === 1) return 'À finir demain';
  return `À finir d’ici ${days} j`;
}
function stockRow(f, restock) {
  const item = pantryItem(f.id),
    s = stockState(f, item, isoDate());
  const badges = [
    s.isLow && s.qty > 0 ? '<span class="tag tag-warm">Bientôt fini</span>' : '',
    s.daysLeft !== null ? `<span class="tag ${s.expiring ? 'tag-alert' : ''}">${expiryLabel(s.daysLeft)}</span>` : '',
    f.kcal == null ? '<span class="tag tag-alert">kcal ?</span>' : '',
    f.ownOverride ? '<span class="tag">perso</span>' : ''
  ].join('');
  const side = s.inStock
    ? s.known
      ? `<div class="stepper"><button data-action="qty-step" data-id="${f.id}" data-dir="-1" aria-label="Retirer une mesure de ${e(f.name)}">${icon('minus')}</button><button data-action="qty-step" data-id="${f.id}" data-dir="1" aria-label="Ajouter une mesure de ${e(f.name)}">${icon('plus')}</button></div>`
      : `<button class="small-button quiet-pill" data-action="food-sheet" data-id="${f.id}">Quantité ?</button>`
    : restock.has(f.id)
      ? `<button class="small-button quiet-pill ${shoppingState().manual?.[f.id] ? 'is-added' : ''}" data-action="shop-add" data-id="${f.id}">${shoppingState().manual?.[f.id] ? icon('check') + 'Ajouté' : icon('plus') + 'Courses'}</button>`
      : '';
  return `<article class="stock-row ${s.inStock ? 'in-stock' : ''} ${s.isLow ? 'is-low' : ''} ${s.expiring ? 'is-expiring' : ''}" data-food="${f.id}"><button class="stock-toggle" data-action="stock" data-id="${f.id}" aria-pressed="${s.inStock}" aria-label="${s.inStock ? 'Retirer' : 'Ajouter'} ${e(f.name)} ${s.inStock ? 'du' : 'au'} stock">${icon(s.inStock ? 'check' : 'plus')}</button><button class="stock-main" data-action="food-sheet" data-id="${f.id}"><strong>${e(f.name)}</strong><span class="stock-sub"><span class="qty">${e(qtyLabel(f, s))}</span>${badges}</span>${s.inStock && s.ratio !== null ? `<span class="gauge" aria-hidden="true"><i style="width:${Math.round(s.ratio * 100)}%"></i></span>` : ''}</button>${side}</article>`;
}
function foodList() {
  const box = $('#food-list');
  if (!box) return;
  const today = isoDate(),
    restock = restockSet(),
    q = normalizeSearch(foodSearch);
  const fs = pantryFoods().filter(
    f =>
      (!q || normalizeSearch(f.name + ' ' + f.category).includes(q)) &&
      (pantryView === 'available' ? stock.has(f.id) : pantryView === 'restock' ? restock.has(f.id) : true)
  );
  const st = f => stockState(f, pantryItem(f.id), today);
  const byName = (a, b) => a.name.localeCompare(b.name, 'fr');
  let html = '';
  if (pantrySort === 'category') {
    const cats = [...new Set(fs.map(f => f.category || 'Autres'))].sort((a, b) => a.localeCompare(b, 'fr'));
    $('#cat-chips').innerHTML =
      cats.length > 1
        ? `<div class="cat-chips chip-scroll">${cats.map(c => `<button class="chip" data-action="cat-jump" data-id="${e(c)}">${e(c)}</button>`).join('')}</div>`
        : '';
    html = cats
      .map(c => {
        const items = fs
          .filter(f => (f.category || 'Autres') === c)
          .sort((a, b) => Number(st(b).inStock) - Number(st(a).inStock) || byName(a, b));
        return `<details class="food-category" data-cat="${e(c)}" ${pantryCollapsed.has(c) ? '' : 'open'}><summary><h3>${e(c)}</h3><span class="cat-count">${items.filter(f => st(f).inStock).length}/${items.length}</span>${icon('chevron', 'cat-chevron')}</summary><div class="stock-rows">${items.map(f => stockRow(f, restock)).join('')}</div></details>`;
      })
      .join('');
  } else {
    $('#cat-chips').innerHTML = '';
    const key = {
      level: f => {
        const s = st(f);
        return s.inStock ? (s.ratio ?? 2) : 3;
      },
      expiry: f => st(f).daysLeft ?? 9999,
      recent: f => -Date.parse(pantryItem(f.id)?.quantityUpdatedAt || 0) || 0
    }[pantrySort];
    html = `<div class="stock-rows flat">${[...fs]
      .sort((a, b) => key(a) - key(b) || byName(a, b))
      .map(f => stockRow(f, restock))
      .join('')}</div>`;
  }
  const empty = {
    available: ['Ton frigo attend tes aliments.', 'all', 'Ajouter mes aliments'],
    restock: ['Rien à racheter pour l’instant.', 'available', 'Voir mon stock'],
    all: ['Aucun aliment trouvé.', '', 'Créer cet aliment']
  }[pantryView];
  box.innerHTML =
    html ||
    `<div class="empty"><h3>${q ? 'Aucun aliment trouvé.' : empty[0]}</h3>${q || !empty[1] ? `<button data-action="new-food">${icon('plus')}Créer un aliment</button>` : `<button data-action="pantry-tab" data-id="${empty[1]}">${empty[2]}</button>`}</div>`;
}
function refreshRow(id) {
  const el = app.querySelector(`.stock-row[data-food="${CSS.escape(id)}"]`),
    f = allFood(id);
  if (el && f) el.outerHTML = stockRow(f, restockSet());
}
// Boutons − / + : affichage immédiat, enregistrement groupé une fois les appuis terminés.
function stepQuantity(id, dir) {
  const f = allFood(id);
  if (!f) return;
  const base = pantryItem(id),
    next = applyDelta(base, f, dir * measureG(f), {profile: active});
  if (dir < 0 && !(Number(base?.quantityG) > 0)) return;
  qtyDraft.set(id, {...next, selected: next.quantityG > 0 || dir > 0});
  haptic(8);
  refreshRow(id);
  if (modal.open && $('#stock-sheet')?.dataset.id === id) foodSheet(id);
  clearTimeout(qtyTimer);
  qtyTimer = setTimeout(flushQuantities, 700);
}
async function flushQuantities() {
  clearTimeout(qtyTimer);
  if (!qtyDraft.size) return;
  const drafts = [...qtyDraft];
  qtyDraft.clear();
  try {
    await commitItems(
      drafts.map(([id, p]) => {
        const key = stockKey(p.profile || active, id);
        return {kind: 'stock', key, expectedRev: row('stock', key)?.rev ?? null, payload: p};
      })
    );
    stock = profileStock(pantryFoods(), rows, active);
  } catch (err) {
    fail(err);
  }
  if (route === 'pantry' && !modal.open) {
    const scroll = scrollY;
    pantry();
    window.scrollTo({top: scroll, behavior: 'instant'});
  }
}
// Fiche d’un aliment : quantité, seuil, péremption, valeurs et idées de recettes.
function foodSheet(id) {
  const f = allFood(id);
  if (!f) return;
  const item = pantryItem(id),
    s = stockState(f, item, isoDate()),
    grams = gramsFor(f),
    factor = grams ? 1 : f.grams,
    unit = grams ? 'g' : f.unit;
  const inUnit = g => (g === null || g === undefined ? '' : String(round(g / factor, 2)).replace('.', ','));
  const ideas = recipesUsing(recipes, id, r => feasible(r, stock)).slice(0, 6);
  const per = (k, g) => (f[k] == null ? '—' : fmtG((f[k] * g) / 100));
  const listed = !!shoppingState().manual?.[id];
  open(`<div id="stock-sheet" data-id="${e(id)}"><span class="eyebrow">${e((f.category || 'Aliment').toUpperCase())}</span><h2>${e(f.name)}</h2>
 <section class="sheet-qty ${s.isLow ? 'is-low' : ''}"><div><span class="muted">${s.inStock ? 'Il te reste' : 'Stock'}</span><strong>${e(qtyLabel(f, s))}</strong>${s.inStock && s.ratio !== null ? `<span class="gauge big"><i style="width:${Math.round(s.ratio * 100)}%"></i></span>` : ''}</div>${s.inStock && s.known ? `<div class="stepper big"><button data-action="qty-step" data-id="${e(id)}" data-dir="-1" aria-label="Retirer une mesure">${icon('minus')}</button><button data-action="qty-step" data-id="${e(id)}" data-dir="1" aria-label="Ajouter une mesure">${icon('plus')}</button></div>` : ''}</section>
 <div class="sheet-actions-row"><button class="${s.inStock ? 'secondary' : 'primary'}" data-action="stock" data-id="${e(id)}">${icon(s.inStock ? 'close' : 'plus')}${s.inStock ? 'Retirer du stock' : 'Mettre en stock'}</button><button class="secondary ${listed ? 'is-added' : ''}" data-action="shop-add" data-id="${e(id)}">${icon(listed ? 'check' : 'pantry')}${listed ? 'Dans les courses' : 'Ajouter aux courses'}</button></div>
 <form id="stock-form" data-id="${e(id)}" data-factor="${factor}"><div class="form-grid"><label>Quantité (${e(unit)})<input name="qty" type="text" data-decimal inputmode="decimal" data-min="0" data-max="100000" value="${s.inStock ? inUnit(item?.quantityG) : '0'}" placeholder="Je ne sais pas"></label><label>Bientôt fini sous (${e(unit)})<input name="low" type="text" data-decimal inputmode="decimal" data-min="0" data-max="100000" value="${inUnit(s.low)}"></label></div><label>À consommer avant<input name="expires" type="date" value="${e(item?.expires || '')}"></label><small class="muted">Vide = quantité inconnue. Une mesure = ${e(bothUnits(measureG(f), f))}.</small><button class="primary">${icon('check')}Enregistrer</button></form>
 <section class="sheet-values"><h3>Valeurs</h3><div class="value-grid"><div><span>Pour 100 g</span><strong>${f.kcal == null ? '? kcal' : fmtKcal(f.kcal) + ' kcal'}</strong><small>P ${per('p', 100)} · G ${per('c', 100)} · L ${per('f', 100)} g</small></div><div><span>Pour 1 ${e(f.unit)} (${fmt(f.grams, 1)} g)</span><strong>${f.kcal == null ? '? kcal' : fmtKcal((f.kcal * f.grams) / 100) + ' kcal'}</strong><small>P ${per('p', f.grams)} · G ${per('c', f.grams)} · L ${per('f', f.grams)} g</small></div></div><p class="source-note">${e(f.source || 'Valeurs saisies manuellement')}${f.barcode ? ' · code ' + e(f.barcode) : ''}</p></section>
 ${ideas.length ? `<section class="sheet-ideas"><h3>Que cuisiner avec ça ?</h3><div class="idea-list">${ideas.map(r => `<button class="idea-line" data-action="detail" data-id="${e(r.id)}"><span>${e(r.name)}</span><small>${feasible(r, stock) ? 'Faisable maintenant' : 'Il manque des ingrédients'}</small>${icon('chevron')}</button>`).join('')}</div></section>` : ''}
 <button class="text-button" data-action="food-edit" data-id="${e(id)}">${icon('scale')}Modifier la fiche de l’aliment</button></div>`);
}
// ——— Courses : planning à venir + aliments à racheter + ajouts à la main, à cocher en magasin. ———
let shopHorizon = 7;
function shoppingRows(owner = active) {
  const today = isoDate(),
    end = new Date(today + 'T12:00:00');
  end.setDate(end.getDate() + shopHorizon - 1);
  let needs = [];
  try {
    needs = shoppingNeeds(list('meal'), rows, owner, today, isoDate(end));
  } catch {
    needs = [];
  }
  const st = shoppingState(owner);
  const restock = owner === active ? [...restockSet()] : restockIds(pantryFoods(), id => stockItem(owner, id), today);
  return shoppingList({needs, restock, manual: st.manual || {}, checked: st.checked || {}, hidden: st.hidden || {}});
}
const sourceLabels = {planning: 'Planning', restock: 'À racheter', manual: 'Ajouté'};
function shopLine(r) {
  const f = r.foodId ? allFood(r.foodId) : null;
  const label = f?.name || r.text || r.foodId;
  const amount = r.g !== null && r.g !== undefined && f ? quantityText(r.foodId, r.g) : '';
  return `<li class="shop-row ${r.checked ? 'is-checked' : ''}"><label><input type="checkbox" data-shop-check="${e(r.key)}" ${r.checked ? 'checked' : ''}><span class="shop-box" aria-hidden="true">${icon('check')}</span><span class="shop-copy"><strong>${e(label)}</strong><small>${amount ? e(amount) + ' · ' : ''}${r.sources.map(x => sourceLabels[x]).join(' · ')}</small></span></label><button class="icon-button shop-remove" data-action="shop-remove" data-id="${e(r.key)}" aria-label="Retirer ${e(label)} de la liste">${icon('close')}</button></li>`;
}
function shoppingView() {
  const rowsNow = shoppingRows(),
    todo = rowsNow.filter(r => !r.checked),
    done = rowsNow.filter(r => r.checked);
  const catOf = r => (r.foodId ? allFood(r.foodId)?.category : null) || 'Divers';
  const cats = [...new Set(todo.map(catOf))].sort((a, b) => a.localeCompare(b, 'fr'));
  $('#pantry-body').innerHTML =
    `<form id="shop-form" class="shop-add-form"><label class="search-field"><span class="sr">Ajouter à la liste</span><input name="item" list="shop-foods" autocomplete="off" placeholder="Ajouter : lait, éponges, citron…" required></label><datalist id="shop-foods">${pantryFoods()
      .map(f => `<option value="${e(f.name)}"></option>`)
      .join('')}</datalist><button class="primary" aria-label="Ajouter">${icon('plus')}</button></form>
 <div class="shop-meta"><label>Repas prévus sur<select id="shop-horizon">${[3, 7, 14].map(n => `<option value="${n}" ${shopHorizon === n ? 'selected' : ''}>les ${n} prochains jours</option>`).join('')}</select></label></div>
 ${
   todo.length
     ? cats
         .map(
           c =>
             `<section class="shop-group"><h3>${e(c)}</h3><ul class="shop-list">${todo
               .filter(r => catOf(r) === c)
               .map(shopLine)
               .join('')}</ul></section>`
         )
         .join('')
     : `<div class="empty shop-empty">${icon('check')}<h3>${done.length ? 'Tout est dans le panier !' : 'Rien à acheter pour l’instant.'}</h3><p class="muted">Les aliments épuisés, ceux qui passent sous leur seuil et les besoins de ton planning arrivent ici tout seuls.</p></div>`
 }
 ${done.length ? `<section class="shop-group shop-done"><h3>Dans le panier · ${done.length}</h3><ul class="shop-list">${done.map(shopLine).join('')}</ul></section>` : ''}
 <div class="shop-actions">${done.length ? `<button class="primary" data-action="shop-done">${icon('pantry')}J’ai rangé les courses (${done.length})</button>` : ''}<button class="secondary" data-action="scan-restock">${icon('barcode')}Ranger en scannant</button>${rowsNow.length ? `<button class="text-button" data-action="shop-copy">${icon('arrow')}Copier ou partager la liste</button>` : ''}</div>
 <p class="muted footnote">Liste partagée en direct : vous pouvez la compléter à deux. Les quantités du planning tiennent compte de ton stock.</p>`;
}
// « J’ai rangé les courses » : on confirme ce qui a été acheté, et tout rejoint le stock.
function putAwayShopping() {
  const done = shoppingRows().filter(r => r.checked);
  if (!done.length) return;
  open(
    `<span class="eyebrow">RETOUR DE COURSES</span><h2>On range tout ça ?</h2><p class="muted">Indique ce que tu as acheté si tu le sais : la jauge sera juste. Laisse vide sinon.</p><form id="putaway-form">${done
      .map(r => {
        const f = r.foodId ? allFood(r.foodId) : null;
        if (!f) return `<div class="putaway-line"><strong>${e(r.text)}</strong><small>Rayé de la liste</small></div>`;
        const grams = gramsFor(f),
          factor = grams ? 1 : f.grams;
        return `<label class="putaway-line"><strong>${e(f.name)}</strong><span class="input-unit"><input name="buy_${e(r.key)}" data-factor="${factor}" type="text" data-decimal inputmode="decimal" data-min="0" data-max="100000" value="${r.g ? String(round(r.g / factor, 2)).replace('.', ',') : ''}" placeholder="?"><small>${e(grams ? 'g' : f.unit)}</small></span></label>`;
      })
      .join('')}<button class="primary">${icon('check')}Tout ranger dans le stock</button></form>`
  );
}
async function submitPutAway(form) {
  const done = shoppingRows().filter(r => r.checked),
    at = new Date().toISOString(),
    changes = [];
  for (const r of done) {
    const f = r.foodId ? allFood(r.foodId) : null;
    if (!f || !isIngredient(f)) continue;
    const input = form.elements.namedItem('buy_' + r.key),
      raw = input?.value.trim() || '',
      g = raw === '' ? null : round(decimal(raw) * Number(input.dataset.factor), 3),
      key = stockKey(active, f.id),
      old = payload('stock', key);
    if (g !== null && !(g >= 0 && g <= 100000)) throw Error('Vérifie les quantités achetées.');
    const next =
      g !== null && g > 0
        ? applyDelta(old, f, g, {at, profile: active, setFull: true})
        : {
            ...old,
            profile: active,
            foodId: f.id,
            selected: true,
            habitual: true,
            quantityG: null,
            quantityUpdatedAt: at
          };
    changes.push({kind: 'stock', key, expectedRev: row('stock', key)?.rev ?? null, payload: next});
  }
  if (changes.length) await commitItems(changes);
  await updateShopping(st => {
    const manual = {...st.manual},
      checked = {},
      hidden = {...st.hidden};
    for (const r of done) {
      if (r.manualKey) delete manual[r.manualKey];
      delete manual[r.key];
      delete hidden[r.key];
    }
    for (const [k, v] of Object.entries(st.checked || {})) if (!done.some(r => r.key === k)) checked[k] = v;
    return {...st, manual, checked, hidden};
  });
  stock = profileStock(pantryFoods(), rows, active);
  close();
  haptic([12, 50, 18]);
  sprinkle(24);
  pantryView = 'available';
  pantry();
  toast(
    `${changes.length} aliment${changes.length > 1 ? 's' : ''} rangé${changes.length > 1 ? 's' : ''} dans ton stock.`
  );
}
// Mise à jour de la liste, avec une nouvelle tentative si l’autre l’a modifiée au même moment.
async function updateShopping(change, owner = active) {
  const key = stockKey(owner, 'list');
  const run = () => {
    const st = shoppingState(owner);
    return save('shopping', key, change({profile: owner, manual: {}, checked: {}, hidden: {}, ...st}));
  };
  try {
    await run();
  } catch (err) {
    await reload();
    await run();
  }
}
function profiles() {
  app.innerHTML = `<section class="page-heading"><span class="eyebrow">À CHACUN SON ÉNERGIE</span><h1>Ton rythme.<br><em>Tes repères.</em></h1><p class="muted">Vos profils sont partagés. Chaque objectif garde son indépendance.</p></section><div class="profile-toolbar"><button class="primary" data-action="profile-edit">Ajuster mon profil ${icon('arrow')}</button></div><div id="profile-summary"></div><div class="settings-grid">${weightPanel()}${themeSetting()}${pushSetting()}</div><div class="profile-actions"><button class="text-button" data-action="refresh">${icon('refresh')}Actualiser les données</button><button class="text-button" data-action="logout">${icon('logout')}Se déconnecter</button></div>`;
  refreshPushSetting();
  const t = daily(),
    p = profile(active);
  $('#profile-summary').innerHTML = !t
    ? `<div class="empty"><div class="empty-icon">${icon('user')}</div><h3>Faisons connaissance.</h3><p>Quelques informations pour estimer tes repères<br>et composer des portions qui te correspondent.</p><button class="primary" data-action="profile-edit">Compléter mon profil ${icon('arrow')}</button></div>`
    : `<div class="profile-layout"><section class="panel profile-overview"><div class="profile-title"><span class="large-avatar">${e(name(active).slice(0, 1))}</span><div><span class="eyebrow">TES REPÈRES QUOTIDIENS</span><h2>${e(name(active))}</h2><p>${e(p.height)} cm · ${e(p.weight)} kg <span class="badge">${p.scale ? 'Avec balance' : 'Sans balance'}</span></p></div></div>${macros(t)}<div class="independent-note">${icon('spark')}<div><strong>Des repères indépendants.</strong><p>Calories : dépense estimée et déficit. Chaque macro : son propre repère. Aucune valeur n’est ajustée pour compenser une autre.</p></div></div><p class="muted footnote">Pour tes repas, seules les quantités d’ingrédients déterminent les macros et l’énergie déclarée.</p><details class="calculation-details"><summary>Comprendre mes repères</summary><p>Repos : ${fmtKcal(t.bmr)} kcal/j · Entretien estimé : ${fmtKcal(t.maintenance)} kcal/j · Déficit : ${e(p.deficit ?? 15)} %.</p><p>Activité globale : ${e(p.activity)}, sport compris. ${e(p.sessions || 0)} séance(s) de ${e(p.duration || 0)} min/semaine, sans ajout calorique automatique.</p><p>Les valeurs sont des estimations de départ, à individualiser selon ton évolution et ton entraînement. Elles ne constituent pas des besoins « idéaux » universels.</p></details></section><aside class="panel meal-breakdown"><span class="eyebrow">LA JOURNÉE EN QUATRE TEMPS</span><h3>À ton rythme.</h3>${Object.entries(
        labels
      )
        .map(([k, n]) => {
          const m = mealTarget(t, k);
          return `<div class="meal-share"><div><strong>${n}</strong><span>${fmtKcal(m.kcal)} kcal · repère</span></div><small>P ${fmtG(m.p)} g · G ${fmtG(m.c)} g · L ${fmtG(m.f)} g</small></div>`;
        })
        .join(
          ''
        )}<p class="muted footnote">Une proposition de répartition. Ajuste les quantités dans chaque plat selon ta journée.</p></aside></div>`;
}

function profileEditor() {
  const p = profile(active) || {
    name: name(active),
    sex: 'f',
    age: '',
    height: '',
    weight: '',
    activity: 1.4,
    deficit: 15,
    sessions: 0,
    duration: 0,
    scale: true
  };
  open(
    `<span class="eyebrow">FAIT POUR TOI</span><h2>Ton profil, ton énergie.</h2><p class="muted">Des repères personnalisés, sans rééquilibrage automatique entre les macros.</p><form id="profile-form"><label>Prénom<input name="name" value="${e(p.name)}" maxlength="50" required></label><div class="form-grid"><label>Âge<input name="age" type="number" inputmode="numeric" min="18" max="100" value="${e(p.age)}" required></label><label>Sexe pour l’équation<select name="sex"><option value="f" ${p.sex === 'f' ? 'selected' : ''}>Féminin</option><option value="m" ${p.sex === 'm' ? 'selected' : ''}>Masculin</option></select></label><label>Taille (cm)<input name="height" type="text" data-decimal inputmode="decimal" data-min="120" data-max="230" step=".1" value="${e(p.height)}" required></label><label>Poids (kg)<input name="weight" type="text" data-decimal inputmode="decimal" data-min="35" data-max="250" step=".1" value="${e(p.weight)}" required></label></div><label>Objectif de poids facultatif (kg)<input name="goalWeight" type="text" data-decimal inputmode="decimal" data-min="35" data-max="250" step=".1" value="${e(p.goalWeight || '')}"></label><label>Activité habituelle, sport compris<select name="activity">${[
      [1.4, 'Peu actif · journée surtout assise'],
      [1.6, 'Modérément actif · marche et sport réguliers'],
      [1.8, 'Actif · beaucoup de mouvement et sport'],
      [2, 'Très actif · travail physique et entraînement soutenu']
    ]
      .map(([v, n]) => `<option value="${v}" ${Number(p.activity) === v ? 'selected' : ''}>${n}</option>`)
      .join(
        ''
      )}</select></label><div class="form-grid"><label>Séances / semaine<input type="text" inputmode="decimal" data-decimal name="sessions" data-min="0" data-max="14" value="${p.sessions || 0}"></label><label>Minutes / séance<input type="text" inputmode="decimal" data-decimal name="duration" data-min="0" data-max="300" value="${p.duration || 0}"></label></div><label>Déficit choisi (%)<input name="deficit" type="text" data-decimal inputmode="decimal" data-min="0" data-max="20" value="${p.deficit ?? 15}" required><small>Le repère calorique en découle automatiquement. 15 % est un réglage de départ, pas une prescription.</small></label><div class="toggle-card"><div>${icon('scale')}<span><strong>J’ai une balance de cuisine</strong><small>Sinon, on utilise des mesures ménagères.</small></span></div><label class="switch"><input type="checkbox" name="scale" ${p.scale ? 'checked' : ''}><span aria-hidden="true"></span><span class="sr">J’ai une balance de cuisine</span></label></div><section class="form-section"><h3>Trois macros. Trois repères.</h3><p class="muted">Chaque quantité se calcule à partir du poids, indépendamment des calories et des autres macros.</p><div class="macro-inputs">${[
      ['proteinRatio', 'Protéines', 1.8, 'p'],
      ['carbRatio', 'Glucides', 3, 'c'],
      ['fatRatio', 'Lipides', 0.8, 'f']
    ]
      .map(
        ([k, n, v, macro]) =>
          `<label class="macro-field macro-${macro}"><span>${n}</span><div class="input-unit"><input name="${k}" type="text" data-decimal inputmode="decimal" data-min=".1" data-max="10" step=".1" value="${p[k] ?? v}" required><span>g/kg</span></div></label>`
      )
      .join(
        ''
      )}</div><small class="muted">Réglages initiaux : P 1,8 · G 3 · L 0,8 g/kg. À ajuster selon tes besoins et ton entraînement.</small></section><details class="calculation-details"><summary>Définir une macro précise en g/j</summary><p class="muted">Facultatif : la valeur remplace uniquement son propre repère. Laisse vide pour utiliser le coefficient g/kg.</p><div class="macro-inputs">${[
      ['manualP', 'Protéines'],
      ['manualC', 'Glucides'],
      ['manualF', 'Lipides']
    ]
      .map(
        ([k, n]) =>
          `<label>${n} (g/j)<input name="${k}" type="text" data-decimal inputmode="decimal" data-min="1" data-max="1500" step=".1" value="${e(p[k] || '')}"></label>`
      )
      .join(
        ''
      )}</div></details><label class="check eligibility"><input type="checkbox" name="adultEligible" ${p.adultEligible ? 'checked' : ''} required><span>Je suis adulte, hors grossesse/allaitement, sans restriction médicale connue pour cet objectif.</span></label><button class="primary">Enregistrer mes repères ${icon('check')}</button></form>`
  );
}

// ——— Scan de code-barres ———
let scanner = null,
  scanHint = null;
function stopCamera() {
  clearTimeout(scanHint);
  if (scanner) {
    scanner.stop();
    scanner = null;
  }
}
function scanScreen(target, mealId = '') {
  open(
    `<span class="eyebrow">SCANNER UN PRODUIT</span><h2>Vise le code-barres.</h2><div class="scan-frame"><video id="scan-video" muted playsinline></video><div class="scan-window" aria-hidden="true"><span class="scan-line"></span></div><div class="scan-tools" id="scan-tools"></div></div><p id="scan-status" class="muted" role="status">Autorise l’accès à la caméra pour scanner.</p><label class="photo-scan secondary-button" id="photo-scan">${icon('camera')}<span>Prendre une photo du code</span><input type="file" accept="image/*" capture="environment" id="scan-photo"></label><p class="muted scan-tip">Astuce : tiens le téléphone à 20–30 cm, le code bien à plat et éclairé. Touche l’image pour refaire la mise au point.</p><form id="scan-form" data-target="${e(target)}" data-meal="${e(mealId)}"><label>Ou saisis les chiffres sous le code-barres<input name="code" inputmode="numeric" autocomplete="off" maxlength="13" placeholder="13 chiffres" required></label><button class="secondary">${icon('barcode')}Rechercher ce code</button></form><p class="muted footnote">Fiches produits : Open Food Facts, base collaborative et gratuite. Vérifie toujours les valeurs avec l’étiquette.</p>`
  );
  const video = $('#scan-video'),
    status = $('#scan-status');
  $('#scan-photo').addEventListener('change', async ev => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    status.textContent = 'Lecture de la photo…';
    try {
      const code = await readBarcodeImage(file);
      if (!code) {
        status.textContent = 'Aucun code lisible sur cette photo. Rapproche-toi un peu, ou saisis les chiffres.';
        return;
      }
      haptic(30);
      await handleBarcode(code, target, mealId);
    } catch (err) {
      fail(err);
    }
  });
  video.parentElement.addEventListener('click', ev => {
    if (!scanner || ev.target.closest('button')) return;
    const r = video.getBoundingClientRect(),
      x = (ev.clientX - r.left) / r.width,
      y = (ev.clientY - r.top) / r.height;
    const dot = document.createElement('span');
    dot.className = 'focus-dot';
    dot.style.left = x * 100 + '%';
    dot.style.top = y * 100 + '%';
    video.parentElement.append(dot);
    setTimeout(() => dot.remove(), 900);
    scanner.focusAt(x, y);
  });
  startScan(video, code => handleBarcode(code, target, mealId).catch(fail))
    .then(ctrl => {
      if (!video.isConnected) {
        ctrl.stop();
        return;
      }
      scanner = ctrl;
      status.textContent = 'Recherche d’un code-barres…';
      renderScanTools();
      // Si rien n’est lu après quelques secondes, on met en avant la photo, plus nette de près.
      scanHint = setTimeout(() => {
        if (!scanner || !video.isConnected) return;
        status.textContent =
          'Ça ne capte pas ? Prends plutôt une photo : l’appareil photo fait mieux la mise au point.';
        $('#photo-scan')?.classList.add('nudge');
      }, 9000);
    })
    .catch(err => {
      if (!video.isConnected) return;
      video.closest('.scan-frame').hidden = true;
      $('.scan-tip')?.remove();
      status.textContent =
        (err?.name === 'NotAllowedError' ? 'Accès à la caméra refusé.' : 'Caméra indisponible.') +
        ' Prends une photo du code ou saisis les chiffres.';
    });
}
// Ranger ses courses en scannant : chaque produit reconnu rejoint le stock, la caméra reste ouverte.
let restockLog = [];
function restockScan() {
  stopCamera();
  restockLog = [];
  open(
    `<div id="restock-scan"><span class="eyebrow">RANGER MES COURSES</span><h2>Scanne tes produits un par un.</h2><div class="scan-frame"><video id="scan-video" muted playsinline></video><div class="scan-window" aria-hidden="true"><span class="scan-line"></span></div><div class="scan-tools" id="scan-tools"></div></div><p id="scan-status" class="muted" role="status">Autorise l’accès à la caméra pour scanner.</p><label class="photo-scan secondary-button">${icon('camera')}<span>Prendre une photo du code</span><input type="file" accept="image/*" capture="environment" id="scan-photo"></label><ul id="restock-log" class="restock-log"></ul><button class="primary" data-action="close">${icon('check')}Terminé</button></div>`
  );
  const video = $('#scan-video'),
    status = $('#scan-status');
  let busy = Promise.resolve();
  const onCode = code => (busy = busy.then(() => restockCode(code).catch(fail)));
  $('#scan-photo').addEventListener('change', async ev => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    status.textContent = 'Lecture de la photo…';
    const code = await readBarcodeImage(file).catch(() => null);
    if (code) onCode(code);
    else status.textContent = 'Aucun code lisible sur cette photo.';
  });
  video.parentElement.addEventListener('click', ev => {
    if (!scanner || ev.target.closest('button')) return;
    const r = video.getBoundingClientRect();
    scanner.focusAt((ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height);
  });
  startScan(video, onCode, {continuous: true})
    .then(ctrl => {
      if (!video.isConnected) return ctrl.stop();
      scanner = ctrl;
      status.textContent = 'Vise un code-barres : le produit s’ajoute tout seul.';
      renderScanTools();
    })
    .catch(err => {
      if (!video.isConnected) return;
      video.closest('.scan-frame').hidden = true;
      status.textContent =
        (err?.name === 'NotAllowedError' ? 'Accès à la caméra refusé.' : 'Caméra indisponible.') +
        ' Tu peux prendre chaque code en photo.';
    });
}
function renderRestockLog() {
  const box = $('#restock-log');
  if (!box) return;
  box.innerHTML = restockLog
    .map(
      x =>
        `<li class="${x.ok ? 'ok' : 'todo'}">${icon(x.ok ? 'check' : 'scale')}<span><strong>${e(x.name)}</strong><small>${e(x.note)}</small></span>${x.ok ? '' : `<button class="small-button quiet-pill" data-action="restock-complete" data-id="${e(x.code)}">Compléter</button>`}</li>`
    )
    .join('');
}
async function restockCode(code) {
  if (!validBarcode(code)) return;
  const status = $('#scan-status');
  let f = foods.find(x => x.barcode === code && isIngredient(x));
  const changes = [];
  if (!f) {
    if (status) status.textContent = 'Recherche du produit ' + code + '…';
    assertOnline();
    const found = await lookupBarcode(code);
    if (!found?.complete) {
      restockLog.unshift({
        code,
        ok: false,
        name: found?.name || 'Produit ' + code,
        note: found ? 'Valeurs incomplètes : à compléter' : 'Inconnu d’Open Food Facts : à créer',
        prefill: found || {barcode: code, name: '', source: 'Code-barres ' + code}
      });
      renderRestockLog();
      haptic([10, 40, 10]);
      if (status) status.textContent = 'Produit noté, à compléter à la fin. Scanne le suivant.';
      return;
    }
    const {complete, ...data} = found;
    f = {
      ...data,
      id: 'f_' + crypto.randomUUID(),
      category: 'Produits scannés',
      step: 1,
      isIngredient: true,
      isExtra: true,
      energySource: data.source
    };
    changes.push({kind: 'food', key: f.id, expectedRev: null, payload: f});
  }
  const key = stockKey(active, f.id),
    add = Number(f.packG) || Number(f.grams) || 100,
    next = applyDelta(payload('stock', key), f, add, {profile: active, setFull: true});
  changes.push({kind: 'stock', key, expectedRev: row('stock', key)?.rev ?? null, payload: next});
  await commitItems(changes);
  foods = foodsFor(active);
  stock = profileStock(pantryFoods(), rows, active);
  restockLog.unshift({code, ok: true, name: f.name, note: '+ ' + bothUnits(add, f)});
  renderRestockLog();
  haptic(18);
  if (status) status.textContent = f.name + ' ajouté. Scanne le suivant.';
}
function renderScanTools() {
  const box = $('#scan-tools');
  if (!box || !scanner) return;
  box.innerHTML =
    (scanner.zoomLevels.length > 1
      ? `<div class="zoom-switch" role="group" aria-label="Zoom">${scanner.zoomLevels.map(z => `<button type="button" data-action="scan-zoom" data-id="${z}" aria-pressed="${Math.abs(z - scanner.zoom) < 0.05}">${fmt(z, z % 1 ? 1 : 0)}×</button>`).join('')}</div>`
      : '') +
    (scanner.hasTorch
      ? `<button type="button" class="torch" data-action="scan-torch" aria-pressed="false" aria-label="Lampe">${icon('flash')}</button>`
      : '');
}
async function handleBarcode(code, target, mealId) {
  if (!validBarcode(code)) throw Error('Code-barres invalide : vérifie les chiffres (8 ou 13).');
  stopCamera();
  const known = foods.find(f => f.barcode === code);
  if (known) {
    const usable = target !== 'extra' || isExtra(known);
    if (target === 'extra' && usable) extraScreen(mealId || null, {productId: known.id});
    else foodEditor(known.id);
    toast(
      'Déjà dans ton catalogue : ' +
        known.name +
        '.' +
        (usable ? '' : ' Coche « Disponible en à-côté » pour l’utiliser ici.')
    );
    return;
  }
  if ($('#scan-status')) $('#scan-status').textContent = 'Recherche du produit ' + code + '…';
  assertOnline();
  const found = await lookupBarcode(code),
    prefill = found || {barcode: code, name: '', source: 'Code-barres ' + code};
  if (target === 'extra') extraScreen(mealId || null, prefill);
  else foodEditor('', prefill);
  toast(
    !found
      ? 'Produit absent d’Open Food Facts : complète la fiche avec l’étiquette.'
      : found.complete
        ? 'Produit trouvé. Vérifie les valeurs avant d’enregistrer.'
        : 'Produit trouvé, mais des valeurs manquent : complète-les avec l’étiquette.'
  );
}
function fillExtra(form, prefill) {
  if (prefill.productId) {
    form.elements.product.value = prefill.productId;
    return;
  }
  form.elements.product.value = '_new';
  const set = (n, v) => {
    if (form.elements[n] && v !== null && v !== undefined) form.elements[n].value = String(v).replace('.', ',');
  };
  set('productName', prefill.name);
  for (const k of ['p', 'c', 'f', 'kcal', 'grams']) set(k, prefill[k]);
  const preset = form.elements.measurePreset;
  if (prefill.unit && measures.includes(prefill.unit)) preset.value = prefill.unit;
  else if (prefill.unit) {
    preset.value = '_other';
    const wrap = form.querySelector('[data-custom-unit]'),
      input = wrap.querySelector('input');
    wrap.hidden = false;
    input.disabled = false;
    input.required = true;
    input.value = prefill.unit;
  }
}
function recipeDetail(rid, options = {}) {
  const r = recipes.find(r => r.id === rid);
  if (!r) return;
  const other = members.find(m => m.user_id !== active)?.user_id;
  detail = {
    rid,
    couple: !!options.couple,
    portions: options.portions || {},
    tab: options.tab || 'portion',
    planKeys: options.planKeys || {},
    batchId: options.batchId || crypto.randomUUID()
  };
  const missing = r.lines.filter(l => !stock.has(l.id)).map(l => foods.find(f => f.id === l.id).name);
  const plannedSlot =
    r.kind === 'breakfast'
      ? 'breakfast'
      : r.kind === 'snack'
        ? 'snack'
        : ['lunch', 'dinner'].includes(slot)
          ? slot
          : 'lunch';
  const hasPhoto = safeURL(r.photo) || r.photoPath;
  open(
    `${hasPhoto ? `<figure class="recipe-hero"><img class="cover" ${safeURL(r.photo) ? `src="${e(safeURL(r.photo))}"` : ''} ${r.photoPath ? `data-photo="${e(r.photoPath)}"` : ''} alt="${e(r.name)}" referrerpolicy="no-referrer"><figcaption class="photo-credit">${e(r.photoCredit)}</figcaption></figure>` : ''}<span class="eyebrow">${e({main: 'UN PLAT', breakfast: 'UN PETIT DÉJEUNER', snack: 'UNE COLLATION'}[r.kind] || 'UNE RECETTE')} À TON GOÛT</span><h2 class="recipe-title">${e(r.name)}</h2><details class="plan-section" id="schedule"><summary>Modifier la date ou le repas</summary><span class="eyebrow">UNE ENVIE BIEN ORGANISÉE</span><h3>On le prévoit pour quand ?</h3><form id="plan-form"><div class="form-grid"><label>Jour<input type="date" name="date" value="${day}" required></label><label>Repas<select name="slot">${Object.entries(
      labels
    )
      .map(([k, n]) => `<option value="${k}" ${k === plannedSlot ? 'selected' : ''}>${n}</option>`)
      .join(
        ''
      )}</select></label></div>${weekPicker(day)}<button class="accent">${icon('calendar')}Ajouter au planning</button></form></details><div class="recipe-meta"><span>${icon('clock')}Préparation ${r.prep} min</span><span>${icon('flame')}Cuisson ${r.cook} min</span>${r.rest ? `<span>Repos ${r.rest >= 60 ? round(r.rest / 60, 1) + ' h' : r.rest + ' min'}</span>` : ''}<span>${icon('dish')}${e(r.equipment)}</span></div>${missing.length ? `<p class="notice">À prévoir chez ${e(name(active))} : ${e(missing.join(', '))}.</p>` : ''}<div class="segmented recipe-tabs"><button data-action="recipe-tab" data-id="portion" aria-pressed="${detail.tab === 'portion'}">Ma portion</button><button data-action="recipe-tab" data-id="prepare" aria-pressed="${detail.tab === 'prepare'}">Préparer</button></div><div id="portion-pane" ${detail.tab !== 'portion' ? 'hidden' : ''}><div class="portion-mode-note">${icon('scale')}Grammes et équivalents en mesures ménagères</div>${other ? `<div class="toggle-card"><div>${icon('dish')}<span><strong>À table, tous les deux</strong><small>Deux portions réglables, une préparation.</small></span></div><label class="switch"><input type="checkbox" id="couple" ${detail.couple ? 'checked' : ''}><span aria-hidden="true"></span><span class="sr">Préparer une deuxième portion</span></label></div>` : ''}<div id="portion-result" aria-live="polite"></div></div><section class="recipe-preparation" id="prepare-pane" ${detail.tab !== 'prepare' ? 'hidden' : ''}><span class="eyebrow">MAINTENANT, EN CUISINE</span><h3>La préparation, pas à pas.</h3>${recipeSteps(r)}${r.safetyNote ? `<p class="footnote muted">${e(r.safetyNote)}</p>` : ''}<p class="footnote muted">Les étapes utilisent les ingrédients affichés ci-dessus. Les temps sont indicatifs ; ajuste la cuisson selon la taille des morceaux, les portions et ton appareil.</p></section><details class="recipe-tools"><summary>Personnaliser cette recette</summary><div class="stack"><button class="secondary" data-action="edit-recipe" data-id="${rid}">Modifier ingrédients et étapes</button><label class="upload-button">${icon('plus')}Choisir une photo<input id="photo-file" type="file" accept="image/*"></label>${row('recipe', rid) ? `<button class="text-button danger" data-action="delete-recipe" data-id="${rid}">${RECIPES.some(x => x.id === rid) ? 'Restaurer la recette initiale' : 'Supprimer cette recette'}</button>` : ''}</div></details><div class="sticky-cta"><div class="quick-warning" role="status"></div><div class="sticky-row"><button form="plan-form" class="primary quick-plan" type="submit"></button><button type="button" class="icon-button" data-action="show-schedule" aria-label="Choisir le jour et le repas">${icon('calendar')}</button></div></div>`
  );
  updatePortions();
  hydratePhotos(modal);
}
function recipeSteps(r) {
  return r.steps?.length
    ? `<ol class="recipe-steps">${r.steps.map((step, i) => `<li><label class="step-check"><input type="checkbox"><span>${String(i + 1).padStart(2, '0')} · ${e(step)}</span></label></li>`).join('')}</ol>`
    : `<div class="notice">Cette ancienne recette personnelle n’a pas encore d’étapes enregistrées. Ajoute-les via « Modifier ingrédients et étapes ».</div>`;
}
function updatePortions() {
  const r = recipes.find(r => r.id === detail.rid),
    users = [active];
  if (detail.couple) users.push(members.find(m => m.user_id !== active).user_id);
  detail.results = users.map(id => {
    detail.portions[id] ||= restoredPortion(r.lines, payload('portion', stockKey(id, r.id))?.lines);
    return {id, ...portion(detail.portions[id], foodsFor(id))};
  });
  renderPortions();
}
function renderPortions() {
  const scale = profile(active)?.scale ?? true;
  $('#portion-result').innerHTML = detail.results
    .map(
      a =>
        `<section class="portion-card"><div class="section-title"><div><span class="eyebrow">UNE PORTION POUR</span><h3>${e(name(a.id))}</h3>${payload('portion', stockKey(a.id, detail.rid)) ? '<small class="muted">Ta portion mémorisée</small>' : ''}</div><span class="badge">${scale ? 'Unités pratiques' : 'Mesures ménagères'}</span></div><div class="portion-nutrition">${macros(a.n)}</div><ul class="ingredients">${a.lines
          .map(l => {
            const f = foods.find(f => f.id === l.id),
              grams = gramsFor(f),
              q = formatQuantity(l.g, f, grams);
            return `<li><div class="ingredient-copy"><strong>${e(f.name)}</strong><small class="quantity-summary">${e(bothUnits(l.g, f))}</small></div><div class="quantity-control"><button type="button" data-action="portion-step" data-profile="${a.id}" data-food="${l.id}" data-direction="-1" aria-label="Réduire ${e(f.name)} pour ${e(name(a.id))}">${icon('minus')}</button><label class="quantity-edit"><span class="sr">Quantité de ${e(f.name)} pour ${e(name(a.id))}, en ${e(q.unit)}</span><input class="portion-amount" type="text" data-decimal inputmode="decimal" data-min="0" data-max="${grams ? 2000 : 2000 / f.grams}" step="any" value="${q.value}" data-profile="${a.id}" data-food="${l.id}" aria-label="Quantité de ${e(f.name)} pour ${e(name(a.id))}"><span class="quantity-unit">${e(q.unit)}</span></label>${scale ? `<button class="unit-switch" type="button" data-action="unit" data-id="${f.id}" aria-label="Afficher ${e(f.name)} en ${grams ? e(f.unit) : 'grammes'}" title="Afficher en ${grams ? e(f.unit) : 'grammes'}">${icon('swap')}<span>${grams ? e(f.unit.split(' ')[0]) : 'g'}</span></button>` : ''}<button type="button" data-action="portion-step" data-profile="${a.id}" data-food="${l.id}" data-direction="1" aria-label="Augmenter ${e(f.name)} pour ${e(name(a.id))}">${icon('plus')}</button></div></li>`;
          })
          .join(
            ''
          )}</ul><small class="muted footnote">${scale ? 'Modifie uniquement les quantités : les macros et calories se recalculent.' : 'Les mesures sont des estimations. Tu peux calibrer leur équivalence dans la fiche de chaque aliment.'}</small><div class="portion-save"><button data-action="batch" data-id="${a.id}">Diviser une préparation</button><button data-action="save-portion" data-id="${a.id}">${icon('check')}Mémoriser cette portion</button><button class="text-button" data-action="reset-portion" data-id="${a.id}">Portion de référence</button></div></section>`
    )
    .join('');
  if (detail.results.length === 2) {
    const totals = new Map();
    detail.results.forEach(a => a.lines.forEach(l => totals.set(l.id, (totals.get(l.id) || 0) + l.g)));
    $('#portion-result').innerHTML +=
      `<section class="panel combined-portions"><span class="eyebrow">POUR VOUS DEUX</span><h3>Le total à préparer.</h3><ul class="ingredients">${[...totals].map(([id, g]) => `<li><span>${e(foods.find(f => f.id === id).name)}</span><strong class="quantity-summary" data-total-food="${e(id)}">${e(quantityText(id, g))}</strong></li>`).join('')}</ul><small class="muted footnote">Les mesures ménagères sont approximatives.</small></section>`;
  }
  updateWarnings();
}
function updateTypedPortion(input) {
  const {profile: id, food: foodId} = input.dataset,
    food = foods.find(f => f.id === foodId);
  const g = decimal(input.value) * (gramsFor(food) ? 1 : food.grams);
  if (!Number.isFinite(g) || g < 0 || g > 2000) {
    input.setCustomValidity('Quantité hors limites.');
    return;
  }
  const lines = detail.portions[id],
    line = lines.find(l => l.id === foodId);
  line.g = g;
  const result = detail.results.find(r => r.id === id);
  Object.assign(result, portion(lines, foodsFor(id)));
  input.closest('li').querySelector('.quantity-summary').textContent = bothUnits(g, food);
  input.closest('.portion-card').querySelector('.portion-nutrition').innerHTML = macros(result.n);
  const total = modal.querySelector('[data-total-food="' + CSS.escape(foodId) + '"]');
  updateWarnings();
  if (total)
    total.textContent = bothUnits(
      detail.results.reduce((sum, r) => sum + (r.lines.find(l => l.id === foodId)?.g || 0), 0),
      food
    );
}
function changePortion(profileId, foodId, g) {
  if (!Number.isFinite(g) || g < 0 || g > 2000)
    throw Error('La quantité doit rester comprise entre zéro et 2 000 g par ingrédient.');
  detail.portions[profileId] = detail.portions[profileId].map(l => (l.id === foodId ? {...l, g: round(g, 2)} : l));
  updatePortions();
}
function scoreKey(owner, date) {
  return owner + ':' + date;
}

function compactTargets(owner) {
  const t = daily(owner);
  return t && {kcal: t.kcal, p: t.p, c: t.c, f: t.f};
}

function effectiveKey(owner, date) {
  return 'goals:' + owner + ':' + date;
}
function goalsAt(owner, date) {
  const snapshot = payload('scoreday', scoreKey(owner, date));
  if (snapshot?.targets) return snapshot;
  const history = list('scoreday')
    .map(r => r.payload)
    .filter(x => x.owner === owner && x.effectiveDate)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  const known = history.filter(x => x.effectiveDate <= date).at(-1);
  if (known) return known;
  return {targets: history[0]?.targets || compactTargets(owner), estimated: date < isoDate()};
}
function dayGoals(owner, date) {
  return goalsAt(owner, date).targets;
}

async function seedPastGoals() {
  const existing = new Set(list('scoreday').map(r => r.key)),
    additions = [];
  const today = isoDate();
  for (const {user_id: owner} of members) {
    if (list('scoreday').some(r => r.payload.owner === owner && r.payload.effectiveDate)) continue;
    const targets = compactTargets(owner);
    if (targets)
      additions.push({
        space_id: CONFIG.space,
        kind: 'scoreday',
        key: effectiveKey(owner, today),
        payload: {owner, effectiveDate: today, targets}
      });
  }
  for (const {payload: m} of list('meal')) {
    const key = scoreKey(m.profile, m.date);
    if (m.status !== 'consumed' || existing.has(key)) continue;
    const {targets, estimated} = goalsAt(m.profile, m.date);
    if (!targets) continue;
    existing.add(key);
    additions.push({
      space_id: CONFIG.space,
      kind: 'scoreday',
      key,
      payload: {targets, estimated: !!estimated, seenAtTarget: []}
    });
  }
  for (let i = 0; i < additions.length; i += 100) {
    checked(
      await db
        .from('fuel_items')
        .upsert(additions.slice(i, i + 100), {onConflict: 'space_id,kind,key', ignoreDuplicates: true})
    );
  }
  if (additions.length) rows = checked(await loadItems());
}

// ——— Stock et repas : ce qu’un repas validé retire est noté sur le repas, et rendu tel quel s’il est annulé. ———
const prefsKey = owner => stockKey(owner, '__prefs');
const autoDeduct = owner => payload('stock', prefsKey(owner))?.autoDeduct !== false;
const stockItem = (owner, id) => payload('stock', stockKey(owner, id));
const kitchenOf = m => m?.kitchenProfile || m?.profile;
let lastStockMove = null;
// Applique des écarts (en grammes) au stock d’une cuisine, en partant d’un état simulé si fourni.
function stockChangesFor(owner, deltas, sim = new Map()) {
  const merged = new Map();
  for (const d of deltas) merged.set(d.id, (merged.get(d.id) || 0) + d.g);
  const at = new Date().toISOString();
  return [...merged]
    .filter(([, g]) => g !== 0)
    .map(([id, g]) => {
      const key = stockKey(owner, id),
        food = allFood(id) || {id, grams: 100, step: 1},
        base = sim.has(key) ? sim.get(key) : payload('stock', key);
      return {
        kind: 'stock',
        key,
        expectedRev: row('stock', key)?.rev ?? null,
        payload: applyDelta(base, food, g, {at, profile: owner})
      };
    });
}
// Calcule, pour un lot de repas, les retraits et restitutions de stock ; met à jour la trace sur chaque repas.
function mealStockChanges(changes) {
  const sim = new Map(),
    out = new Map();
  let taken = 0,
    given = 0,
    owners = new Set();
  for (const c of changes) {
    if (c.kind !== 'meal' || !c.payload) continue;
    const before = payload('meal', c.key),
      owner = before?.deducted?.length ? kitchenOf(before) : kitchenOf(c.payload);
    const look = id => {
      const key = stockKey(owner, id);
      return sim.has(key) ? sim.get(key) : payload('stock', key);
    };
    const move = mealStockMove(before, c.payload, look, {deduct: autoDeduct(owner)});
    const {deducted, ...rest} = c.payload;
    c.payload = move.deducted.length ? {...rest, deducted: move.deducted} : rest;
    if (!move.deltas.length) continue;
    for (const ch of stockChangesFor(owner, move.deltas, sim)) {
      sim.set(ch.key, ch.payload);
      out.set(ch.key, ch);
    }
    owners.add(owner);
    for (const d of move.deltas) d.g < 0 ? taken++ : given++;
  }
  lastStockMove = out.size ? {taken, given, owners: [...owners]} : null;
  return [...out.values()];
}
async function commitMeals(changes, celebrate = false, products = []) {
  const meals = list('meal'),
    removed = new Set(changes.map(x => x.key));
  const after = [...meals.filter(m => !removed.has(m.key)), ...changes];
  const dates = new Map(),
    announcements = [];
  for (const change of changes) {
    for (const meal of [payload('meal', change.key), change.payload]) {
      if (meal?.status === 'consumed') dates.set(scoreKey(meal.profile, meal.date), meal);
    }
  }
  const dailyChanges = [];
  for (const [key, m] of dates) {
    const old = row('scoreday', key),
      {targets, estimated} = goalsAt(m.profile, m.date);
    if (!targets) continue;
    const before = dayTotals(meals, m.profile, m.date).consumed;
    const next = dayTotals(after, m.profile, m.date).consumed;
    const hits = celebrate ? newMilestones(before, next, targets) : [];
    dailyChanges.push({
      kind: 'scoreday',
      key,
      expectedRev: old?.rev ?? null,
      payload: {
        estimated: !!estimated,
        ...old?.payload,
        targets,
        lastChange: crypto.randomUUID()
      }
    });
    if (hits.length && m.profile === active) announcements.push(hits);
  }
  const stockChanges = mealStockChanges(changes);
  await commitItems([...products, ...changes, ...dailyChanges, ...stockChanges]);
  if (stockChanges.length) stock = profileStock(foods.filter(isIngredient), rows, active);
  return announcements.flat();
}

let celebrationTimer;
function announceMilestone(keys, date = day) {
  if (!keys?.length) return;
  const dialog = $('#celebration'),
    triple = keys.includes('all');
  const reached = bands.filter(b => triple || keys.includes(b.key));
  const goals = dayGoals(active, date),
    actual = dayTotals(list('meal'), active, date).consumed;
  const title = triple ? 'Le triplé !' : reached.length === 1 ? reached[0].label + ' !' : 'Double objectif !';
  const fmt = v => v.toLocaleString('fr-FR', {maximumFractionDigits: 1});
  const chips = reached
    .map(b => `<li><strong>${e(b.label)}</strong> ${fmt(actual[b.key])} / ${fmt(goals[b.key])} g</li>`)
    .join('');
  const colors = ['#ffc268', '#d8fa99', '#ff8a66', '#87dfc6'];
  const confetti = Array.from(
    {length: triple ? 76 : 48},
    (_, i) =>
      `<i style="left:${Math.random() * 100}%;--delay:${Math.random() * 1.25}s;--drift:${Math.random() * 120 - 60}px;--spin:${Math.round(Math.random() * 600 - 300)}deg;background:${colors[i % 4]}"></i>`
  ).join('');
  clearTimeout(celebrationTimer);
  dialog.innerHTML = `<div class="confetti" aria-hidden="true">${confetti}</div>
 <div class="victory"><div class="sticker-stage"><div class="sticker-pair">${(stickerOwner === session?.user.id ? stickerUrls : []).map(url => '<img src="' + url + '" alt="">').join('')}</div></div>
 <p>Bravo, ${e(name(active))} !</p><h2 id="victory-title">${title}</h2>
 <ul>${chips}</ul><button type="button" autofocus>Continuer</button></div>`;
  if (!dialog.open) dialog.showModal();
  dialog.onclick = () => dialog.close();
  celebrationTimer = setTimeout(() => {
    if (dialog.open) dialog.close();
  }, 6500);
}

const shortDay = date =>
  new Date(date + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'short', day: 'numeric', month: 'short'});
function calorieNotice(kcal, target) {
  if (!Number.isFinite(kcal) || !Number.isFinite(target) || kcal <= target) return '';
  return 'Attention, le total prévu dépasse ta cible de ' + Math.ceil(kcal - target).toLocaleString('fr-FR') + ' kcal.';
}

function reviewDay(entries) {
  const {consumed, projected, pending, eaten} = dayTotals(entries, active, day),
    t = dayGoals(active, day);
  const future = day > isoDate(),
    shown = future ? projected : consumed;
  const warning = calorieNotice(projected.kcal, t?.kcal);
  const score = (future ? pending + eaten : eaten) ? dayScore(shown, t) : null;
  const values = n =>
    ['kcal', 'p', 'c', 'f']
      .map(
        (k, i) =>
          (k === 'kcal' ? fmtKcal(n[k], '?') : fmtG(n[k], '?')) + ' ' + ['kcal', 'g prot.', 'g gluc.', 'g lip.'][i]
      )
      .join(' · ');
  return `<div class="section-title"><div><span class="eyebrow">TA JOURNÉE EN UN REGARD</span><h3 tabindex="-1" id="day-summary-title">${e(new Date(day + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'long', day: 'numeric', month: 'long'}))}</h3></div><span class="badge">${future ? 'Total prévu' : 'Consommé'}</span></div>
 <p class="planner-score"><span>${future ? 'Score prévu' : day === isoDate() ? 'Score en cours' : 'Score du jour'}</span><strong>${score ?? '—'} <small>/ 100</small></strong></p>
 ${t && Number.isFinite(shown.p) ? `<p class="remaining">${shown.p < t.p ? (future ? 'Il manquerait ' : 'Encore ') + Math.ceil(t.p - shown.p) + ' g de protéines pour atteindre ta cible.' : 'Ta cible de protéines est atteinte' + (future ? ' dans le planning.' : '.')}</p>` : ''}
 <details class="day-nutrients"><summary>Calories et macros</summary>${macros(shown)}
 ${!future && pending ? `<p class="projection"><strong>Avec les repas prévus</strong> ${values(projected)}</p>` : future && eaten ? `<p class="projection"><strong>Déjà consommé</strong> ${values(consumed)}</p>` : ''}
 ${
   t
     ? `<div class="daily-progress">${[{key: 'kcal', label: 'Énergie'}, ...bands]
         .map(b => {
           const k = b.key,
             unit = k === 'kcal' ? 'kcal' : 'g',
             value = shown[k],
             known = Number.isFinite(value);
           const ratio = known ? value / t[k] : 0;
           const reached = k !== 'kcal' && targetReached(value, t[k]);
           const factor = b.high ? 1.35 : 1;
           return `<div class="progress-item progress-${k}"><div><span>${b.label}</span><strong>${known ? (k === 'kcal' ? fmtKcal(value) : fmtG(value)) : '?'} / ${k === 'kcal' ? fmtKcal(t[k]) : fmtG(t[k])} ${unit}</strong></div>
  <div class="macro-track" aria-hidden="true"><i style="width:${Math.min(100, (ratio / factor) * 100)}%"></i>${b.high ? `<b style="left:${(b.low / factor) * 100}%;width:${((b.high - b.low) / factor) * 100}%"></b>` : ''}</div>
  <small>${!known ? 'À compléter' : reached ? (future ? '✓ Cible prévue atteinte' : '✓ Cible atteinte') : k === 'kcal' ? (value <= t[k] ? 'Disponible · ' + fmtKcal(t[k] - value) : 'Au-dessus · ' + fmtKcal(Math.ceil(value - t[k]))) + ' ' + unit : 'Zone · ' + fmtG(t[k] * b.low) + '–' + fmtG(t[k] * b.high) + ' g'}</small></div>`;
         })
         .join('')}</div>`
     : '<p class="muted">Complète ton profil pour voir tes repères journaliers.</p>'
 }
 </details>${warning ? `<p class="calorie-notice">${e(warning)}</p>` : ''}`;
}

function warningSlot() {
  return '<div class="meal-warning" role="status" aria-live="polite"></div>';
}

function updateQuickPlan(form) {
  const dates = Array.from(form.querySelectorAll('[name=days]:checked'), x => x.value),
    slot = form.elements.slot.value;
  const when = {breakfast: 'au petit déjeuner', lunch: 'au déjeuner', snack: 'en collation', dinner: 'au dîner'};
  const quick = modal.querySelector('.quick-plan');
  quick.textContent =
    dates.length === 1 ? 'Prévoir ' + shortDay(dates[0]) + ' ' + when[slot] : 'Prévoir sur ' + dates.length + ' jours';
  quick.disabled = !dates.length || !!form._saving;
}
function updateWarnings() {
  const quickForm = $('#plan-form');
  if (quickForm) updateQuickPlan(quickForm);
  const outlet = modal.querySelector('.meal-warning,.quick-warning');
  if (!outlet) return;
  const form = outlet.closest('form') || quickForm,
    fd = new FormData(form),
    date = String(fd.get('date') || '');
  let dates = fd.getAll('days'),
    portions = [],
    skip = new Set();
  if (form.id === 'plan-form') portions = (detail?.results || []).map(r => ({profile: r.id, n: r.n}));
  if (form.id === 'manual-form') {
    if (fd.has('consumed')) dates = [date];
    const lines = draftLines.filter(l => Number.isFinite(l.g) && l.g > 0);
    if (lines.length) portions = [{profile: active, n: nutrition(lines, foods)}];
  }
  if (form.id === 'extra-form') {
    const v = extraValues(form);
    if (fd.has('consumed')) dates = [date];
    if (v) portions = [{profile: active, n: v.n}];
  }
  if (form.id === 'transfer-form') {
    const meal = row('meal', form.dataset.id);
    if (!meal) return;
    const group =
      fd.has('batch') && meal.payload.batchId
        ? list('meal').filter(x => x.payload.batchId === meal.payload.batchId)
        : [meal];
    portions = group.map(x => x.payload);
    if (form.dataset.mode === 'move') {
      dates = [date];
      skip = new Set(group.map(x => x.key));
    }
  }
  if (form.id === 'meal-ingredients') {
    const meal = row('meal', form.dataset.id);
    const updated = previewVariant(form);
    if (!updated) {
      outlet.replaceChildren();
      return;
    }
    dates = [meal.payload.date];
    portions = [updated];
    skip.add(meal.key);
  }
  const additions = new Map();
  for (const m of portions) additions.set(m.profile, (additions.get(m.profile) || 0) + (m.n?.kcal ?? NaN));
  const warnings = [];
  for (const d of dates.filter(Boolean))
    for (const [owner, kcal] of additions) {
      const current = dayTotals(list('meal'), owner, d, skip).projected.kcal;
      if (current == null || !(kcal > 0)) continue;
      const warning = calorieNotice(current + kcal, dayGoals(owner, d)?.kcal);
      if (warning)
        warnings.push(
          `<li><strong>${e(shortDay(d))}${additions.size > 1 ? ' · ' + e(name(owner)) : ''}</strong> · ${e(warning)}</li>`
        );
    }
  const markup = warnings.length ? '<ul class="calorie-notice">' + warnings.join('') + '</ul>' : '';
  if (outlet.innerHTML !== markup) outlet.innerHTML = markup;
}

function ingredientScreen(id) {
  const item = row('meal', id),
    m = item.payload;
  if (m.status !== 'planned') return;
  const source = m.originalLines || m.lines,
    used = new Set(m.lines.map((l, i) => l.originalIndex ?? i));
  open(`<span class="eyebrow">PORTION PLANIFIÉE · ${e(shortDay(m.date))}</span><h2>${e(m.name)}</h2>
 <form id="meal-ingredients" data-id="${e(id)}" data-rev="${item.rev}">
 <fieldset class="variant-lines"><legend>Ingrédients de cette portion</legend>
 ${source.map((l, i) => `<label class="check"><input type="checkbox" name="include" value="${i}" ${used.has(i) ? 'checked' : ''}><span>${e(l.name || l.id)}<small>${e(bothUnits(l.g, l.measure || foods.find(f => f.id === l.id) || {grams: 100, unit: 'portion', step: 0.5}))}</small></span></label>`).join('')}</fieldset>
 <p class="muted">Décoche ce que tu ne cuisineras pas. Tu pourras le remettre ici.</p>
 ${source.some(l => !l.per100) ? '<p class="footnote muted">Cette ancienne portion utilise les valeurs actuelles des aliments lors de la modification.</p>' : ''}
 <div id="variant-preview" aria-live="polite"></div>${warningSlot()}<button class="primary">Enregistrer ma portion</button></form>${m.steps?.length ? '<details><summary>Préparation de la recette d’origine</summary>' + recipeSteps({steps: m.steps}) + '</details>' : ''}`);
  refreshVariant();
}

function previewVariant(form) {
  const meal = payload('meal', form.dataset.id);
  const included = new Set(new FormData(form).getAll('include').map(Number));
  if (meal.lines.length === included.size && meal.lines.every((l, i) => included.has(l.originalIndex ?? i)))
    return meal;
  try {
    return mealVariant(meal, included, foods);
  } catch {
    return null;
  }
}

function refreshVariant() {
  const form = $('#meal-ingredients'),
    updated = previewVariant(form);
  $('#variant-preview').innerHTML = updated
    ? macros(updated.n)
    : '<p class="notice">Garde au moins un ingrédient avec des valeurs nutritionnelles complètes.</p>';
  form.querySelector('button.primary').disabled = !updated;
  updateWarnings();
}

function scoreHistory(report) {
  const scores = new Map(),
    today = isoDate();
  let estimate = false;
  for (const [date, total] of report.days) {
    if (date >= today) continue;
    const goals = payload('scoreday', scoreKey(active, date)),
      score = dayScore(total, goals?.targets);
    if (score !== null) {
      scores.set(date, score);
      estimate ||= !!goals.estimated;
    }
  }
  const average = scores.size ? Math.round([...scores.values()].reduce((a, b) => a + b, 0) / scores.size) : null;
  return {scores, average, estimate};
}

function plannerEntry({key, payload: m}) {
  const id = e(key),
    done = m.status === 'consumed';
  return `<article class="agenda-entry ${done ? 'is-done' : ''}" data-swipe="${id}"><div class="agenda-main"><div><small>${e(m.entryType === 'extra' ? extraCaption(m) : labels[m.slot])}</small>
 <strong>${e(m.name)}</strong><small>${fmtKcal(m.n?.kcal, '?')} kcal · ${fmtG(m.n?.p, '?')} g protéines</small></div>
 <button class="consume-button ${done ? 'is-consumed' : ''}" data-action="meal-toggle" data-id="${id}" aria-pressed="${done}" aria-label="${done ? 'Annuler la consommation de' : 'Valider'} ${e(m.name)}">${icon('check')}${done ? 'Consommé' : 'Valider'}</button></div>
 <details class="entry-menu"><summary>Options<span class="sr"> pour ${e(m.name)}</span></summary><div class="entry-actions">
 <button data-action="meal-show" data-id="${id}">${done ? 'Ma portion' : 'Ajuster ma portion'}</button>
 ${m.entryType !== 'extra' ? `<button data-action="extra" data-id="${id}">Ajouter un à-côté</button>` : ''}
 <button data-action="meal-transfer" data-id="${id}" data-mode="duplicate">Dupliquer</button>
 <button data-action="meal-transfer" data-id="${id}" data-mode="move">Déplacer</button>
 <button class="danger" data-action="meal-delete" data-id="${id}">Supprimer</button></div></details></article>`;
}

function dayStrip(dates, entries) {
  return `<div class="day-strip" aria-label="Jours de la semaine">${dates
    .map(d => {
      const date = new Date(d + 'T12:00:00'),
        count = entries.filter(x => x.payload.date === d).length;
      return `<button data-action="select-day" data-id="${d}" aria-label="${shortDay(d)} · ${count} entrée(s)" aria-pressed="${day === d}"><small>${date.toLocaleDateString('fr-FR', {weekday: 'short'}).replace('.', '')}</small><strong>${date.getDate()}</strong><i aria-hidden="true" class="date-dot ${count ? 'has-entries' : ''}"></i></button>`;
    })
    .join('')}</div>`;
}

function planner() {
  const entries = list('meal').filter(x => x.payload.profile === active),
    dates = weekDates(day),
    now = isoDate();
  const selected = entries
    .filter(x => x.payload.date === day)
    .sort((a, b) => slotOrderIndex(a.payload) - slotOrderIndex(b.payload));
  const meals = selected.filter(x => x.payload.entryType !== 'extra'),
    extras = selected.filter(x => x.payload.entryType === 'extra');
  const long = new Date(day + 'T12:00:00').toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long'
  });
  app.innerHTML = `<section class="page-heading compact-heading split-heading"><div><span class="eyebrow">CHEZ ${e(name(active)).toUpperCase()}</span><h1>Ton planning.</h1></div>${moreMenu(
    [
      ['journal', 'trend', 'Mon historique'],
      ['shopping', 'pantry', 'Ma liste de courses'],
      ['extra', 'plus', 'Ajouter un à-côté']
    ]
  )}</section>
 <div class="week-navigation"><button class="icon-button" data-action="week" data-direction="-1" aria-label="Semaine précédente">${icon('chevron', 'rotate')}</button><span>${shortDay(dates[0])} – ${shortDay(dates[6])}</span>${day !== now ? `<button class="text-button today-link" data-action="select-day" data-id="${now}">Aujourd’hui</button>` : ''}<button class="icon-button" data-action="week" data-direction="1" aria-label="Semaine suivante">${icon('chevron')}</button></div>${dayStrip(dates, entries)}
 <section class="panel agenda"><div class="agenda-heading"><h2 class="first-cap">${e(long)}</h2><button class="primary small-button" data-action="catalog">${icon('plus')}Un plat</button></div>
 ${meals.map(plannerEntry).join('') || '<p class="muted">Aucun repas prévu.</p>'}
 <div class="agenda-heading"><h3>À-côtés</h3><button class="text-button" data-action="extra">${icon('plus')}Ajouter</button></div>
 ${extras.map(plannerEntry).join('') || '<p class="muted">Un grignotage, un dessert ou un supplément au repas.</p>'}</section>
 <section class="panel daily-summary">${reviewDay(entries)}</section>`;
}

function recentMeals() {
  const seen = new Set(),
    recent = list('meal')
      .filter(
        x =>
          x.payload.profile === active &&
          x.payload.status === 'consumed' &&
          x.payload.entryType !== 'extra' &&
          x.payload.date <= isoDate()
      )
      .sort((a, b) => b.payload.date.localeCompare(a.payload.date))
      .filter(({payload: m}) => {
        const key = m.recipe || m.name;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5);
  return recent.length
    ? `<section><h3>Récemment mangés</h3><div class="stack">${recent.map(({key, payload: m}) => `<button data-action="recent-repeat" data-id="${e(key)}">${e(m.name)} · ${shortDay(m.date)}</button>`).join('')}</div></section>`
    : '';
}
function catalogResults(q) {
  $('#catalog-results').innerHTML =
    recipes
      .filter(r => r.name.toLocaleLowerCase('fr').includes(q.toLocaleLowerCase('fr')))
      .map(
        r =>
          `<button data-action="detail" data-id="${r.id}">${e(r.name)} · ${r.prep + r.cook} min ${feasible(r, stock) ? '✓' : '· ingrédients à prévoir'}</button>`
      )
      .join('') || '<p>Aucun plat trouvé.</p>';
}
function unitsField(unit) {
  const custom = !measures.includes(unit);
  return `<label>Mesure sans balance<select name="measurePreset">${measures.map(x => `<option value="${e(x)}" ${x === unit ? 'selected' : ''}>${e(x)}</option>`).join('')}<option value="_other" ${custom ? 'selected' : ''}>Autre…</option></select></label>
 <label data-custom-unit ${custom ? '' : 'hidden'}>Nom de ta mesure<input name="unit" maxlength="50" value="${e(custom ? unit : '')}" ${custom ? 'required' : 'disabled'}></label>`;
}
function chosenUnit(fd) {
  return String((fd.get('measurePreset') === '_other' ? fd.get('unit') : fd.get('measurePreset')) || '').trim();
}

const standalone = new Set(
  'tuna egg halloumi mozz oat bread tomato cherry peach avocado cucumber beet cashew skyr pepper banana apple pear strawberry blueberry raspberry mango pineapple kiwi fromageblanc almond walnut darkchoc wholebread milk carrot corn feta water'.split(
    ' '
  )
);
function isIngredient(f) {
  return f.isIngredient ?? f.usage !== 'extra';
}
function isExtra(f) {
  return (
    f.isExtra ??
    (f.usage === 'extra' || standalone.has(f.id) || /^(yaourt|biscuit|burrata|emmental|compote)\b/i.test(f.name))
  );
}
function extraProducts() {
  return foods.filter(isExtra);
}
function draftFoods() {
  return foods.filter($('#manual-form') ? isExtra : isIngredient);
}
function allFood(id) {
  return foods.find(f => f.id === id) || payload('food', id);
}
function extraCaption(m) {
  const linked = m.withMeal && payload('meal', m.withMeal);
  if (linked && linked.profile === m.profile && linked.date === m.date && linked.slot === m.slot)
    return 'Avec ' + linked.name;
  return m.slot === 'snack' ? 'Grignotage' : 'En plus · ' + (labels[m.slot] || 'Repas');
}
function extraScreen(mealId, prefill) {
  const meal = mealId && payload('meal', mealId),
    date = meal?.date || day;
  const products = extraProducts().sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  const opts = items => items.map(f => `<option value="${e(f.id)}">${e(f.name)}</option>`).join('');
  const selectedSlot = meal?.slot || 'snack';
  open(`<h2>Ajouter un à-côté</h2><button type="button" class="secondary scan-start" data-action="scan" data-id="extra" data-meal="${e(mealId || '')}">${icon('barcode')}Scanner un produit</button><form id="extra-form" data-meal="${e(mealId || '')}" data-barcode="${e(prefill?.barcode || '')}">
 <label>Produit<select name="product">${products.length ? `<optgroup label="Vos produits">${opts(products)}</optgroup>` : ''}<option value="_new">Nouveau produit…</option></select></label>
 <button type="button" class="text-button" data-action="edit-extra-roles">Modifier la fiche du produit</button><fieldset id="new-product"><legend>Étiquette du produit</legend><label>Nom du produit<input name="productName" maxlength="100" placeholder="Yaourt vanille, biscuit avoine…" required></label>
 ${targetForm({p: '', c: '', f: '', kcal: ''})}${unitsField('pièce')}<label>Grammes par mesure<input name="grams" data-decimal inputmode="decimal" data-min=".1" data-max="2000" placeholder="Ex. 125 pour un pot" required></label>
 <label class="check"><input type="checkbox" name="alsoIngredient">Utiliser aussi comme ingrédient de recette</label></fieldset>
 <div class="form-grid"><label>Quantité<input name="amount" data-decimal inputmode="decimal" data-min=".001" value="1" required></label>
 <label>Unité<select name="amountUnit"><option value="measure">Mesure</option><option value="grams">Grammes</option></select></label></div>
 <div id="extra-preview" aria-live="polite"></div><div class="form-grid"><label>Jour<input name="date" type="date" value="${date}" required></label>
 <label>Moment<select name="slot">${Object.entries(labels)
   .map(
     ([k, v]) =>
       `<option value="${k}" ${selectedSlot === k ? 'selected' : ''}>${k === 'snack' ? 'Grignotage / collation' : 'Avec le ' + v.toLowerCase()}</option>`
   )
   .join('')}</select></label></div>
 ${meal ? `<small>Depuis le plat « ${e(meal.name)} ».</small>` : ''}
 <label class="check"><input type="checkbox" name="consumed" ${date <= isoDate() ? 'checked' : ''}>Déjà consommé</label>
 <div id="extra-days" ${date <= isoDate() ? 'hidden' : ''}>${weekPicker(date)}</div>${warningSlot()}
 <button class="primary">Enregistrer l’à-côté</button></form>
 <button class="text-button" data-action="manual-meal" data-id="${e(mealId || '')}">Composer avec plusieurs aliments</button>`);
  if (prefill) fillExtra($('#extra-form'), prefill);
  refreshExtra();
}
function extraValues(form) {
  const fd = new FormData(form),
    fresh = fd.get('product') === '_new';
  const product = fresh
    ? {
        id: stableKey(form, 'product'),
        name: String(fd.get('productName') || '').trim(),
        usage: 'extra',
        source: 'Étiquette personnelle',
        isExtra: true,
        isIngredient: fd.has('alsoIngredient'),
        category: 'À-côtés',
        ...Object.fromEntries(['p', 'c', 'f', 'kcal', 'grams'].map(k => [k, decimal(fd.get(k))])),
        unit: chosenUnit(fd),
        step: 0.5,
        ...(form.dataset.barcode ? {barcode: form.dataset.barcode} : {})
      }
    : allFood(fd.get('product'));
  if (
    !product?.name ||
    !product.unit ||
    !(product.grams > 0) ||
    ['p', 'c', 'f', 'kcal'].some(k => !Number.isFinite(product[k]) || product[k] < 0) ||
    product.p + product.c + product.f > 101
  )
    return null;
  const g = decimal(fd.get('amount')) * (fd.get('amountUnit') === 'measure' ? product.grams : 1);
  if (!Number.isFinite(g) || g <= 0 || g > 2000) return null;
  const line = snapshotLine({id: product.id, g}, product);
  return {product, fresh, line, n: nutrition([line], [product])};
}
function refreshExtra() {
  const form = $('#extra-form'),
    fd = new FormData(form),
    fresh = form.elements.product.value === '_new';
  form.querySelector('[data-action=edit-extra-roles]').hidden = fresh;
  const fields = $('#new-product');
  fields.hidden = !fresh;
  fields.disabled = !fresh;
  const unit = fresh ? chosenUnit(new FormData(form)) : allFood(fd.get('product'))?.unit;
  form.elements.amountUnit.options[0].textContent = unit || 'Mesure';
  $('#extra-days').hidden = form.elements.consumed.checked;
  const v = extraValues(form);
  $('#extra-preview').innerHTML = v ? `<p>${e(bothUnits(v.line.g, v.product))}</p>${macros(v.n)}` : '';
  updateWarnings();
}
async function recordExtra(form, fd) {
  const v = extraValues(form);
  if (!v) throw Error('Vérifie le nom, les valeurs nutritionnelles et la quantité (2 000 g maximum).');
  const consumed = fd.has('consumed'),
    dates = consumed ? [String(fd.get('date'))] : selectedDates(fd);
  const changes = dates.map(date => ({
    kind: 'meal',
    key: stableKey(form, 'extra:' + date),
    expectedRev: null,
    payload: {
      profile: active,
      kitchenProfile: active,
      date,
      slot: fd.get('slot'),
      entryType: 'extra',
      withMeal: form.dataset.meal || null,
      name: v.product.name,
      status: consumed ? 'consumed' : 'planned',
      nutritionVersion: 6,
      n: v.n,
      lines: [v.line]
    }
  }));
  const products = v.fresh ? [{kind: 'food', key: v.product.id, expectedRev: null, payload: v.product}] : [];
  const hits = await commitMeals(changes, consumed, products);
  if (products.length) foods = foodsFor(active);
  day = dates[0];
  close();
  render();
  announceMilestone(hits);
}

function manualMeal(mealId) {
  const meal = mealId && payload('meal', mealId);
  draftLines = [];
  open(
    `<span class="eyebrow">À-CÔTÉS</span><h2>Composer un à-côté</h2><p class="muted">Ajoute les aliments consommés et leurs quantités. Les macros et les calories sont calculées à partir de ces ingrédients.</p><form id="manual-form" data-meal="${e(mealId || '')}"><label>Nom<input name="name" maxlength="100" required placeholder="Yaourt et biscuits…"></label><div class="form-grid"><label>Date<input type="date" name="date" value="${meal?.date || day}" required></label><label>Moment<select name="slot">${Object.entries(
      labels
    )
      .map(([k, n]) => `<option value="${k}" ${k === (meal?.slot || 'snack') ? 'selected' : ''}>${n}</option>`)
      .join(
        ''
      )}</select></label></div><div id="draft-lines"></div><div id="draft-nutrition"></div>${ingredientPicker()}<label class="check"><input type="checkbox" name="consumed" ${(meal?.date || day) <= isoDate() ? 'checked' : ''}>Déjà consommé</label><div id="manual-days" ${(meal?.date || day) <= isoDate() ? 'hidden' : ''}>${weekPicker(meal?.date || day)}</div>${warningSlot()}<button class="primary">Enregistrer l’à-côté ${icon('check')}</button></form>`
  );
  renderDraft();
}

function foodEditor(id, prefill) {
  const f = foods.find(f => f.id === id) || {
    id: '',
    name: '',
    kcal: null,
    p: 0,
    c: 0,
    f: 0,
    grams: 100,
    step: 0.5,
    unit: 'portion',
    category: 'Autres',
    source: 'Étiquette personnelle',
    ...(prefill || {})
  };
  open(
    `<span class="eyebrow">TON CATALOGUE, À TA MAIN</span><h2>${id ? 'Ajuster' : 'Ajouter'} un aliment.</h2>${!id && !prefill ? `<button type="button" class="secondary scan-start" data-action="scan" data-id="food">${icon('barcode')}Scanner un code-barres</button>` : ''}${prefill?.barcode ? `<p class="badge">${icon('barcode')}Code ${e(prefill.barcode)}</p>` : ''}${!id && !prefill ? `<label>Ou modifier un aliment existant<select id="food-edit-select"><option value="">Un nouvel aliment…</option>${foods.map(x => `<option value="${x.id}">${e(x.name)}</option>`).join('')}</select></label>` : ''}<form id="food-form" data-id="${e(f.id)}" data-barcode="${e(f.barcode || '')}">${id && members.length > 1 ? `<div class="toggle-card scope-card"><div>${icon('user')}<span><strong>Seulement chez ${e(name(active))}</strong><small>${f.ownOverride ? 'Ta version personnelle de cet aliment.' : 'Décoche pour modifier aussi la fiche de ' + e(name(members.find(m => m.user_id !== active)?.user_id)) + '.'}</small></span></div><label class="switch"><input type="checkbox" name="onlyMe" checked><span aria-hidden="true"></span><span class="sr">Modifier seulement pour moi</span></label></div>` : ''}${f.ownOverride ? `<button type="button" class="text-button" data-action="food-reset" data-id="${e(f.id)}">Revenir à la fiche commune</button>` : ''}<div class="form-grid"><label class="check"><input name="asIngredient" type="checkbox" ${!id || isIngredient(f) ? 'checked' : ''}>Ingrédient de recette</label><label class="check"><input name="asExtra" type="checkbox" ${isExtra(f) ? 'checked' : ''}>Disponible en à-côté</label></div><label>Nom et état<input name="name" value="${e(f.name)}" placeholder="Riz sec, lentilles cuites…" maxlength="100" required></label><label>Catégorie<select name="category">${[...new Set(foods.map(x => x.category).concat('Autres'))].map(c => `<option ${c === f.category ? 'selected' : ''}>${e(c)}</option>`).join('')}</select></label><div class="form-section"><h3>Les macros pour 100 g.</h3><p class="muted">Recopie les protéines, glucides et lipides de ton étiquette.</p>${targetForm(f, '', 'food')}<p class="source-note">${e(f.source || 'Valeurs saisies manuellement')}${f.sourceNote ? '<br>' + e(f.sourceNote) : ''}${safeURL(f.sourceURL) ? `<br><a href="${e(safeURL(f.sourceURL))}" target="_blank" rel="noopener noreferrer">Consulter la source</a>` : ''}</p><small class="muted">Calories et macros sont recopiées séparément pour 100 g, dans le même état (sec, cru, cuit ou égoutté). Aucune conversion 4/4/9 n’est utilisée.</small></div>${unitsField(f.unit)}<div class="form-grid"><label>Grammes par mesure<input name="grams" type="text" data-decimal inputmode="decimal" data-min=".1" data-max="2000" step=".1" value="${f.grams}" required></label><label>Pas de mesure<select name="step">${[0.25, 0.5, 1].map(v => `<option value="${v}" ${Number(f.step) === v ? 'selected' : ''}>${v === 0.25 ? 'Quart' : v === 0.5 ? 'Demi' : 'Entier'}</option>`).join('')}</select></label></div><small class="muted">Utilise « pièce » pour un aliment indivisible comme l’œuf ou le wrap.</small><label>Source / marque<input name="source" value="${e(f.source || 'Étiquette personnelle')}" maxlength="200" required></label><button class="primary">Enregistrer cet aliment ${icon('check')}</button></form>`
  );
}

let draftLines = [];
function recipeEditor(id) {
  const r = recipes.find(r => r.id === id) || {
    id: '',
    name: '',
    kind: 'main',
    prep: 10,
    cook: 15,
    rest: 0,
    equipment: 'Plaques',
    lines: [],
    steps: [],
    tags: [],
    photo: '',
    photoCredit: ''
  };
  draftLines = r.lines.map(l => ({...l}));
  open(
    `<span class="eyebrow">À TA FAÇON</span><h2>${id ? 'Modifier' : 'Créer'} ta recette.</h2><form id="recipe-form" data-id="${r.id}"><label>Nom<input name="name" maxlength="100" value="${e(r.name)}" required></label><label>Moment<select name="kind">${[
      ['main', 'Plat'],
      ['breakfast', 'Petit déjeuner'],
      ['snack', 'Collation']
    ]
      .map(([key, label]) => `<option value="${key}" ${r.kind === key ? 'selected' : ''}>${label}</option>`)
      .join(
        ''
      )}</select></label><div class="form-grid"><label>Préparation (min)<input name="prep" type="text" inputmode="decimal" data-decimal data-min="0" data-max="180" value="${r.prep}" required></label><label>Cuisson (min)<input name="cook" type="text" inputmode="decimal" data-decimal data-min="0" data-max="300" value="${r.cook}" required></label></div><label>Repos au frais (min)<input name="rest" type="text" inputmode="decimal" data-decimal data-min="0" data-max="1440" value="${r.rest || 0}"></label><label>Équipement<select name="equipment">${['Plaques', 'Sans cuisson', 'Petit four', 'Micro-ondes', 'Mixeur', 'Plaques + micro-ondes', 'Plaques + mixeur'].map(v => `<option ${r.equipment === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label><p class="muted">Ingrédients pour une personne. Ajoute aussi les sauces, l’huile et les garnitures réellement utilisées.</p><div id="draft-lines"></div><div id="draft-nutrition"></div>${ingredientPicker()}<label>Préparation détaillée · une étape par ligne<textarea name="steps" rows="8" maxlength="15000" required placeholder="Prépare les ingrédients…&#10;Fais cuire…&#10;Assemble et sers…">${e((r.steps || []).join('\n'))}</textarea></label><label class="check"><input type="checkbox" name="sweetSavory" ${r.tags?.includes('sweet-savory') ? 'checked' : ''}>Recette sucrée-salée</label>${!r.id ? '<label>Ta photo du plat (facultatif)<input type="file" name="recipePhoto" accept="image/*"></label>' : ''}<label>URL photo HTTPS, facultative<input name="photo" type="url" value="${catalogImage(r.photo) ? '' : e(r.photo)}"></label><label>Crédit photo<input name="photoCredit" value="${e(r.photoCredit)}" maxlength="200"></label><button class="primary">Enregistrer la recette ${icon('check')}</button></form>`
  );
  renderDraft();
}

function renderDraft() {
  const scale = profile(active)?.scale ?? true;
  $('#draft-lines').innerHTML = draftLines
    .map((l, i) => {
      const food = foods.find(f => f.id === l.id),
        q = formatQuantity(l.g, food, scale);
      return `<div class="ingredient-line section"><label><span class="sr">Aliment</span><select class="draft-food" data-index="${i}">${foods
        .filter(f => f.id === l.id || ($('#manual-form') ? isExtra(f) : isIngredient(f)))
        .map(f => `<option value="${f.id}" ${l.id === f.id ? 'selected' : ''}>${e(f.name)}</option>`)
        .join(
          ''
        )}</select></label><label class="draft-quantity">${e(q.unit)}<input class="draft-g" data-index="${i}" type="text" data-decimal inputmode="decimal" data-min=".01" step="any" value="${q.value}" required></label><button type="button" data-action="remove-line" data-index="${i}" aria-label="Retirer cet ingrédient">${icon('close')}</button><output>${e(bothUnits(l.g, food))}</output></div>`;
    })
    .join('');
  refreshDraftNutrition();
  renderIngredientOptions($('#ingredient-search')?.value || '');
}

function refreshDraftNutrition() {
  if ($('#draft-nutrition'))
    $('#draft-nutrition').innerHTML = draftLines.length
      ? macros(
          nutrition(
            draftLines.filter(l => Number.isFinite(l.g) && l.g > 0),
            foods
          )
        )
      : '<p class="muted">Les valeurs de la portion apparaîtront ici.</p>';
  updateWarnings();
}
async function storeRecipePhoto(file) {
  if (!file) return;
  assertOnline();
  if (file.size > 20 * 1024 * 1024) throw Error('Photo trop volumineuse (20 Mo maximum avant compression).');
  const url = URL.createObjectURL(file);
  let blob;
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const factor = Math.min(1, 1200 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * factor);
    canvas.height = Math.round(img.height * factor);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
  } catch {
    throw Error('Photo illisible. Exporte-la en JPEG/PNG depuis Photos puis réessaie.');
  } finally {
    URL.revokeObjectURL(url);
  }
  if (!blob || blob.size > 5 * 1024 * 1024) throw Error('Impossible de compresser cette photo sous 5 Mo.');
  const path = CONFIG.space + '/' + crypto.randomUUID() + '.jpg';
  checked(await db.storage.from('fuel-me-photos').upload(path, blob, {contentType: 'image/jpeg', upsert: false}));
  return path;
}
async function uploadPhoto(file) {
  if (!file) return;
  const rid = detail.rid,
    r = recipes.find(r => r.id === rid);
  const path = await storeRecipePhoto(file);
  try {
    await save('recipe', rid, {...r, photoPath: path, photoCredit: 'Votre photo personnelle', photo: r.photo || ''});
  } catch (err) {
    await db.storage.from('fuel-me-photos').remove([path]);
    throw err;
  }
  if (r.photoPath) await db.storage.from('fuel-me-photos').remove([r.photoPath]);
  await reload();
  recipeDetail(rid);
  toast('Photo enregistrée.');
}
// Actions déléguées ; tous les contenus saisis sont échappés avant insertion HTML.
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-action]');
  if (!b || b.disabled) return;
  const a = b.dataset.action,
    id = b.dataset.id;
  if (b.tagName === 'A') ev.preventDefault();
  const asyncAction = [
    'refresh',
    'logout',
    'favorite',
    'stock',
    'clear-stock',
    'delete-recipe',
    'meal-toggle',
    'meal-delete'
  ].includes(a);
  try {
    if (asyncAction) {
      b.disabled = true;
      b.setAttribute('aria-busy', 'true');
    }
    if (a === 'select-day') {
      day = id;
      planner();
      app.querySelector('.day-strip [aria-pressed=true]')?.focus({preventScroll: true});
      return;
    }
    if (a === 'journal') {
      showJournal('week', day);
      return;
    }
    if (a === 'reload-app') {
      location.reload();
      return;
    }
    if (a === 'batch') {
      batchScreen(b.dataset.id);
      return;
    }
    if (a === 'multiply-batch') {
      prefillBatch();
      return;
    }
    if (a === 'batch-back') {
      recipeDetail(detail.rid, detail);
      return;
    }
    if (a === 'add-found') {
      const f = foods.find(x => x.id === id);
      if (f && !draftLines.some(l => l.id === id)) {
        draftLines.push({id, g: f.grams});
        renderDraft();
      }
      const search = $('#ingredient-search');
      search.value = '';
      renderIngredientOptions('');
      search.focus();
      return;
    }
    if (a === 'shared-recipes') {
      showSharedRecipes();
      return;
    }
    if (await actionV4(a, b)) return;
    if (a === 'close') closeSheet();
    else if (a === 'route') {
      const from = route;
      route = b.dataset.route;
      haptic(8);
      if (route === from) window.scrollTo({top: 0, behavior: 'smooth'});
      else navigate(render, navOrder(route) < navOrder(from) ? 'back' : 'forward');
    } else if (a === 'refresh') {
      await reload();
      render();
      toast('Données actualisées.');
    } else if (a === 'logout') {
      unsubscribeLive();
      checked(await db.auth.signOut({scope: 'local'}));
      session = null;
      members = [];
      rows = [];
      foods = [];
      recipes = [];
      stock.clear();
      close();
      render();
    } else if (a === 'filter') {
      filters.has(id) ? filters.delete(id) : filters.add(id);
      visibleLimit = 24;
      ideas();
      if ($('#filters-sheet')) filtersSheet();
    } else if (a === 'kind') {
      recipeKind = b.dataset.kind;
      visibleLimit = 24;
      ideas();
    } else if (a === 'reset-filters') {
      filters.clear();
      recipeKind = 'all';
      proteinFilter = 'all';
      sortOrder = 'default';
      search = '';
      visibleLimit = 24;
      ideas();
      if ($('#filters-sheet')) filtersSheet();
    } else if (a === 'filters') filtersSheet();
    else if (a === 'food-edit') foodEditor(id);
    else if (a === 'scan') scanScreen(id, b.dataset.meal || '');
    else if (a === 'scan-zoom') {
      await scanner?.setZoom(Number(id));
      renderScanTools();
    } else if (a === 'scan-torch') b.setAttribute('aria-pressed', String(await scanner?.toggleTorch()));
    else if (a === 'more-recipes') {
      visibleLimit += 24;
      cards();
    } else if (a === 'random') {
      const rs = shown();
      if (!rs.length) toast('Aucun plat disponible avec cette sélection.');
      else recipeDetail(rs[Math.floor(Math.random() * rs.length)].id);
    } else if (a === 'detail') recipeDetail(id);
    else if (a === 'week') {
      const date = new Date(day + 'T12:00:00');
      date.setDate(date.getDate() + 7 * Number(b.dataset.direction));
      day = isoDate(date);
      planner();
    } else if (a === 'portion-step') {
      const result = detail.results.find(r => r.id === b.dataset.profile),
        food = foods.find(f => f.id === b.dataset.food),
        line = result.lines.find(l => l.id === food.id);
      const step = portionStep(food, gramsFor(food));
      changePortion(
        result.id,
        food.id,
        Math.max(0, Math.min(2000, round(line.g + Number(b.dataset.direction) * step, 2)))
      );
    } else if (a === 'favorite') {
      await save('favorite', active + '_' + id, {yes: !payload('favorite', active + '_' + id)?.yes});
      cards();
    } else if (a === 'stock') {
      await flushQuantities();
      const owner = active,
        key = stockKey(owner, id),
        old = payload('stock', key) || {profile: owner, foodId: id, selected: false},
        adding = !stock.has(id);
      // Ajouté sans quantité = « je ne sais pas combien » ; retiré = épuisé (il passe dans « À racheter »).
      const next = adding
        ? {...old, profile: owner, foodId: id, selected: true, quantityG: null, habitual: true}
        : {
            ...old,
            profile: owner,
            foodId: id,
            selected: false,
            quantityG: 0,
            habitual: true,
            quantityUpdatedAt: new Date().toISOString()
          };
      if (!adding) delete next.expires;
      await save('stock', key, next);
      stock = profileStock(pantryFoods(), rows, active);
      haptic(adding ? 12 : 8);
      const removedRev = row('stock', key)?.rev;
      if (old.selected)
        offerUndo('Aliment retiré du stock.', async () => {
          if (row('stock', key)?.rev !== removedRev) throw Error('Ce stock a changé depuis le retrait. Actualise.');
          await save('stock', key, old);
          stock = profileStock(pantryFoods(), rows, active);
          render();
        });
      if (modal.open && $('#stock-sheet')?.dataset.id === id) foodSheet(id);
      if (route === 'pantry') {
        const scroll = scrollY;
        pantry();
        window.scrollTo({top: scroll, behavior: 'instant'});
      }
    } else if (a === 'clear-stock') {
      if (!confirm('Vider uniquement le stock de ' + name(active) + ' ?')) return;
      const changes = foods.filter(isIngredient).map(f => {
        const old = row('stock', stockKey(active, f.id));
        return {
          space_id: CONFIG.space,
          kind: 'stock',
          key: stockKey(active, f.id),
          payload: {profile: active, foodId: f.id, selected: false},
          rev: (old?.rev || 0) + 1
        };
      });
      // Action globale explicite : le dernier effacement l’emporte sur la sélection.
      assertOnline();
      await write(async () => checked(await db.from('fuel_items').upsert(changes)));
      await reload();
      pantry();
    } else if (a === 'profile-edit') profileEditor();
    else if (a === 'new-food' || a === 'food-editor') foodEditor();
    else if (a === 'food-reset') {
      await remove('food', ownFoodKey(active, id));
      close();
      await reload();
      render();
      toast('Fiche commune rétablie.');
    } else if (a === 'new-recipe') recipeEditor();
    else if (a === 'edit-recipe') recipeEditor(id);
    else if (a === 'delete-recipe') {
      if (
        !confirm(
          'Supprimer ce plat personnel ou restaurer la version initiale ? Les repas déjà planifiés restent conservés.'
        )
      )
        return;
      const oldPhoto = payload('recipe', id)?.photoPath;
      await remove('recipe', id);
      if (oldPhoto) checked(await db.storage.from('fuel-me-photos').remove([oldPhoto]));
      close();
      await reload();
      render();
    } else if (a === 'remove-line') {
      draftLines.splice(Number(b.dataset.index), 1);
      renderDraft();
    } else if (a === 'recent-repeat') {
      transferScreen(id, 'duplicate', day);
    } else if (a === 'catalog') {
      open(
        '<h2>Choisir un plat</h2>' +
          recentMeals() +
          '<p>Tout le catalogue est accessible pour planifier, même si des ingrédients manquent.</p><label>Rechercher<input id="catalog-search" type="search" placeholder="Nom du plat…"></label><div id="catalog-results" class="stack section"></div>'
      );
      catalogResults('');
    } else if (a === 'edit-extra-roles') foodEditor($('#extra-form').elements.product.value);
    else if (a === 'extra') extraScreen(id);
    else if (a === 'manual-meal') manualMeal(id);
    else if (a === 'meal-toggle') {
      const m = row('meal', id),
        p = m.payload,
        consuming = p.status !== 'consumed';
      const scoreOf = () => {
        const {consumed, eaten} = dayTotals(list('meal'), p.profile, p.date);
        return eaten ? dayScore(consumed, dayGoals(p.profile, p.date)) : null;
      };
      const before = scoreOf();
      if (consuming) {
        haptic(18);
        burst(b);
      }
      const hits = await commitMeals(
        [{kind: 'meal', key: id, expectedRev: m.rev, payload: {...p, status: consuming ? 'consumed' : 'planned'}}],
        consuming
      );
      const expanded = app.querySelector('.day-nutrients')?.open,
        position = b.getBoundingClientRect().top;
      render();
      const summary = app.querySelector('.day-nutrients');
      if (summary) summary.open = !!expanded;
      const next = app.querySelector('[data-action="meal-toggle"][data-id="' + CSS.escape(id) + '"]');
      if (next) {
        window.scrollBy({top: next.getBoundingClientRect().top - position, behavior: 'instant'});
        next.focus({preventScroll: true});
        if (consuming) next.closest('[data-swipe]')?.classList.add('just-consumed');
      }
      announceMilestone(hits, p.date);
      const after = scoreOf();
      if (consuming && !hits?.length && after >= 80 && (before === null || before < 80)) {
        const {scores} = pastScores(p.date),
          series = streak(scores, p.date);
        haptic([20, 60, 30]);
        sprinkle();
        cheerPill(`Journée à ${after}/100 !` + (series > 1 ? ` ${series} jours d’affilée 🔥` : ' Bravo 🎉'));
      }
      if (consuming) offerDeduction(id);
      else if (lastStockMove?.given) toast('Repas annulé : les aliments sont revenus dans le stock.');
    } else if (a === 'meal-delete') {
      const old = payload('meal', id),
        back = old.deducted?.length ? stockChangesFor(kitchenOf(old), old.deducted) : [];
      // Un repas supprimé rend au stock ce qu’il y avait pris.
      if (back.length) await commitItems(back);
      await write(() => remove('meal', id));
      if (back.length) stock = profileStock(foods.filter(isIngredient), rows, active);
      render();
      offerUndo(
        old.status === 'consumed'
          ? 'Repas retiré du planning et de ton historique.' + (back.length ? ' Stock rendu.' : '')
          : 'Repas retiré.',
        async () => {
          if (row('meal', id)) throw Error('Ce repas a déjà été rétabli.');
          const {deducted, ...again} = old;
          await commitMeals([{kind: 'meal', key: id, expectedRev: null, payload: again}]);
          render();
        }
      );
    } else if (a === 'meal-show') {
      const p = payload('meal', id);
      if (p.status === 'planned' && p.lines?.length) {
        ingredientScreen(id);
        return;
      }
      open(
        `<h2>${e(p.name)}</h2><p>${e(name(p.profile))} · ${e(p.date)} · ${labels[p.slot]}</p>${macros(p.n)}<ul class="ingredients">${(p.lines || []).map(l => `<li><span>${e(l.name)}</span><span>${e(bothUnits(l.g, l.measure || foods.find(f => f.id === l.id) || {grams: 100, unit: 'portion', step: 0.5}))}</span></li>`).join('')}</ul><small>Macros et quantités enregistrées lors de la planification. ${p.nutritionVersion >= 4 ? 'Énergie additionnée depuis les kcal/100 g des ingrédients.' : 'Ancien repas : valeurs historiques conservées. Replanifie-le pour utiliser les kcal/100 g.'}</small>${p.steps?.length ? '<h3>Préparation</h3>' + recipeSteps({steps: p.steps}) : ''}`
      );
    }
  } catch (err) {
    fail(err);
  } finally {
    if (b.isConnected) {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  }
});
document.addEventListener('input', ev => {
  const t = ev.target;
  if (t.matches('[data-decimal]')) validateDecimal(t);
  if (t.matches('.portion-amount') && t.value.trim() && t.validity.valid) updateTypedPortion(t);
  if (t.form?.id === 'extra-form' && t.tagName === 'INPUT' && t.type !== 'checkbox') refreshExtra();
  if (t.id === 'ingredient-search') renderIngredientOptions(t.value);
  if (t.matches('[data-batch-food]') || t.id === 'batch-count') updateBatchPreview();
  if (t.matches('.inventory-line input')) {
    const f = allFood(t.name.slice(4)),
      g = decimal(t.value) * Number(t.dataset.factor);
    t.parentElement.querySelector('output').textContent = Number.isFinite(g) ? bothUnits(g, f) : '';
  }
  if (t.id === 'recipe-search') {
    search = t.value;
    visibleLimit = 24;
    cards();
  }
  if (t.id === 'food-search') {
    foodSearch = t.value;
    foodList();
  }
  if (t.id === 'shared-search') sharedResults(t.value);
  if (t.id === 'catalog-search') catalogResults(t.value);
  if (t.classList.contains('draft-g')) {
    const line = draftLines[Number(t.dataset.index)],
      f = foods.find(f => f.id === line.id);
    line.g = decimal(t.value) * (profile(active)?.scale === false ? f.grams : 1);
    t.closest('.ingredient-line').querySelector('output').textContent = Number.isFinite(line.g)
      ? bothUnits(line.g, f)
      : '';
    refreshDraftNutrition();
  }
});
document.addEventListener('change', async ev => {
  const t = ev.target;
  try {
    if (t.name === 'date' && t.form?.querySelector('[data-week-days]') && t.value) updateWeekDays(t.form, t.value);
    if (t.id === 'journal-period' || t.id === 'journal-date') {
      if ($('#journal-date').value) showJournal($('#journal-period').value, $('#journal-date').value);
    }
    if (t.id === 'active-profile' || t.id === 'global-profile') {
      active = t.value;
      localStorage.setItem('fuel-profile', active);
      foods = foodsFor(active);
      await ensureProfileStock(active);
      stock = profileStock(foods.filter(isIngredient), rows, active);
      visibleLimit = 24;
      render();
    }
    if (t.id === 'pantry-sort') {
      pantrySort = t.value;
      foodList();
    }
    if (t.id === 'shop-horizon') {
      shopHorizon = Number(t.value) || 7;
      shoppingView();
    }
    if (t.dataset.shopCheck) {
      const k = t.dataset.shopCheck,
        on = t.checked;
      haptic(on ? 12 : 6);
      t.closest('.shop-row')?.classList.toggle('is-checked', on);
      await updateShopping(st => {
        const checked = {...st.checked};
        if (on) checked[k] = true;
        else delete checked[k];
        return {...st, checked};
      });
      setTimeout(() => route === 'pantry' && pantryView === 'shopping' && !modal.open && pantry(), on ? 380 : 0);
    }
    if (t.id === 'plan-day') {
      day = t.value || isoDate();
      planner();
    }
    if (t.name === 'push-slot') {
      t.closest('label').classList.toggle('active', t.checked);
      const slots = chosenPushSlots();
      const {sub} = await pushSubscription();
      if (sub && slots.length) {
        await savePushSubscription(sub, slots);
        toast('Rappels mis à jour.');
      }
    }
    if (t.name === 'measurePreset') {
      const wrap = t.form.querySelector('[data-custom-unit]'),
        input = wrap.querySelector('input');
      wrap.hidden = t.value !== '_other';
      input.disabled = wrap.hidden;
      input.required = !wrap.hidden;
      if (!wrap.hidden) input.focus();
    }
    if (t.form?.id === 'extra-form') refreshExtra();
    if (t.form?.id === 'meal-ingredients') refreshVariant();
    else if (t.form?.id === 'plan-form' || t.form?.querySelector('.meal-warning')) updateWarnings();
    if (t.name === 'consumed' && $('#manual-days')) $('#manual-days').hidden = t.checked;
    if (t.id === 'food-edit-select' && t.value) foodEditor(t.value);
    if (t.classList.contains('draft-food')) {
      draftLines[Number(t.dataset.index)].id = t.value;
      renderDraft();
    }
    if (t.id === 'protein-filter') {
      proteinFilter = t.value;
      visibleLimit = 24;
      cards();
    }
    if (t.id === 'recipe-sort') {
      sortOrder = t.value;
      visibleLimit = 24;
      cards();
    }
    if (t.matches('.portion-amount') && (!t.value.trim() || !validateDecimal(t))) {
      renderPortions();
      throw Error('Quantité invalide. La dernière valeur valide a été conservée.');
    }
    if (t.id === 'couple') recipeDetail(detail.rid, {...detail, couple: t.checked});
    if (t.id === 'photo-file') {
      t.disabled = true;
      await uploadPhoto(t.files[0]);
    }
  } catch (err) {
    if (t.classList.contains('portion-amount') && detail) renderPortions();
    fail(err);
    if (t.id === 'photo-file') t.disabled = false;
  }
});
document.addEventListener('submit', async ev => {
  ev.preventDefault();
  const form = ev.target,
    fd = new FormData(form),
    button = form.querySelector('button[type="submit"],button.primary,button.accent');
  if (form._saving) return;
  try {
    form._saving = true;
    if (form.id === 'plan-form') modal.querySelector('.quick-plan').disabled = true;
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    }
    for (const input of form.querySelectorAll('[data-decimal]:not(:disabled)')) {
      if (!validateDecimal(input)) {
        input.reportValidity();
        return;
      }
    }
    if (form.id === 'extra-form') {
      await recordExtra(form, fd);
      return;
    }
    if (form.id === 'scan-form') {
      await handleBarcode(String(fd.get('code') || '').trim(), form.dataset.target, form.dataset.meal);
      return;
    }
    if (form.id === 'meal-ingredients') {
      const item = row('meal', form.dataset.id);
      if (!item || item.rev !== Number(form.dataset.rev) || item.payload.status !== 'planned')
        throw Error('Cette portion a changé. Rouvre-la avant de la modifier.');
      const updated = previewVariant(form);
      if (!updated) throw Error('Vérifie les ingrédients conservés.');
      if (updated !== item.payload) {
        await commitItems([{kind: 'meal', key: item.key, expectedRev: item.rev, payload: updated}]);
      }
      close();
      render();
      toast('Portion mise à jour.');
      return;
    }
    if (submitUpdates(form)) return;
    if (await submitV4(form, fd)) return;
    if (form.id === 'login') {
      const result = await db.auth.signInWithPassword({
        email: String(fd.get('email')).trim(),
        password: String(fd.get('password'))
      });
      session = checked(result).session;
      active = localStorage.getItem('fuel-profile') || session.user.id;
      await reload();
      restoreRoute();
      subscribeLive();
      render();
    } else if (form.id === 'profile-form') {
      const p = {
        name: String(fd.get('name')).trim(),
        sex: fd.get('sex'),
        scale: fd.has('scale'),
        adultEligible: fd.has('adultEligible')
      };
      for (const k of [
        'age',
        'height',
        'weight',
        'goalWeight',
        'activity',
        'sessions',
        'duration',
        'deficit',
        'manualP',
        'manualC',
        'manualF'
      ])
        p[k] = num(fd, k);
      for (const [k, v] of [
        ['proteinRatio', 1.8],
        ['carbRatio', 3],
        ['fatRatio', 0.8]
      ])
        p[k] = fd.get(k) ? num(fd, k) : v;
      const old = profile(active) || {},
        next =
          old.weight !== undefined && Number(old.weight) === p.weight
            ? {...p, weights: old.weights || [], weightDate: old.weightDate}
            : withWeight({...p, weights: old.weights || [], weight: old.weight, weightDate: old.weightDate}, p.weight);
      await saveProfileAndGoals(next);
      close();
      render();
      toast('Profil et objectifs enregistrés.');
    } else if (form.id === 'weight-form') {
      const kg = decimal(fd.get('kg'));
      if (!Number.isFinite(kg) || kg < 35 || kg > 250) throw Error('Indique un poids entre 35 et 250 kg.');
      await saveProfileAndGoals(withWeight(profile(active), round(kg, 1)));
      render();
      toast('Pesée enregistrée. Repères mis à jour.');
    } else if (form.id === 'plan-form') {
      const r = recipes.find(r => r.id === detail.rid);
      if (detail.results.some(a => a.n.kcal === null))
        throw Error('Complète les kcal/100 g des aliments avant de planifier.');
      const dates = selectedDates(fd);
      const inserts = dates.flatMap(date =>
        detail.results.map(a => ({
          space_id: CONFIG.space,
          kind: 'meal',
          key: stableKey(form, 'meal:' + date + ':' + a.id),
          payload: {
            batchId: stableKey(form, 'batch:' + date),
            kitchenProfile: active,
            profile: a.id,
            date,
            slot: fd.get('slot'),
            name: r.name,
            recipe: r.id,
            status: 'planned',
            nutritionVersion: 4,
            n: a.n,
            steps: r.steps || [],
            lines: a.lines.map(l => {
              const food = foodsFor(a.id).find(f => f.id === l.id);
              return snapshotLine(l, food);
            })
          }
        }))
      );
      await commitItems(inserts.map(x => ({kind: x.kind, key: x.key, expectedRev: null, payload: x.payload})));
      close();
      await reload();
      if (!(route === 'today' && dates.includes(isoDate()))) route = 'planner';
      day = dates[0];
      render();
      toast(dates.length === 1 ? 'Repas ajouté au planning.' : dates.length + ' jours ajoutés au planning.');
    } else if (form.id === 'manual-form') {
      if (!draftLines.length || draftLines.some(l => !Number.isFinite(l.g) || l.g <= 0 || l.g > 2000))
        throw Error('Ajoute au moins un aliment avec une quantité valide.');
      const n = nutrition(draftLines, foods);
      if (n.kcal === null) throw Error('Complète les kcal/100 g des aliments.');
      const lines = draftLines.map(l => {
        const f = foods.find(f => f.id === l.id);
        return snapshotLine(l, f);
      });
      const consumed = fd.has('consumed'),
        dates = consumed ? [String(fd.get('date'))] : selectedDates(fd);
      const changes = dates.map(date => ({
        kind: 'meal',
        key: stableKey(form, 'manual:' + date),
        expectedRev: null,
        payload: {
          kitchenProfile: active,
          profile: active,
          date,
          slot: fd.get('slot'),
          name: String(fd.get('name')).trim(),
          status: consumed ? 'consumed' : 'planned',
          entryType: 'extra',
          withMeal: form.dataset.meal || null,
          nutritionVersion: 4,
          n,
          lines
        }
      }));
      const hits = await commitMeals(changes, consumed);
      day = dates[0];
      close();
      render();
      announceMilestone(hits);
    } else if (form.id === 'food-form') {
      if (!fd.has('asIngredient') && !fd.has('asExtra')) throw Error('Choisis au moins un usage pour cet aliment.');
      const {ownOverride, sharedOverride, ...base} = foods.find(x => x.id === form.dataset.id) || {};
      const f = {
        ...base,
        isIngredient: fd.has('asIngredient'),
        isExtra: fd.has('asExtra'),
        id: form.dataset.id || 'f_' + crypto.randomUUID(),
        name: String(fd.get('name')).trim(),
        category: fd.get('category'),
        unit: chosenUnit(fd),
        source: String(fd.get('source')).trim(),
        energySource: String(fd.get('source')).trim(),
        ...(form.dataset.barcode ? {barcode: form.dataset.barcode} : {})
      };
      for (const k of ['p', 'c', 'f', 'kcal', 'grams', 'step']) f[k] = num(fd, k);
      if (fd.get('kcal') === '' || !Number.isFinite(f.kcal) || f.kcal < 0 || f.kcal > 1000)
        throw Error('Renseigne les kcal pour 100 g.');
      if (
        !f.name ||
        !f.unit ||
        f.grams <= 0 ||
        f.step <= 0 ||
        [f.p, f.c, f.f].some(v => v < 0 || v > 100 || !Number.isFinite(v)) ||
        f.p + f.c + f.f > 101
      )
        throw Error('Valeurs alimentaires invalides.');
      const personal = !!form.dataset.id && fd.has('onlyMe');
      if (!personal && row('food', ownFoodKey(active, f.id))) await remove('food', ownFoodKey(active, f.id));
      await save('food', personal ? ownFoodKey(active, f.id) : f.id, f);
      // Un produit scanné depuis « Aliments » rejoint directement le stock.
      if (!form.dataset.id && f.barcode && f.isIngredient && route === 'pantry')
        await save('stock', stockKey(active, f.id), {
          profile: active,
          foodId: f.id,
          selected: true,
          quantityG: null,
          habitual: true
        });
      close();
      await reload();
      render();
      toast(personal ? 'Aliment ajusté pour ' + name(active) + '.' : 'Aliment enregistré pour vous deux.');
    } else if (form.id === 'recipe-form') {
      if (!draftLines.length || draftLines.some(l => l.g <= 0 || l.g > 2000 || !Number.isFinite(l.g)))
        throw Error('Ajoute au moins un ingrédient avec une quantité valide.');
      if (new Set(draftLines.map(l => l.id)).size !== draftLines.length)
        throw Error('Chaque aliment ne doit apparaître qu’une fois.');
      const id = (form.dataset.id ||= 'custom_' + crypto.randomUUID()),
        old = recipes.find(r => r.id === id),
        photo = String(fd.get('photo') || '');
      if (photo && !safeURL(photo)) throw Error('La photo doit utiliser une URL HTTPS.');
      const steps = String(fd.get('steps') || '')
        .split('\n')
        .map(x => x.trim())
        .filter(Boolean);
      if (!steps.length) throw Error('Ajoute les étapes de préparation.');
      const r = {
        id,
        name: String(fd.get('name')).trim(),
        kind: fd.get('kind') || 'main',
        steps,
        tags: fd.has('sweetSavory') ? ['sweet-savory'] : [],
        rest: num(fd, 'rest'),
        prep: num(fd, 'prep'),
        cook: num(fd, 'cook'),
        equipment: fd.get('equipment'),
        lines: draftLines.map(l => ({...l})),
        photo: photo || RECIPES.find(x => x.id === id)?.photo || '',
        photoCredit: photo
          ? String(fd.get('photoCredit') || '')
          : old?.photoPath
            ? old.photoCredit
            : RECIPES.find(x => x.id === id)?.photoCredit || '',
        ...(old?.photoPath ? {photoPath: old.photoPath} : {})
      };
      const file = form.elements.namedItem('recipePhoto')?.files?.[0];
      if (file) {
        if (form._photoFile !== file || !form._photoPath) {
          form._photoPath = await storeRecipePhoto(file);
          form._photoFile = file;
        }
        r.photoPath = form._photoPath;
        r.photoCredit = 'Votre photo personnelle';
      }
      await save('recipe', id, r);
      close();
      await reload();
      render();
      toast('Recette enregistrée dans « Nos recettes partagées » pour tous les profils.');
    }
  } catch (err) {
    fail(err);
  } finally {
    form._saving = false;
    if (form.id === 'plan-form' && form.isConnected) updateQuickPlan(form);
    if (button?.isConnected) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
});
async function commitItems(changes) {
  assertOnline();
  const changed = await write(async () =>
    checked(await db.rpc('fuel_commit_items', {p_space: CONFIG.space, p_changes: changes}))
  );
  for (const x of changed || []) rows = rows.filter(r => !(r.kind === x.kind && r.key === x.key)).concat(x);
}
function gramsFor(food) {
  return useGrams(food, profile(active)?.scale ?? true, unitModes[food.id]);
}
function restoreRoute() {
  const last = localStorage.getItem('fuel-route:' + session.user.id);
  route = stock.size ? (['today', 'pantry', 'ideas', 'planner', 'profiles'].includes(last) ? last : 'today') : 'pantry';
}
function setWriteState(value) {
  writeState = value;
  document.body.dataset.save = value.startsWith('Échec') ? 'error' : value === 'Enregistrement…' ? 'busy' : 'ok';
  if ($('#save-status')) $('#save-status').textContent = value;
}
let retryWrite = null;
async function write(task) {
  setWriteState('Enregistrement…');
  try {
    const r = await task();
    retryWrite = null;
    setWriteState('Enregistré');
    return r;
  } catch (err) {
    retryWrite = task;
    setWriteState('Échec — réessayer');
    throw err;
  }
}
async function save(kind, key, data) {
  return write(() => saveRaw(kind, key, data));
}
async function remove(kind, key) {
  return write(() => removeRaw(kind, key));
}
function offerUndo(message, task) {
  undoTask = task;
  clearTimeout(timer);
  $('#toast').innerHTML = `${e(message)} <button data-action="undo">Annuler</button>`;
  $('#toast').style.display = 'block';
  timer = setTimeout(() => {
    $('#toast').style.display = 'none';
    undoTask = null;
  }, 10000);
}
// Après un repas validé : dire ce qui a été retiré du stock, ou proposer de le faire si la déduction auto est coupée.
let pendingDeduction = null;
function offerDeduction(mealId) {
  const m = payload('meal', mealId);
  if (!m) return;
  const owner = kitchenOf(m);
  if (m.deducted?.length) {
    toast(
      `Stock mis à jour chez ${name(owner)} : ${m.deducted.length} aliment${m.deducted.length > 1 ? 's' : ''} retiré${m.deducted.length > 1 ? 's' : ''}.`
    );
    return;
  }
  if (autoDeduct(owner)) return;
  const taken = deductionFor(m, id => stockItem(owner, id));
  if (!taken.length) return;
  pendingDeduction = {mealId, owner};
  clearTimeout(timer);
  $('#toast').innerHTML =
    `${e(taken.length)} aliment${taken.length > 1 ? 's' : ''} suivi${taken.length > 1 ? 's' : ''} en stock. <button data-action="deduct-stock">Déduire</button><button data-action="deduct-stock" data-id="always">Toujours</button>`;
  $('#toast').style.display = 'block';
  timer = setTimeout(() => {
    $('#toast').style.display = 'none';
    pendingDeduction = null;
  }, 10000);
}
async function applyDeduction(always = false) {
  const job = pendingDeduction;
  pendingDeduction = null;
  if (always) await setAutoDeduct(job?.owner || active, true);
  if (!job) return;
  const m = row('meal', job.mealId);
  if (!m || m.payload.status !== 'consumed' || m.payload.deducted?.length) return;
  const taken = deductionFor(m.payload, id => stockItem(job.owner, id));
  await commitItems([
    {kind: 'meal', key: m.key, expectedRev: m.rev, payload: {...m.payload, deducted: taken}},
    ...stockChangesFor(
      job.owner,
      taken.map(x => ({id: x.id, g: -x.g}))
    )
  ]);
  stock = profileStock(foods.filter(isIngredient), rows, active);
  $('#toast').style.display = 'none';
  toast('Stock mis à jour chez ' + name(job.owner) + '. Il sera rendu si tu annules ce repas.');
  if (route === 'pantry') pantry();
}
async function setAutoDeduct(owner, on) {
  const key = prefsKey(owner);
  await save('stock', key, {...(payload('stock', key) || {}), profile: owner, autoDeduct: on});
}
// Les menus « ⋯ » se ferment dès qu’on choisit une action ou qu’on touche ailleurs.
document.addEventListener(
  'click',
  ev => {
    document.querySelectorAll('details.more-menu[open]').forEach(menu => {
      if (!menu.contains(ev.target) || ev.target.closest('.menu-panel [data-action]')) menu.open = false;
    });
  },
  true
);
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') document.querySelectorAll('details.more-menu[open]').forEach(menu => (menu.open = false));
});
// En-tête flouté dès qu’on fait défiler.
addEventListener('scroll', () => document.body.classList.toggle('is-scrolled', scrollY > 8), {passive: true});
// Fiches du bas : on les ferme en les tirant vers le bas, comme une app native.
let sheetDrag = null;
const sheetMode = () => matchMedia('(max-width: 650px)').matches;
modal.addEventListener(
  'touchstart',
  ev => {
    if (!sheetMode() || ev.touches.length !== 1 || modal.scrollTop > 0) return;
    if (ev.target.closest('input,select,textarea,video,.scan-frame,.idea-scroll,.chip-scroll,[data-swipe]')) return;
    sheetDrag = {y: ev.touches[0].clientY, x: ev.touches[0].clientX, dy: 0, t: Date.now(), active: false};
  },
  {passive: true}
);
modal.addEventListener(
  'touchmove',
  ev => {
    if (!sheetDrag) return;
    const dy = ev.touches[0].clientY - sheetDrag.y,
      dx = ev.touches[0].clientX - sheetDrag.x;
    if (!sheetDrag.active) {
      if (dy < 6 || Math.abs(dx) > dy || modal.scrollTop > 0) {
        if (dy < -4 || Math.abs(dx) > 10) sheetDrag = null;
        return;
      }
      sheetDrag.active = true;
      modal.classList.add('is-dragging');
    }
    ev.preventDefault();
    sheetDrag.dy = Math.max(0, dy);
    modal.style.transform = `translateY(${sheetDrag.dy}px)`;
  },
  {passive: false}
);
function endSheetDrag() {
  if (!sheetDrag) return;
  const {dy, t, active} = sheetDrag;
  sheetDrag = null;
  if (!active) return;
  modal.classList.remove('is-dragging');
  const fast = dy / Math.max(1, Date.now() - t) > 0.6;
  if (dy > 130 || (fast && dy > 40)) {
    haptic(10);
    modal.style.transform = '';
    closeSheet();
  } else modal.style.transform = '';
}
modal.addEventListener('touchend', endSheetDrag);
modal.addEventListener('touchcancel', endSheetDrag);
function closeSheet() {
  if (!modal.open) return;
  if (calm()) return close();
  const gen = sheetGen;
  modal.classList.add('is-closing');
  setTimeout(() => {
    // Une autre fiche a été ouverte entre-temps : on la laisse tranquille.
    if (gen !== sheetGen) return;
    modal.classList.remove('is-closing');
    if (modal.open) close();
  }, 220);
}
document.addEventListener(
  'toggle',
  ev => {
    const d = ev.target;
    if (!d.classList?.contains('food-category')) return;
    if (d.open) pantryCollapsed.delete(d.dataset.cat);
    else pantryCollapsed.add(d.dataset.cat);
  },
  true
);
// Faire glisser un repas vers la droite le valide.
let swipe = null;
document.addEventListener('pointerdown', ev => {
  const el = ev.target.closest('[data-swipe]');
  if (!el || ev.pointerType === 'mouse' || ev.target.closest('button,details,summary,a,input,select')) return;
  swipe = {el, x: ev.clientX, y: ev.clientY, dx: 0};
});
document.addEventListener('pointermove', ev => {
  if (!swipe) return;
  const dx = ev.clientX - swipe.x,
    dy = ev.clientY - swipe.y;
  if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
    swipe.el.style.transform = '';
    swipe = null;
    return;
  }
  swipe.dx = Math.max(0, Math.min(130, dx));
  swipe.el.style.transform = `translateX(${swipe.dx}px)`;
  swipe.el.classList.toggle('swipe-ready', swipe.dx > 90);
});
function endSwipe() {
  if (!swipe) return;
  const {el, dx} = swipe;
  swipe = null;
  el.style.transform = '';
  el.classList.remove('swipe-ready');
  if (dx > 90) el.querySelector('[data-action=meal-toggle]')?.click();
}
document.addEventListener('pointerup', endSwipe);
document.addEventListener('pointercancel', endSwipe);
function quantityText(id, g) {
  const f = allFood(id);
  return f ? bothUnits(g, f) : `${round(g, 1)} g`;
}
let inventoryIds = [];
function inventoryScreen() {
  const needed = new Set();
  inventoryIds = foods
    .filter(f => stock.has(f.id) || (isExtra(f) && needed.has(f.id)))
    .filter(f => f.id !== 'water')
    .sort((a, b) => Number(needed.has(b.id)) - Number(needed.has(a.id)) || a.name.localeCompare(b.name, 'fr'))
    .map(f => f.id);
  const line = id => {
    const f = allFood(id),
      own = payload('stock', stockKey(active, id)),
      grams = gramsFor(f),
      q = own?.quantityG == null ? null : formatQuantity(own.quantityG, f, grams);
    return `<label class="inventory-line"><strong>${e(f.name)}</strong><small>${needed.has(id) ? 'Nécessaire pour cette période' : 'Autre aliment présent'} · ${e(grams ? 'g' : f.unit)}${own?.quantityUpdatedAt ? ' · relevé ' + e(new Date(own.quantityUpdatedAt).toLocaleDateString('fr-FR')) : ''}</small><input name="qty_${id}" type="text" data-decimal inputmode="decimal" data-min="0" data-max="${grams ? 100000 : 100000 / f.grams}" step="any" value="${q?.value ?? ''}" placeholder="Quantité inconnue" data-factor="${grams ? 1 : f.grams}" data-initial="${q?.value ?? ''}" data-original="${own?.quantityG ?? ''}"><output>${own?.quantityG == null ? '' : e(bothUnits(own.quantityG, f))}</output><small>0 = il n’en reste plus · vide = je ne sais pas</small></label>`;
  };
  open(
    `<span class="eyebrow">UN PETIT TOUR DES PLACARDS</span><h2>Combien t’en reste-t-il ?</h2><p class="muted">Quantités utilisables dans l’état indiqué. ${profile(active)?.scale === false ? 'Les mesures donnent une estimation, à calibrer sur les emballages.' : 'Les unités suivent tes réglages de mesure.'} Tu peux laisser une quantité inconnue.</p><form id="inventory-form"><div class="inventory-grid">${inventoryIds
      .map(line)
      .join('')}</div><button class="primary">Confirmer mon stock ${icon('check')}</button></form>`
  );
}
function transferScreen(id, mode, repeatDate) {
  const p = payload('meal', id),
    batch = p.batchId ? list('meal').filter(x => x.payload.batchId === p.batchId) : [];
  open(
    `<h2>${repeatDate ? 'Reprendre ma portion' : mode === 'move' ? 'Déplacer ce repas' : 'Dupliquer ce repas'}.</h2><p>${e(p.name)}</p><form id="transfer-form" data-id="${id}" data-mode="${mode}" data-new-key="${crypto.randomUUID()}" data-batch="${crypto.randomUUID()}"><div class="form-grid"><label>Jour<input name="date" type="date" value="${repeatDate || p.date}" required></label><label>Repas<select name="slot">${Object.entries(
      labels
    )
      .map(([k, v]) => `<option value="${k}" ${k === p.slot ? 'selected' : ''}>${v}</option>`)
      .join(
        ''
      )}</select></label></div>${mode === 'duplicate' ? weekPicker(repeatDate || p.date, repeatDate || null) : ''}${batch.length > 1 ? '<label class="check"><input name="batch" type="checkbox" ' + (repeatDate ? '' : 'checked') + '>Les deux portions de cette préparation</label>' : ''}<p class="muted">Les quantités enregistrées sont conservées. ${mode === 'duplicate' ? 'Coche les jours qui doivent recevoir une nouvelle copie du repas.' : p.status === 'consumed' ? 'La date de consommation changera aussi dans ton historique.' : ''}</p>${warningSlot()}<button class="primary">${repeatDate ? 'Ajouter au planning' : mode === 'move' ? 'Déplacer' : 'Dupliquer'}</button></form>`
  );
  updateWarnings();
}
async function actionV4(a, b) {
  const id = b.dataset.id;
  if (a === 'retry-write') {
    if (retryWrite) {
      await write(retryWrite);
      await reload();
      close();
      render();
      toast('Enregistrement terminé.');
    }
  } else if (a === 'pantry-tab') {
    pantryView = id;
    foodSearch = '';
    pantry();
  } else if (a === 'recipe-tab') {
    detail.tab = id;
    $('#portion-pane').hidden = id !== 'portion';
    $('#prepare-pane').hidden = id !== 'prepare';
    modal.querySelectorAll('.recipe-tabs button').forEach(x => x.setAttribute('aria-pressed', x.dataset.id === id));
  } else if (a === 'show-schedule') {
    $('#schedule').open = true;
    $('#schedule').scrollIntoView({behavior: 'smooth', block: 'center'});
  } else if (a === 'unit') {
    unitModes[id] = gramsFor(foods.find(f => f.id === id)) ? 'measure' : 'g';
    renderPortions();
  } else if (a === 'save-portion') {
    b.disabled = true;
    try {
      await save('portion', stockKey(id, detail.rid), {
        profile: id,
        recipe: detail.rid,
        lines: detail.portions[id].map(l => ({...l})),
        updatedAt: new Date().toISOString()
      });
      renderPortions();
      toast('Portion mémorisée pour ' + name(id) + '.');
    } finally {
      if (b.isConnected) b.disabled = false;
    }
  } else if (a === 'reset-portion') {
    if (payload('portion', stockKey(id, detail.rid))) await remove('portion', stockKey(id, detail.rid));
    detail.portions[id] = recipes.find(r => r.id === detail.rid).lines.map(l => ({...l}));
    updatePortions();
    toast('Portion de référence restaurée.');
  } else if (a === 'undo') {
    if (undoTask) {
      const task = undoTask;
      await task();
      undoTask = null;
      $('#toast').style.display = 'none';
    }
  } else if (a === 'shopping') {
    close();
    pantryView = 'shopping';
    route = 'pantry';
    navigate(render);
  } else if (a === 'deduct-stock') await applyDeduction(id === 'always');
  else if (a === 'push-on') {
    b.disabled = true;
    try {
      const slots = chosenPushSlots();
      if (!slots.length) throw Error('Choisis au moins un repas.');
      await enablePush(slots);
      toast('Rappels activés sur cet appareil.');
    } finally {
      b.disabled = false;
      await refreshPushSetting();
    }
  } else if (a === 'push-off') {
    const {sub} = await pushSubscription();
    if (sub) await disablePush(sub);
    toast('Rappels désactivés.');
    await refreshPushSetting();
  } else if (a === 'push-dismiss') {
    try {
      localStorage.setItem('fuel-push-card', '1');
    } catch {}
    $('#push-card')?.remove();
  } else if (a === 'qty-step') stepQuantity(id, Number(b.dataset.dir));
  else if (a === 'food-sheet') {
    await flushQuantities();
    foodSheet(id);
  } else if (a === 'cat-jump') {
    const sec = app.querySelector(`.food-category[data-cat="${CSS.escape(id)}"]`);
    if (sec) {
      sec.open = true;
      pantryCollapsed.delete(id);
      sec.scrollIntoView({behavior: calm() ? 'instant' : 'smooth', block: 'start'});
    }
  } else if (a === 'auto-deduct') {
    const on = !autoDeduct(active);
    await setAutoDeduct(active, on);
    pantry();
    toast(
      on
        ? 'Chaque repas validé retirera ses ingrédients du stock (et les rendra si tu l’annules).'
        : 'Le stock ne bougera plus tout seul : Fuel me te proposera de déduire.'
    );
  } else if (a === 'shop-add') {
    const f = allFood(id);
    const listed = !!shoppingState().manual?.[id];
    await updateShopping(st => {
      const manual = {...st.manual};
      if (listed) delete manual[id];
      else manual[id] = {foodId: id, addedAt: new Date().toISOString()};
      const hidden = {...st.hidden};
      delete hidden[id];
      return {...st, manual, hidden};
    });
    haptic(10);
    if (modal.open && $('#stock-sheet')) foodSheet(id);
    if (route === 'pantry') pantry();
    toast(listed ? (f?.name || 'Aliment') + ' retiré des courses.' : (f?.name || 'Aliment') + ' ajouté aux courses.');
  } else if (a === 'shop-remove') {
    await updateShopping(st => {
      const manual = {...st.manual},
        checked = {...st.checked},
        hidden = {...st.hidden};
      delete checked[id];
      if (manual[id]) delete manual[id];
      else hidden[id] = true;
      for (const [k, m] of Object.entries(manual)) if (m?.foodId === id) delete manual[k];
      return {...st, manual, checked, hidden};
    });
    pantry();
  } else if (a === 'shop-done') await putAwayShopping();
  else if (a === 'shop-copy') {
    const text =
      `Courses · chez ${name(active)}\n` +
      shoppingRows()
        .filter(r => !r.checked)
        .map(r => {
          const f = r.foodId ? allFood(r.foodId) : null;
          return '• ' + (f?.name || r.text) + (r.g && f ? ' — ' + quantityText(r.foodId, r.g) : '');
        })
        .join('\n');
    if (navigator.share) {
      try {
        await navigator.share({title: 'Courses Fuel me', text});
        return true;
      } catch (err) {
        if (err?.name === 'AbortError') return true;
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('Liste copiée.');
    } catch {
      open(`<h2>Ta liste à copier</h2><textarea readonly rows="14">${e(text)}</textarea>`);
    }
  } else if (a === 'scan-restock') restockScan();
  else if (a === 'restock-complete') {
    const x = restockLog.find(l => l.code === id);
    if (x) foodEditor('', x.prefill);
  } else if (a === 'cheer') {
    const me = session.user.id,
      other = partnerOf(me);
    if (!other) return;
    haptic([10, 40, 18]);
    burst(b, {count: 10});
    await save('cheer', other, {from: me, to: other, emoji: id, at: new Date().toISOString()});
    render();
    toast('Encouragement envoyé à ' + name(other) + ' ' + id);
  } else if (a === 'cheer-seen') {
    try {
      localStorage.setItem('fuel-cheer-seen', id);
    } catch {}
    haptic(10);
    const banner = b.closest('.cheer-banner');
    banner?.classList.add('is-leaving');
    setTimeout(() => banner?.remove(), 260);
  } else if (a === 'recap-dismiss') {
    try {
      localStorage.setItem('fuel-recap', id);
    } catch {}
    const card = $('#recap-card');
    card?.classList.add('is-leaving');
    setTimeout(() => card?.remove(), 260);
  } else if (a === 'theme') {
    try {
      localStorage.setItem('fuel-theme', id);
    } catch {}
    applyTheme();
    render();
  } else if (a === 'inventory') {
    inventoryScreen();
  } else if (a === 'meal-transfer') transferScreen(id, b.dataset.mode);
  else if (a === 'relax') {
    if (id === 'kind') recipeKind = 'all';
    if (id === 'source') proteinFilter = 'all';
    if (id === 'search') search = '';
    ideas();
  } else return false;
  return true;
}
async function submitV4(form, fd) {
  if (form.id === 'putaway-form') await submitPutAway(form);
  else if (form.id === 'stock-form') {
    const id = form.dataset.id,
      f = allFood(id),
      factor = Number(form.dataset.factor) || 1,
      key = stockKey(active, id);
    const raw = String(fd.get('qty') || '').trim(),
      low = String(fd.get('low') || '').trim(),
      expires = String(fd.get('expires') || '');
    const g = raw === '' ? null : round(decimal(raw) * factor, 3),
      lowG = low === '' ? null : round(decimal(low) * factor, 3);
    if ((g !== null && !(g >= 0 && g <= 100000)) || (lowG !== null && !(lowG >= 0 && lowG <= 100000)))
      throw Error('Vérifie les quantités.');
    await flushQuantities();
    const old = payload('stock', key) || {profile: active, foodId: id};
    const next = {
      ...old,
      profile: active,
      foodId: id,
      habitual: true,
      selected: g === null ? true : g > 0,
      quantityG: g,
      quantityUpdatedAt: new Date().toISOString()
    };
    if (g !== null && g > (Number(old.fullG) || 0)) next.fullG = g;
    if (lowG === null) delete next.lowG;
    else next.lowG = lowG;
    if (expires && next.selected) {
      next.expires = expires;
      next.foodName = f?.name || '';
    } else delete next.expires;
    await save('stock', key, next);
    stock = profileStock(pantryFoods(), rows, active);
    close();
    if (route === 'pantry') pantry();
    else render();
    toast((f?.name || 'Aliment') + ' mis à jour.');
  } else if (form.id === 'shop-form') {
    const text = String(fd.get('item') || '').trim();
    if (!text) return true;
    const match = pantryFoods().find(f => normalizeSearch(f.name) === normalizeSearch(text));
    const k = match ? match.id : 'txt_' + crypto.randomUUID().slice(0, 8);
    await updateShopping(st => {
      const hidden = {...st.hidden};
      delete hidden[k];
      return {
        ...st,
        hidden,
        manual: {
          ...st.manual,
          [k]: match
            ? {foodId: match.id, addedAt: new Date().toISOString()}
            : {text: text.slice(0, 80), addedAt: new Date().toISOString()}
        }
      };
    });
    haptic(10);
    pantry();
    $('#shop-form input')?.focus();
  } else if (form.id === 'inventory-form') {
    const owner = active;
    for (const id of inventoryIds) {
      const input = form.elements.namedItem('qty_' + id),
        value = input.value.trim(),
        g = value === '' ? null : decimal(value) * Number(input.dataset.factor);
      if (g !== null && (!Number.isFinite(g) || g < 0 || g > 100000)) throw Error('Vérifie les quantités du stock.');
    }
    const changes = inventoryIds.map(id => {
      const input = form.elements.namedItem('qty_' + id),
        g =
          input.value.trim() === ''
            ? null
            : decimal(input.value) === decimal(input.dataset.initial)
              ? Number(input.dataset.original)
              : round(decimal(input.value) * Number(input.dataset.factor), 3),
        key = stockKey(owner, id),
        old = payload('stock', key) || {};
      return {
        kind: 'stock',
        key,
        expectedRev: row('stock', key)?.rev ?? null,
        payload: {
          ...old,
          profile: owner,
          foodId: id,
          selected: g !== 0,
          habitual: true,
          quantityG: g,
          quantityUpdatedAt: g === null ? null : new Date().toISOString()
        }
      };
    });
    await commitItems(changes);
    stock = profileStock(foods.filter(isIngredient), rows, active);
    close();
    if (route === 'pantry') pantry();
    toast('Quantités enregistrées.');
  } else if (form.id === 'transfer-form') {
    const id = form.dataset.id,
      p = payload('meal', id),
      duplicate = form.dataset.mode === 'duplicate',
      batch =
        fd.has('batch') && p.batchId ? list('meal').filter(x => x.payload.batchId === p.batchId) : [row('meal', id)],
      date = String(fd.get('date')),
      slot = String(fd.get('slot'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !labels[slot]) throw Error('Vérifie la destination.');
    const dates = duplicate ? selectedDates(fd) : [date];
    const changes = dates.flatMap(dest =>
      batch.map(x => ({
        kind: 'meal',
        key: duplicate ? stableKey(form, dest + ':' + x.key) : x.key,
        expectedRev: duplicate ? null : x.rev,
        payload: {
          ...x.payload,
          date: dest,
          slot,
          ...(duplicate
            ? {status: 'planned', batchId: stableKey(form, 'batch:' + dest)}
            : !fd.has('batch')
              ? {batchId: null}
              : {})
        }
      }))
    );
    await commitMeals(changes);
    await reload();
    day = dates[0];
    close();
    render();
    toast(duplicate ? 'Repas copié sur ' + dates.length + ' jour(s).' : 'Repas déplacé.');
  } else return false;
  return true;
}
// Le statut d’échec reste visible ; une tentative explicite réutilise l’écriture exacte.
document.addEventListener('click', async ev => {
  if (ev.target.closest('#save-status') && retryWrite) {
    try {
      await write(retryWrite);
      await reload();
      render();
      toast('Enregistrement terminé.');
    } catch (err) {
      fail(err);
    }
  }
});

function validateDecimal(input) {
  const value = decimal(input.value);
  const valid =
    input.value.trim() === ''
      ? !input.required
      : Number.isFinite(value) &&
        (!input.hasAttribute('data-min') || value >= Number(input.dataset.min)) &&
        (!input.hasAttribute('data-max') || value <= Number(input.dataset.max));
  input.setCustomValidity(valid ? '' : 'Vérifie la valeur. Tu peux utiliser une virgule ou un point.');
  return valid;
}

function ingredientPicker() {
  return `<section class="food-picker"><label>Ajouter un ingrédient<input id="ingredient-search" type="search" autocomplete="off" placeholder="Rechercher un aliment…"></label><div id="ingredient-options" class="picker-options"></div></section>`;
}
function renderIngredientOptions(query) {
  const container = $('#ingredient-options');
  if (!container) return;
  const q = normalizeSearch(query);
  const matches = draftFoods().filter(f => !draftLines.some(l => l.id === f.id) && normalizeSearch(f.name).includes(q));
  container.innerHTML =
    matches
      .slice(0, q ? 80 : 5)
      .map(
        f =>
          `<button type="button" class="chip" data-action="add-found" data-id="${e(f.id)}">${icon('plus')}${e(f.name)}</button>`
      )
      .join('') || '<small>Aucun autre aliment trouvé.</small>';
}

function weekButtons(anchor, selected = anchor) {
  return weekDates(anchor)
    .map(date => {
      const label = new Date(date + 'T12:00:00').toLocaleDateString('fr-FR', {weekday: 'short', day: 'numeric'});
      return `<label><input type="checkbox" name="days" value="${date}" ${date === selected ? 'checked' : ''}><span>${e(label)}</span></label>`;
    })
    .join('');
}
function weekPicker(anchor, selected = anchor) {
  return `<fieldset class="multi-days"><legend>Jours à planifier</legend><div data-week-days>${weekButtons(anchor, selected)}</div></fieldset>`;
}
function updateWeekDays(form, anchor) {
  form.querySelector('[data-week-days]').innerHTML = weekButtons(anchor);
}
function selectedDates(fd) {
  const week = weekDates(String(fd.get('date')));
  const dates = [...new Set(fd.getAll('days'))].sort();
  if (!dates.length || dates.some(d => !week.includes(d)))
    throw Error('Coche au moins un jour de la semaine affichée.');
  return dates;
}
function stableKey(form, name) {
  form._ids ||= new Map();
  if (!form._ids.has(name)) form._ids.set(name, crypto.randomUUID());
  return form._ids.get(name);
}

function showSharedRecipes() {
  open(
    `<div id="shared-collection"><h2>Nos recettes partagées</h2><p>Vos créations sont disponibles pour tous les membres de cet espace, quels que soient les aliments de chacun.</p><label>Rechercher une recette<input type="search" id="shared-search"></label><div class="stack" id="shared-results"></div><button class="primary" data-action="new-recipe">${icon('plus')}Créer une recette</button></div>`
  );
  sharedResults('');
}
function sharedResults(search) {
  const originals = new Set(RECIPES.map(r => r.id));
  const matches = recipes
    .filter(r => !originals.has(r.id) && normalizeSearch(r.name).includes(normalizeSearch(search)))
    .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  $('#shared-results').innerHTML =
    matches
      .map(
        r =>
          `<button data-action="detail" data-id="${e(r.id)}">${e(r.name)} · ${feasible(r, stock) ? 'Tout est disponible' : 'Ingrédients à prévoir'}</button>`
      )
      .join('') || '<p>Aucune recette partagée pour cette recherche.</p>';
}

function batchScreen(profileId) {
  const result = detail.results.find(x => x.id === profileId);
  open(
    `<h2>Diviser une préparation</h2><p>Les quantités de ta fiche sont reprises comme total. Saisis les ingrédients du plat entier et le nombre de portions obtenues. Tu pourras mémoriser ou planifier une portion pour ${e(name(profileId))}.</p><form id="batch-form" data-profile="${e(profileId)}"><label>Nombre de portions<input type="number" id="batch-count" min="1" step="1" value="1" required></label><button type="button" class="secondary" data-action="multiply-batch">Préremplir avec ce nombre de portions de ma fiche</button><div class="stack">${result.lines
      .map(l => {
        const f = foods.find(x => x.id === l.id),
          grams = gramsFor(f),
          factor = grams ? 1 : f.grams,
          total = l.g,
          qty = total / factor;
        return `<label>${e(f.name)} · préparation entière (${e(grams ? 'g' : f.unit)})<input data-decimal inputmode="decimal" data-min="0" data-batch-food="${e(l.id)}" data-factor="${factor}" value="${round(qty, 6)}" data-initial="${round(qty, 6)}" data-total="${total}" required><output></output></label>`;
      })
      .join(
        ''
      )}</div><div id="batch-preview" aria-live="polite"></div><div class="portion-save"><button class="primary">Appliquer une portion</button><button type="button" data-action="batch-back">Retour à ma portion</button></div></form>`
  );
  updateBatchPreview();
}
function prefillBatch() {
  const count = Number($('#batch-count').value);
  if (!Number.isSafeInteger(count) || count < 1) throw Error('Indique un nombre entier de portions.');
  const lines = detail.portions[$('#batch-form').dataset.profile];
  for (const input of $('#batch-form').querySelectorAll('[data-batch-food]')) {
    const g = lines.find(l => l.id === input.dataset.batchFood).g * count;
    input.dataset.total = g;
    input.value = input.dataset.initial = String(round(g / Number(input.dataset.factor), 6));
    validateDecimal(input);
  }
  updateBatchPreview();
}
function batchValues() {
  const count = Number($('#batch-count').value);
  const lines = [...$('#batch-form').querySelectorAll('[data-batch-food]')].map(input => {
    const g =
      input.value === input.dataset.initial
        ? Number(input.dataset.total)
        : decimal(input.value) * Number(input.dataset.factor);
    const f = foods.find(x => x.id === input.dataset.batchFood);
    input.nextElementSibling.textContent = Number.isFinite(g) ? bothUnits(g, f) : '';
    return {id: f.id, g};
  });
  return splitBatch(lines, count);
}
function updateBatchPreview() {
  const preview = $('#batch-preview');
  try {
    const lines = batchValues();
    preview.innerHTML = `<h3>Dans une portion</h3>${macros(nutrition(lines, foods))}<ul class="ingredients">${lines.map(l => `<li><span>${e(foods.find(f => f.id === l.id).name)}</span><strong>${e(quantityText(l.id, l.g))}</strong></li>`).join('')}</ul>`;
  } catch (err) {
    preview.textContent = err.message;
  }
}
function submitUpdates(form) {
  if (form.id !== 'batch-form') return false;
  detail.portions[form.dataset.profile] = batchValues();
  recipeDetail(detail.rid, detail);
  toast('Une portion de la préparation a été appliquée.');
  return true;
}

function historicalGoal(date) {
  return goalsAt(active, date);
}

function goalComparison(total, targets, showStatus) {
  return `<dl class="goal-comparison">${metrics
    .map(m => {
      const amount = total?.[m.key],
        goal = targets?.[m.key],
        fmt = n =>
          Number.isFinite(n) ? n.toLocaleString('fr-FR', {maximumFractionDigits: m.key === 'kcal' ? 0 : 1}) : '—';
      return `<div><dt>${m.label}</dt><dd>${fmt(amount)} / ${fmt(goal)} ${m.unit}</dd>${showStatus ? `<dd class="goal-status">${targetStatus(amount, goal, m)}</dd>` : ''}</div>`;
    })
    .join('')}</dl>`;
}

function periodGoalReview(period, anchor, report) {
  if (period !== 'day' && period !== 'week') return '';
  if (period === 'day') {
    const g = historicalGoal(anchor);
    return `<h3>Consommé / cible du jour</h3>${goalComparison(report.count ? report.totals : null, g.targets, !!report.count)}${g.estimated ? '<small class="muted">Cibles estimées à partir du profil.</small>' : ''}`;
  }
  const dates = weekDates(anchor),
    targets = weekTargets(dates, historicalGoal);
  const completed = dates[6] < isoDate(),
    allLogged = report.days.size === 7;
  const verdict = completed && allLogged;
  return `<section class="week-targets"><h3>Consommé / cible de la semaine</h3>
 <p>${completed ? (allLogged ? 'Bilan sur sept jours renseignés.' : 'Bilan partiel · ' + report.days.size + ' jours renseignés sur 7.') : 'Semaine ' + (dates[0] > isoDate() ? 'à venir' : 'en cours') + ' · ' + report.days.size + ' jours renseignés sur 7.'}</p>
 ${goalComparison(report.count ? report.totals : null, targets.totals, !!report.count)}
 <small class="muted">${verdict ? 'Les macros sont évaluées selon les zones du score. L’énergie est comparée à sa cible en kcal.' : 'Comparaison provisoire au total des sept jours. Une journée sans saisie reste inconnue.'}
 ${targets.estimated ? 'Certaines cibles sont estimées à partir du profil.' : ''}</small></section>`;
}

function showJournal(period, anchor) {
  const [from, to] = periodBounds(anchor, period);
  const report = consumptionReport(list('meal'), active, from, to);
  const format = d =>
    new Date(d + 'T12:00:00').toLocaleDateString('fr-FR', {day: 'numeric', month: 'short', year: 'numeric'});
  const history = scoreHistory(report);
  const periods = {day: 'Jour', week: 'Semaine', month: 'Mois', year: 'Année'};
  const field = k => (report.totals[k] == null ? null : report.totals[k] / report.days.size);
  const fmt = (n, d = 1) => (n == null ? 'Inconnu' : n.toLocaleString('fr-FR', {maximumFractionDigits: d}));
  const journalDay = (d, n) => {
    const goal = historicalGoal(d),
      score = history.scores.get(d);
    return `<tr><th>${format(d)}${goal.estimated ? '*' : ''}</th>${metrics
      .map(({key}) => {
        const places = key === 'kcal' ? 0 : 1;
        return `<td>${fmt(n[key], places)} / ${fmt(goal.targets?.[key], places)}</td>`;
      })
      .join('')}<td>${score ?? '—'}</td></tr>`;
  };
  open(
    `<h2>Mon historique</h2><p>${e(name(active))} · repas marqués « Consommé »</p><div class="form-grid"><label>Période<select id="journal-period">${Object.entries(
      periods
    )
      .map(([v, n]) => `<option value="${v}" ${v === period ? 'selected' : ''}>${n}</option>`)
      .join(
        ''
      )}</select></label><label>Date de référence<input type="date" id="journal-date" value="${e(anchor)}"></label></div><h3>${format(from)}${from === to ? '' : ' – ' + format(to)}</h3>${periodGoalReview(period, anchor, report)}${
      report.count
        ? `<p>${report.count} repas enregistré(s) sur ${report.days.size} jour(s).</p><section class="history-score"><div><span class="eyebrow">${period === 'day' ? 'SCORE DU JOUR' : 'SCORE MOYEN'}</span><strong>${history.average ?? '—'}<small> / 100</small></strong></div><p>${history.scores.size ? history.scores.size + ' journée' + (history.scores.size > 1 ? 's renseignées' : ' renseignée') : 'Disponible après une journée renseignée et terminée.'}</p></section>${history.estimate ? '<small class="muted">* Objectifs du jour indisponibles. Ce score utilise les objectifs connus lors de la reprise du repas.</small>' : ''}<p class="footnote muted">Protéines · 40 points (90–110 % de la cible). Glucides et lipides · 30 points chacun (85–115 %). Les points diminuent avec la distance à ces zones.</p>${['month', 'year'].includes(period) ? '<h3>Total consommé</h3>' + macros(report.totals) : ''}${period !== 'day' ? `<h3>Moyenne par jour renseigné</h3>${macros(Object.fromEntries(['kcal', 'p', 'c', 'f'].map(k => [k, field(k)])))}` : ''}<details><summary>Détail par jour</summary><div class="journal-table"><table><thead><tr><th>Jour</th><th>kcal<br>réel / cible</th><th>Prot. (g)<br>réel / cible</th><th>Gluc. (g)<br>réel / cible</th><th>Lip. (g)<br>réel / cible</th><th>Score / 100</th></tr></thead><tbody>${[
            ...report.days
          ]
            .sort(([a], [b]) => b.localeCompare(a))
            .map(([d, n]) => journalDay(d, n))
            .join('')}</tbody></table></div></details>`
        : '<p class="notice">Aucun repas marqué comme consommé sur cette période.</p>'
    }`
  );
}

// ——— Temps réel : les modifications de l’autre profil arrivent en direct. ———
const live = {channel: null, ok: false, last: 0, timer: null};
async function liveRefresh() {
  if (
    !session ||
    (editing && !$('#shared-collection')) ||
    polling ||
    document.visibilityState !== 'visible' ||
    !navigator.onLine
  )
    return;
  polling = true;
  try {
    await reload();
    live.last = Date.now();
    if (!lastChanged) return;
    if ($('#shared-collection')) {
      sharedResults($('#shared-search').value);
      return;
    }
    if (route === 'ideas' || route === 'favorites') cards();
    else if (route === 'pantry') foodList();
    else if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName) && !swipe) render();
  } catch (err) {
    console.warn(err.message);
  } finally {
    polling = false;
  }
}
function subscribeLive() {
  if (live.channel || !session || !db.channel) return;
  const filter = 'space_id=eq.' + CONFIG.space,
    soon = () => {
      clearTimeout(live.timer);
      live.timer = setTimeout(liveRefresh, 350);
    };
  live.channel = db
    .channel('fuel-' + CONFIG.space)
    .on('postgres_changes', {event: '*', schema: 'public', table: 'fuel_items', filter}, soon)
    .on('postgres_changes', {event: '*', schema: 'public', table: 'fuel_members', filter}, soon)
    .subscribe(status => {
      live.ok = status === 'SUBSCRIBED';
      if (live.ok) live.last = Date.now();
    });
}
function unsubscribeLive() {
  if (live.channel) {
    db.removeChannel(live.channel);
    live.channel = null;
    live.ok = false;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session && Date.now() - live.last > 30000) liveRefresh();
});
async function start() {
  try {
    if (CONFIG.url.includes('TON-PROJET') || CONFIG.key.includes('TA_CLE'))
      throw Error('Renseigne config.js avec l’URL et la clé publique Supabase, puis recharge.');
    const projectURL = new URL(CONFIG.url.trim());
    if (!projectURL.hostname.endsWith('.supabase.co') || projectURL.protocol !== 'https:')
      throw Error('Dans config.js, utilise l’URL HTTPS du projet Supabase, pas celle du tableau de bord.');
    db = createClient(projectURL.origin, CONFIG.key.trim(), {
      auth: {storageKey: 'fuel-me-auth', persistSession: true, autoRefreshToken: true, detectSessionInUrl: false}
    });
    session = checked(await db.auth.getSession()).session;
    active = localStorage.getItem('fuel-profile') || session?.user.id || '';
    if (session) {
      await reload();
      restoreRoute();
      subscribeLive();
    }
    render();
    db.auth.onAuthStateChange((event, s) => {
      session = s;
      if (event === 'SIGNED_OUT') {
        unsubscribeLive();
        stickerUrls = [];
        stickerOwner = '';
        const victory = $('#celebration');
        if (victory.open) victory.close();
        victory.replaceChildren();
        rows = [];
        members = [];
        foods = [];
        recipes = [];
        stock.clear();
        close();
        render();
      }
    });
    // Secours si le temps réel est coupé : vérification toutes les 15 s, sinon toutes les 2 min.
    setInterval(() => {
      if (!live.ok || Date.now() - live.last > 120000) liveRefresh();
    }, 15000);
    window.addEventListener('focus', () => {
      if (session && !editing)
        reload()
          .then(() => {
            if (!editing && lastChanged) render();
          })
          .catch(fail);
    });
    if ('serviceWorker' in navigator)
      navigator.serviceWorker.register('./sw.js', {updateViaCache: 'none'}).catch(console.warn);
  } catch (err) {
    if (!navigator.onLine || /fetch|network|réseau/i.test(err.message || '')) {
      app.innerHTML = `<div class="panel narrow offline-panel">${icon('leaf')}<h2>Pas de connexion.</h2><p>Tes données restent en sécurité sur le serveur : Fuel me les recharge dès que le réseau revient.</p><button class="primary" data-action="reload-app">Réessayer</button></div>`;
      window.addEventListener('online', () => location.reload(), {once: true});
    } else
      app.innerHTML = `<div class="panel narrow"><h2>Un réglage à terminer</h2><p>${e(err.message)}</p><p>Consulte le guide puis recharge la page.</p></div>`;
  }
}
start();

document.addEventListener('pointerdown', ev => {
  const b = ev.target.closest('button');
  if (!b || b.disabled || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rect = b.getBoundingClientRect(),
    ripple = document.createElement('span');
  ripple.className = 'ripple';
  ripple.style.left = ev.clientX - rect.left + 'px';
  ripple.style.top = ev.clientY - rect.top + 'px';
  b.append(ripple);
  setTimeout(() => ripple.remove(), 550);
});
