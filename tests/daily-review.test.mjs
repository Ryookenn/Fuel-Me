import test from 'node:test';
import assert from 'node:assert/strict';
import {dayScore,dayTotals,newMilestones,mealVariant,snapshotLine} from '../daily-review.js';

const goals={p:100,c:200,f:50}, empty={p:0,c:0,f:0};
test('Zones indépendantes, bornes incluses et absence de score pour une cible inconnue',()=>{
 assert.equal(dayScore({p:90,c:230,f:42.5,kcal:900},goals),100);
 assert.equal(dayScore({...empty,p:100},goals),40);
 assert.equal(dayScore(empty,goals),0);
 assert.equal(dayScore({p:190,c:250,f:75},goals)<100,true);
 assert.equal(dayScore(goals,{}),null);
 assert.deepEqual(newMilestones(empty,goals,goals,['p']),['c','f','all']);
 assert.deepEqual(newMilestones(empty,goals,goals,['p','c','f','all']),[]);
});
test('Projection et consommation selon la date et le profil, déplacement sans double compte',()=>{
 const meal=(key,status,profile,date,kcal)=>({key,payload:{profile,date,status,n:{kcal,p:10,c:10,f:10}}});
 const all=[meal('a','planned','1','2026-03-01',300),meal('b','consumed','1','2026-03-01',200),meal('c','consumed','1','2026-03-02',999),meal('d','planned','2','2026-03-01',999)];
 const totals=dayTotals(all,'1','2026-03-01');
 assert.equal(totals.projected.kcal,500);assert.equal(totals.consumed.kcal,200);
 assert.equal(dayTotals(all,'1','2026-03-01',new Set(['a'])).projected.kcal,200);
});
test('Retrait réversible sur une seule portion, valeurs figées et quantités de courses ajustées',()=>{
 const foods=['a','b'].map(id=>({id,name:id,grams:50,unit:'pot',step:1,p:10,c:20,f:5,kcal:170}));
 const lines=foods.map(f=>snapshotLine({id:f.id,g:50},f));
 const edited=mealVariant({lines},new Set([1]),[]);
 assert.deepEqual(edited.lines.map(l=>l.id),['b']);assert.equal(edited.n.kcal,85);assert.equal(edited.n.p,5);
 assert.equal(mealVariant(edited,new Set([0,1]),[]).n.kcal,170);assert.equal(lines.length,2);
 assert.throws(()=>mealVariant(edited,new Set(),foods));
});

test('Une annonce au franchissement de la cible exacte, même au-delà de la zone de score',()=>{
 const target={p:146,c:243,f:65};
 const at=p=>({...empty,p});
 const hits=(from,to,seen=[])=>newMilestones(at(from),at(to),target,seen);
 assert.deepEqual(hits(126,137),[]);
 assert.deepEqual(hits(136,146),['p']);
 assert.deepEqual(hits(120,170),['p']);
 assert.deepEqual(hits(145,145.99),[]);
 assert.deepEqual(hits(146,155),[]);
 assert.deepEqual(hits(132,170,['p']),[]);
 assert.deepEqual(hits(null,146),[]);
 assert.deepEqual(newMilestones({...target,c:240}, {...target,p:200,c:246},target,['p','f']),['c','all']);
 assert.deepEqual(newMilestones(empty,{...empty,p:131.39999999999998},{...target,p:131.4}),['p']);
});
