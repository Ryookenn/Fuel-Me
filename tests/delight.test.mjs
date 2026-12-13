import test from 'node:test';
import assert from 'node:assert/strict';
import {dailyMessage, weekRecap} from '../delight.js';

test('le message du jour est stable dans la journée et suit l’avancée', () => {
  const base = {date: '2026-12-13', hour: 9, eaten: false, pending: false, score: null, series: 0, proteinLeft: null};
  assert.equal(dailyMessage(base), dailyMessage(base));
  assert.match(dailyMessage({...base, score: 92, eaten: true}), /exemplaire|aligné|grand art/);
  assert.match(dailyMessage({...base, eaten: true, hour: 16, score: 70}), /presque|cap|80/);
  assert.match(dailyMessage({...base, series: 4}), /4 jours|Série de 4/);
});

test('le bilan de semaine résume moyenne, jours réussis et meilleur jour', () => {
  const days = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'];
  const scores = new Map([
    ['2026-12-07', 70],
    ['2026-12-09', 90],
    ['2026-12-12', 83]
  ]);
  const r = weekRecap(days, scores, 11);
  assert.deepEqual(r, {average: 81, tracked: 3, good: 2, best: '2026-12-09', bestScore: 90, meals: 11});
  assert.equal(weekRecap(days, new Map(), 0), null);
});
