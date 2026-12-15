import test from 'node:test';
import assert from 'node:assert/strict';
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
} from '../pantry-logic.js';

const egg = {id: 'egg', grams: 60, step: 1, unit: 'œuf'};
const rice = {id: 'rice', grams: 40, step: 0.5, unit: 'portion'};

test('valider un repas retire ce qu’il consomme, l’annuler le rend à l’identique', () => {
  const stock = {egg: {selected: true, quantityG: 300}, rice: {selected: true, quantityG: 30}};
  const meal = {
    status: 'planned',
    lines: [
      {id: 'egg', g: 120},
      {id: 'rice', g: 80},
      {id: 'water', g: 200}
    ]
  };
  const eaten = {...meal, status: 'consumed'};
  const take = mealStockMove(meal, eaten, id => stock[id], {deduct: true});
  // On ne retire jamais plus que ce qu’il reste : 30 g de riz seulement.
  assert.deepEqual(take.deducted, [
    {id: 'egg', g: 120},
    {id: 'rice', g: 30}
  ]);
  assert.deepEqual(take.deltas, [
    {id: 'egg', g: -120},
    {id: 'rice', g: -30}
  ]);
  const undo = mealStockMove({...eaten, deducted: take.deducted}, {...eaten, status: 'planned'}, id => stock[id]);
  assert.deepEqual(undo.deltas, [
    {id: 'egg', g: 120},
    {id: 'rice', g: 30}
  ]);
  assert.deepEqual(undo.deducted, []);
  // Supprimer un repas validé rend aussi le stock.
  assert.deepEqual(mealStockMove({...eaten, deducted: take.deducted}, null, id => stock[id]).deltas, undo.deltas);
  // Sans déduction automatique, rien ne bouge.
  assert.deepEqual(
    mealStockMove(meal, eaten, id => stock[id], {deduct: false}),
    {deltas: [], deducted: []}
  );
  // Un repas déjà validé et modifié garde sa trace.
  assert.deepEqual(mealStockMove({...eaten, deducted: take.deducted}, eaten, id => stock[id]).deducted, take.deducted);
});

test('quantité inconnue : pas de déduction, et un ajout ne l’invente pas', () => {
  assert.deepEqual(
    deductionFor({lines: [{id: 'egg', g: 60}]}, () => ({selected: true, quantityG: null})),
    []
  );
  const next = applyDelta({selected: true, quantityG: null}, egg, 60);
  assert.equal(next.quantityG, null);
  assert.equal(next.selected, true);
});

test('les ajouts et retraits mettent à jour le niveau et la référence pleine', () => {
  const a = applyDelta({selected: false, quantityG: 0}, egg, 360, {at: 'x'});
  assert.deepEqual([a.selected, a.quantityG, a.fullG], [true, 360, 360]);
  const b = applyDelta(a, egg, -400, {at: 'x'});
  assert.deepEqual([b.selected, b.quantityG], [false, 0]);
  assert.equal(measureG(rice), 40);
});

test('niveau, seuil et péremption', () => {
  const s = stockState(
    egg,
    {selected: true, quantityG: 60, fullG: 360, expires: '2026-12-16', habitual: true},
    '2026-12-15'
  );
  assert.equal(s.isLow, true);
  assert.equal(s.daysLeft, 1);
  assert.equal(s.expiring, true);
  assert.equal(Math.round(s.ratio * 100), 17);
  assert.equal(daysUntil('2026-12-10', '2026-12-15'), -5);
  const ids = restockIds(
    [egg, rice],
    id =>
      ({egg: {selected: true, quantityG: 60, habitual: true}, rice: {selected: true, quantityG: 200, habitual: true}})[
        id
      ],
    '2026-12-15'
  );
  assert.deepEqual(ids, ['egg']);
});

test('la liste de courses regroupe planning, à racheter et ajouts, sans doublon', () => {
  const rows = shoppingList({
    needs: [
      {id: 'rice', toBuyG: 100},
      {id: 'egg', toBuyG: 0}
    ],
    restock: ['egg', 'rice'],
    manual: {txt_1: {text: 'Éponges'}, egg: {foodId: 'egg'}},
    checked: {rice: true},
    hidden: {}
  });
  assert.deepEqual(
    rows.map(r => [r.key, r.sources.join('+'), r.checked]),
    [
      ['rice', 'planning+restock', true],
      ['egg', 'restock+manual', false],
      ['txt_1', 'manual', false]
    ]
  );
  assert.equal(shoppingList({restock: ['egg'], hidden: {egg: true}}).length, 0);
});

test('recettes qui utilisent un aliment, faisables d’abord', () => {
  const rs = [
    {id: 'a', name: 'Omelette', lines: [{id: 'egg'}]},
    {id: 'b', name: 'Bol de riz', lines: [{id: 'rice'}, {id: 'egg'}]},
    {id: 'c', name: 'Salade', lines: [{id: 'tomato'}]}
  ];
  assert.deepEqual(
    recipesUsing(rs, 'egg', r => r.id === 'b').map(r => r.id),
    ['b', 'a']
  );
});
