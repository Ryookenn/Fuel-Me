import test from 'node:test';
import assert from 'node:assert/strict';
import {validBarcode, toFood} from '../barcode.js';

test('la clé de contrôle des codes-barres est vérifiée', () => {
  assert.equal(validBarcode('3017620422003'), true);
  assert.equal(validBarcode('3017620422004'), false);
  assert.equal(validBarcode('96385074'), true);
  assert.equal(validBarcode('abc'), false);
});

test('une fiche Open Food Facts devient un aliment pour 100 g', () => {
  const food = toFood({product_name_fr: 'Skyr nature', brands: 'Marque, Autre', product_quantity: 450,
    nutriments: {'energy-kcal_100g': 63, proteins_100g: 11, carbohydrates_100g: 4.04, fat_100g: 0.2}}, '3017620422003');
  assert.deepEqual(food, {name: 'Skyr nature — Marque', p: 11, c: 4, f: 0.2, kcal: 63, unit: 'paquet', grams: 450, packG: 450,
    source: 'Open Food Facts · 3017620422003', barcode: '3017620422003', complete: true});
});

test('les valeurs manquantes restent à compléter', () => {
  const food = toFood({product_name: 'Biscuit', nutriments: {energy_100g: 2092}}, '96385074');
  assert.equal(food.kcal, 500);
  assert.equal(food.p, null);
  assert.equal(food.complete, false);
  assert.equal(food.grams, 100);
});
