import assert from 'node:assert/strict';
import {deformTakagiClothPoint} from '../src/takagiClothMesh.ts';
import {TakagiPawRig} from '../src/takagiPaws.ts';

let minimumDet=Infinity;
for(const a of [-.08,0,.25,.55])for(const b of [-.55,-.25,0,.08])for(const stretch of [.88,1,1.1]){
  const motion=[{angle:a,stretch},{angle:b,stretch}],h=1e-5;
  for(let x=-.32;x<=.32;x+=.025)for(let y=.025;y<=.41;y+=.02){
    const p=deformTakagiClothPoint({x,y},motion);
    const px=deformTakagiClothPoint({x:x+h,y},motion),py=deformTakagiClothPoint({x,y:y+h},motion);
    const det=((px.x-p.x)*(py.y-p.y)-(px.y-p.y)*(py.x-p.x))/(h*h);
    minimumDet=Math.min(minimumDet,det);assert.ok(det>.05,'Rotating sleeves must not fold or invert');
  }
  for(const point of [{x:0,y:-.2},{x:-.105,y:.065},{x:.105,y:.065},{x:.1,y:.43},{x:.06,y:.14},{x:-.06,y:.22}]){
    assert.deepEqual(deformTakagiClothPoint(point,motion),point,'Head, shoulder roots, neckerchief and legs stay pinned');
  }
}
const rig=new TakagiPawRig(),size=260;
const tf={cx:200,cy:190,boxSize:size,sx:1,sy:1,rot:0};
const state={dt:1/60,kbCenterY:350,kbHeight:70,sleepAmount:0,leftPawMode:'idle',rightPawMode:'idle'};
const translations=[];
const context=new Proxy({}, {get(_target,name){return(...args)=>{if(name==='translate')translations.push(args)}},set(){return true}});
for(let i=0;i<180;i++)rig.update(state,tf);
rig.drawBodyArms(context);
const rest=translations.splice(0);
assert.equal(rest.length,2);
for(const [x,y] of rest){assert.ok(Math.abs(x)<size*.06);assert.ok(y>size*.40,'Paws belong between the knees, below the lap');}
state.leftPawMode=state.rightPawMode='curled';
for(let i=0;i<180;i++)rig.update(state,tf);
rig.drawBodyArms(context);
assert.equal(translations.length,2);
for(let i=0;i<2;i++)for(let j=0;j<2;j++)assert.ok(Math.abs(translations[i][j]-rest[i][j])<.01,'Removed chest pose must keep paws at rest');
console.log('Shared clothing mesh stays connected and non-inverted; hands remain between knees in both idle and former curled modes. Minimum Jacobian: '+minimumDet.toFixed(3));


state.leftPawPosition={x:75,y:320};state.rightPawPosition={x:280,y:340};
let previous=[0,0];
for(const mode of ['mouse','poke','idle','curled']){
 state.leftPawMode=mode;state.rightPawMode=mode==='mouse'?'idle':mode;
 for(let frame=0;frame<120;frame++){
  rig.update(state,tf);
  for(let i=0;i<2;i++){
   const p=rig.poses[i],cx=p.cuff.x-p.shoulder.x,cy=p.cuff.y-p.shoulder.y,ex=p.elbow.x-p.shoulder.x,ey=p.elbow.y-p.shoulder.y;
   assert.ok(cx*ex+cy*ey>0,'Sleeve must never face backwards from upper arm');
   assert.ok(Math.abs(cx*ey-cy*ex)<1e-6,'Cuff must remain aligned with upper arm');
   assert.ok(Math.hypot(cx,cy)<Math.hypot(ex,ey),'Elbow must remain beyond the cuff');
   const angle=rig.clothMotion[i].angle;
   assert.ok(Math.abs(angle-previous[i])<.16,'Shoulder rotation must not snap between frames');
   previous[i]=angle;
  }
 }
}
console.log('Sleeve axis, elbow order and smooth shoulder rotation checks passed.');
