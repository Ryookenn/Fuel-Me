// Fuel me — rappels de validation des repas.
// action "key" : renvoie la clé publique VAPID (créée au premier appel, jamais exposée côté privé).
// action "run" : appelée toutes les 15 min par pg_cron, avec le secret du coffre Supabase.
//   Pour chaque appareil abonné, si l'heure d'un repas est passée (fuseau de l'appareil)
//   et qu'un repas prévu n'est pas validé, envoie une notification. Au plus une par repas et par jour.
//   Créneau « expiry » (10 h) : rappelle les aliments du stock à finir aujourd'hui ou demain.
import webpush from 'npm:web-push@3.6.7';
import {createClient} from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {auth: {persistSession: false}});
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {status, headers: {...cors, 'Content-Type': 'application/json'}});

// Mêmes heures limites que l'écran « Aujourd'hui » (today.js).
const deadline: Record<string, number> = {breakfast: 630, lunch: 870, snack: 1050, dinner: 1290, expiry: 600};
const words: Record<string, string> = {breakfast: 'petit déjeuner', lunch: 'déjeuner', snack: 'goûter', dinner: 'dîner'};

async function vapidKeys() {
  const existing = await db.from('fuel_push_keys').select('public_key, private_key').eq('id', 1).maybeSingle();
  if (existing.data) return existing.data;
  const k = webpush.generateVAPIDKeys();
  await db.from('fuel_push_keys').upsert({id: 1, public_key: k.publicKey, private_key: k.privateKey}, {onConflict: 'id', ignoreDuplicates: true});
  const saved = await db.from('fuel_push_keys').select('public_key, private_key').eq('id', 1).single();
  if (saved.error) throw saved.error;
  return saved.data;
}

function localNow(tz: string) {
  let zone = tz;
  try { new Intl.DateTimeFormat('fr', {timeZone: zone}); } catch { zone = 'Europe/Paris'; }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return {date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute)};
}

async function run() {
  const keys = await vapidKeys();
  webpush.setVapidDetails('https://ryookenn.github.io/Fuel-Me/', keys.public_key, keys.private_key);
  const {data: subs, error} = await db.from('fuel_push_subscriptions').select('*');
  if (error) throw error;
  let sent = 0;
  for (const s of subs ?? []) {
    const {date, minutes} = localNow(s.tz);
    // Fenêtre de 90 min après l'heure limite : rattrape un passage de la tâche manqué.
    const due = (s.slots ?? []).filter((slot: string) =>
      deadline[slot] !== undefined && minutes >= deadline[slot] && minutes < deadline[slot] + 90 && s.sent?.[slot] !== date);
    if (!due.length) continue;
    const messages: {body: string; tag: string}[] = [];
    const mealSlots = due.filter((slot: string) => slot !== 'expiry');
    if (mealSlots.length) {
      const {data: meals} = await db.from('fuel_items').select('payload')
        .eq('space_id', s.space_id).eq('kind', 'meal').eq('payload->>profile', s.user_id).eq('payload->>date', date);
      const pending = mealSlots.filter((slot: string) => (meals ?? []).some(({payload: m}) =>
        m.slot === slot && m.status !== 'consumed' && m.entryType !== 'extra'));
      if (pending.length) messages.push({
        body: pending.length === 1
          ? `Ton ${words[pending[0]]} n’est pas encore validé. Un geste suffit !`
          : `${pending.length} repas attendent ta validation.`,
        tag: `fuel-${date}-${pending.join('-')}`
      });
    }
    if (due.includes('expiry')) {
      const tomorrow = new Date(Date.parse(date + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
      const {data: items} = await db.from('fuel_items').select('payload')
        .eq('space_id', s.space_id).eq('kind', 'stock').eq('payload->>profile', s.user_id).eq('payload->>selected', 'true')
        .lte('payload->>expires', tomorrow);
      const soon = (items ?? []).map(({payload: p}) => p).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.expires ?? ''))
        .sort((a, b) => a.expires.localeCompare(b.expires));
      if (soon.length) {
        const label = (p: {foodName?: string; expires: string}) =>
          `${p.foodName || 'un aliment'} (${p.expires < date ? 'dépassé' : p.expires === date ? 'aujourd’hui' : 'demain'})`;
        messages.push({
          body: `À finir bientôt : ${soon.slice(0, 3).map(label).join(', ')}${soon.length > 3 ? '…' : ''}. Des idées t’attendent dans Fuel me.`,
          tag: `fuel-expiry-${date}`
        });
      }
    }
    let gone = false;
    for (const m of messages) {
      try {
        await webpush.sendNotification({endpoint: s.endpoint, keys: {p256dh: s.p256dh, auth: s.auth}},
          JSON.stringify({title: 'Fuel me', body: m.body, tag: m.tag}), {TTL: 3600});
        sent++;
      } catch (err) {
        const status = (err as {statusCode?: number}).statusCode;
        // Abonnement expiré ou révoqué sur l'appareil : on le retire.
        if (status === 404 || status === 410) { await db.from('fuel_push_subscriptions').delete().eq('endpoint', s.endpoint); gone = true; break; }
        console.error('push', status, (err as Error).message);
      }
    }
    if (gone) continue;
    const marks = {...(s.sent ?? {})};
    for (const slot of due) marks[slot] = date;
    await db.from('fuel_push_subscriptions').update({sent: marks}).eq('endpoint', s.endpoint);
  }
  return sent;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', {headers: cors});
  if (req.method !== 'POST') return json({error: 'Méthode non autorisée'}, 405);
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === 'key') return json({publicKey: (await vapidKeys()).public_key});
    if (body.action === 'run') {
      const ok = await db.rpc('fuel_cron_secret_ok', {p: req.headers.get('x-cron-secret') ?? ''});
      if (ok.error || ok.data !== true) return json({error: 'Accès refusé'}, 403);
      return json({ok: true, sent: await run()});
    }
    return json({error: 'Action inconnue'}, 400);
  } catch (err) {
    console.error(err);
    return json({error: 'Erreur interne'}, 500);
  }
});
