
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {RECIPES, FOODS} from '../data.js';
import {nutrition} from '../engine.js';
import {decimal, bothUnits, splitBatch, periodBounds, consumptionReport} from '../portions-journal.js';

test('Saisie décimale française et quantités de cuisine', () => {
  for (const [text, value] of [['1,25',1.25],['1.25',1.25],[',5',0.5],['0',0]]) {
    assert.equal(decimal(text),value);
  }
  for (const text of ['', '1,2.3', '1e3', '-5', '20 g']) assert.ok(Number.isNaN(decimal(text)));
  assert.match(bothUnits(187.5,{unit:'pot',grams:125,step:0.5}),/187,5 g · ≈ 1,5 pots/);
});

test('Les portions conservent les quantités et les kcal du plat entier', () => {
  const full=RECIPES[0].lines.map(l=>({...l,g:l.g*2.7}));
  const single=splitBatch(full,7);
  const a=nutrition(full,FOODS), b=nutrition(single,FOODS);
  for (const k of ['kcal','p','c','f']) assert.ok(Math.abs(a[k]-7*b[k])<1e-8);
  assert.throws(()=>splitBatch(full,0));
  assert.throws(()=>splitBatch(full,1.5));
});

test('Le journal relit les valeurs enregistrées pour le profil et les dates demandées', () => {
  const entry=(date,profile,status,kcal,p=12)=>({payload:{date,profile,status,n:{kcal,p,c:3,f:2}}});
  const meals=[
    entry('2024-02-29','a','consumed',100),
    entry('2024-02-29','a','consumed',125),
    entry('2024-02-28','a','consumed',null),
    entry('2024-02-29','b','consumed',250),
    entry('2024-02-29','a','planned',350),
    entry('2024-03-01','a','consumed',80)
  ];
  assert.deepEqual(periodBounds('2024-02-29','month'),['2024-02-01','2024-02-29']);
  assert.deepEqual(periodBounds('2027-01-01','week'),['2026-12-28','2027-01-03']);
  const day=consumptionReport(meals,'a',...periodBounds('2024-02-29','day'));
  assert.equal(day.count,2);assert.equal(day.totals.kcal,225);
  const month=consumptionReport(meals,'a',...periodBounds('2024-02-29','month'));
  assert.equal(month.days.size,2);assert.equal(month.totals.kcal,null);assert.equal(month.totals.p,36);
  const year=consumptionReport(meals,'a',...periodBounds('2024-02-29','year'));
  assert.equal(year.count,4);
});

test('Chaque recette intégrée possède sa propre image WebP', () => {
  const hashes=new Set();
  for(const r of RECIPES){
    assert.equal(r.photo,'./images/recipes/'+r.id+'.webp');
    const bytes=readFileSync(new URL('../'+r.photo,import.meta.url));
    assert.equal(bytes.toString('ascii',8,12),'WEBP');
    const hash=createHash('sha256').update(bytes).digest('hex');
    assert.ok(!hashes.has(hash),r.name);
    hashes.add(hash);
  }
});
