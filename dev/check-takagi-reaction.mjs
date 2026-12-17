import assert from 'node:assert/strict';
import { TakagiPetReaction } from '../src/takagiPetReaction.ts';

for (const [sample, expected] of [[0, 'hiss'], [1 / 3 - 1e-9, 'hiss'], [1 / 3, 'happy'], [0.999999, 'happy']]) {
  const controller = new TakagiPetReaction(() => sample);
  assert.equal(controller.update(0), null);
  assert.equal(controller.update(0.8, 1), expected);
}
let calls = 0;
const latched = new TakagiPetReaction(() => (++calls % 2 ? 0.1 : 0.8));
assert.equal(latched.update(0.8, 1), 'hiss');
for (let frame = 0; frame < 120; frame++) assert.equal(latched.update(0.8, 1), 'hiss');
assert.equal(calls, 1, 'Continuous petting must not reroll per frame');
assert.equal(latched.update(0.8, 2), 'happy', 'A fresh head tap must reroll even before the previous energy fades');
assert.equal(latched.update(0.12, 2), null);
assert.equal(latched.update(0.3, 2), 'happy', 'Threshold jitter must keep the same mood');
latched.update(0.05, 2);
assert.equal(latched.update(0.8, 3), 'hiss');
let step = 0;
const distribution = new TakagiPetReaction(() => (step++ + 0.5) / 300);
const counts = { hiss: 0, happy: 0 };
for (let session = 0; session < 300; session++) counts[distribution.update(1, session)]++;
assert.deepEqual(counts, { hiss: 100, happy: 200 });
console.log('Probability boundary, 1:2 split, per-bout latching, new head taps and fade/rearm checks passed.');

