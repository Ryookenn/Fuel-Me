import test from 'node:test';
import assert from 'node:assert/strict';
import {slotNow, overdueMeals, streak, lastDays, stockDeductions, momentIdeas} from '../today.js';
import {fmt, fmtG, fmtKcal} from '../format.js';

test('le moment de la journée suit l’heure locale', () => {
  assert.equal(slotNow(new Date(2026, 11, 9, 8, 0)), 'breakfast');
  assert.equal(slotNow(new Date(2026, 11, 9, 12, 0)), 'lunch');
  assert.equal(slotNow(new Date(2026, 11, 9, 16, 0)), 'snack');
  assert.equal(slotNow(new Date(2026, 11, 9, 20, 0)), 'dinner');
  assert.equal(slotNow(new Date(2026, 11, 9, 23, 0)), 'dinner');
});

test('un repas prévu non validé après son heure est en retard', () => {
  const meals = [
    {payload: {profile: 'a', date: '2026-12-09', slot: 'lunch', status: 'planned'}},
    {payload: {profile: 'a', date: '2026-12-09', slot: 'dinner', status: 'planned'}},
    {payload: {profile: 'a', date: '2026-12-09', slot: 'breakfast', status: 'consumed'}},
    {payload: {profile: 'b', date: '2026-12-09', slot: 'lunch', status: 'planned'}}
  ];
  const late = overdueMeals(meals, 'a', '2026-12-09', new Date(2026, 11, 9, 15, 0));
  assert.deepEqual(late.map(m => m.payload.slot), ['lunch']);
});

test('la série compte les jours consécutifs au-dessus du seuil', () => {
  const s = new Map([['2026-12-06', 90], ['2026-12-07', 85], ['2026-12-08', 82]]);
  assert.equal(streak(s, '2026-12-09'), 3);
  s.set('2026-12-09', 95);
  assert.equal(streak(s, '2026-12-09'), 4);
  s.set('2026-12-07', 40);
  assert.equal(streak(s, '2026-12-09'), 2);
  assert.equal(streak(new Map(), '2026-12-09'), 0);
});

test('les sept derniers jours finissent aujourd’hui', () => {
  assert.deepEqual(lastDays('2026-03-02', 3), ['2026-02-28', '2026-03-01', '2026-03-02']);
});

test('la déduction ne touche que les stocks connus et reste positive', () => {
  const stock = {rice: {selected: true, quantityG: 100}, oil: {selected: true, quantityG: null}, egg: {selected: true, quantityG: 30}};
  const out = stockDeductions([{id: 'rice', g: 60}, {id: 'oil', g: 5}, {id: 'egg', g: 50}, {id: 'water', g: 200}], id => stock[id]);
  assert.deepEqual(out, [{id: 'rice', before: 100, after: 40}, {id: 'egg', before: 30, after: 0}]);
});

test('les idées du moment respectent le créneau et la faisabilité', () => {
  const recipes = [{id: 1, kind: 'main', p: 10}, {id: 2, kind: 'main', p: 40}, {id: 3, kind: 'breakfast', p: 30}, {id: 4, kind: 'main', p: 50, x: 1}];
  const ideas = momentIdeas(recipes, 'dinner', r => !r.x, r => r.p);
  assert.deepEqual(ideas.map(r => r.id), [2, 1]);
});

test('les nombres s’affichent à la française', () => {
  assert.equal(fmt(1234.56, 1).replace(/\s/g, ' '), '1 234,6');
  assert.equal(fmtG(145.8), '146');
  assert.equal(fmtG(4.25), '4,3');
  assert.equal(fmtKcal(null), '—');
  assert.equal(fmtG(undefined, '?'), '?');
});
