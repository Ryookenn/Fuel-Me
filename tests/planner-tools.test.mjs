import test from 'node:test';
import assert from 'node:assert/strict';
import {weekTargets,targetStatus,metrics} from '../planner-tools.js';
import {weekDates} from '../engine.js';

test('La cible hebdomadaire additionne les sept objectifs datés, même si les objectifs changent',()=>{
 const dates=weekDates('2026-12-03');
 const g=weekTargets(dates,date=>({targets:date<'2026-12-03'?{kcal:2000,p:100,c:200,f:50}:{kcal:2100,p:110,c:220,f:55},estimated:date===dates[0]}));
 assert.equal(g.estimated,true);
 assert.deepEqual(g.totals,{kcal:14400,p:740,c:1480,f:370});
 assert.equal(weekTargets(dates,()=>({targets:null})).totals.kcal,null);
});
test('Le bilan distingue la zone de score des macros et le dépassement en kcal',()=>{
 assert.equal(targetStatus(710,740,metrics[1]),'Dans la zone cible');
 assert.equal(targetStatus(500,740,metrics[1]),'En dessous');
 assert.equal(targetStatus(15100,14400,metrics[0]),'Au-dessus');
 assert.equal(targetStatus(null,14400,metrics[0]),'Indisponible');
});
