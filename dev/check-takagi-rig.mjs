import assert from 'node:assert/strict';
import { TakagiPawRig } from '../src/takagiPaws.ts';

const rig = new TakagiPawRig();
const tf = { cx: 200, cy: 190, boxSize: 260, sx: 1, sy: 1, rot: 0 };
const state = {
  dt: 1 / 60, kbCenterY: 350, kbHeight: 70, sleepAmount: 0,
  leftPawMode: 'idle', rightPawMode: 'idle',
  leftPawPosition: { x: 75, y: 320 }, rightPawPosition: { x: 280, y: 340 },
};
let commands = 0;
const context = new Proxy({}, {
  get(_target, name) {
    if (name === 'createLinearGradient') return () => ({ addColorStop() {} });
    return (...args) => {
      for (const arg of args) if (typeof arg === 'number') assert.ok(Number.isFinite(arg), 'Non-finite drawing coordinate');
      commands++;
    };
  },
  set() { return true; },
});
for (const mode of ['idle', 'poke', 'curled', 'mouse', 'idle', 'curled', 'idle']) {
  state.leftPawMode = mode;
  state.rightPawMode = mode === 'mouse' ? 'idle' : mode;
  for (let frame = 0; frame < 180; frame++) {
    rig.update(state, tf);
    if(frame%15===0){rig.drawCharacter(context,{naturalWidth:1140,naturalHeight:1360});rig.drawBodyArms(context);rig.drawFront(context);}
  }
  assert.equal(rig.isAnimating(), false, mode + ' must settle');
}
state.leftPawMode = 'mouse';
rig.update(state, tf);
assert.equal(rig.isAnimating(), true, 'New movement must keep action frame pacing alive');
assert.ok(commands > 1000);
console.log('Seven pose transitions settle; drawing coordinates stay finite; frame pacing stays active during movement.');

