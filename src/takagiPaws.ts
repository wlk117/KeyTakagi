import type { PlazaSprite2DFrameState } from './plazaSprite2dRenderer';
import { deformTakagiClothPoint, drawTakagiCloth, drawTakagiCuff, takagiCuffPoint, type TakagiClothMotion } from './takagiClothMesh.ts';

type Point = { x: number; y: number };
type Transform = { cx: number; cy: number; boxSize: number; sx: number; sy: number; rot: number };
type ArmPose = { shoulder: Point; elbow: Point; cuff: Point; wrist: Point; side: number; mouse: number; foreground: boolean };
type ArmMotion = { wrist: Point | null; mouse: number; reach: number; angle: number; stretch: number };

function lerpPoint(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x-a.x)*t, y: a.y + (b.y-a.y)*t };
}
function localPoint(point: Point, tf: Transform): Point {
  const x = point.x-tf.cx, y = point.y-tf.cy, c = Math.cos(tf.rot), s = Math.sin(tf.rot);
  return { x:(x*c+y*s)/tf.sx, y:(-x*s+y*c)/tf.sy };
}

function solveElbow(shoulder: Point,wrist: Point,side: number,upper: number,lower: number): Point {
  const dx=wrist.x-shoulder.x,dy=wrist.y-shoulder.y,distance=Math.max(.001,Math.hypot(dx,dy));
  const along=Math.max(-upper,Math.min(upper,(upper*upper-lower*lower+distance*distance)/(2*distance)));
  const height=Math.sqrt(Math.max(0,upper*upper-along*along));
  const ux=dx/distance,uy=dy/distance,bend=side*-uy>=0?1:-1;
  return{x:shoulder.x+ux*along-uy*height*bend,y:shoulder.y+uy*along+ux*height*bend};
}

/** Forearms attach to cuffs in one deformable, illustrated shirt-and-sleeve texture. */
export class TakagiPawRig {
  private motion: ArmMotion[] = [{ wrist:null,mouse:0,reach:0,angle:0,stretch:1 },{ wrist:null,mouse:0,reach:0,angle:0,stretch:1 }];
  private poses: ArmPose[] = [];
  private clothMotion: TakagiClothMotion = [{angle:0,stretch:1},{angle:0,stretch:1}];
  private size = 1;
  private animating = false;
  private characterImage: HTMLImageElement | null = null;

  public reset(): void {
    this.motion = [{wrist:null,mouse:0,reach:0,angle:0,stretch:1},{wrist:null,mouse:0,reach:0,angle:0,stretch:1}];
    this.clothMotion = [{angle:0,stretch:1},{angle:0,stretch:1}];
    this.poses = [];
    this.animating = false;
    this.characterImage = null;
  }
  public isAnimating(): boolean { return this.animating; }

  public update(state: PlazaSprite2DFrameState, tf: Transform): void {
    const size = this.size = tf.boxSize, dt = Math.max(0.001,Math.min(0.05,state.dt));
    const modes = [state.leftPawMode ?? 'idle',state.rightPawMode ?? 'idle'];
    const points = [state.leftPawPosition,state.rightPawPosition];
    this.animating = false;
    this.poses = modes.map((mode,i) => {
      const side = i===0 ? -1:1, motion = this.motion[i];
      // The native curled/think poses now keep both paws BETWEEN the knees.
      const passive = mode==='idle'||mode==='curled'||mode==='think'||state.sleepAmount>0.45;
      const rest = { x:side*size*0.042, y:size*0.442 };
      let destination = rest;
      if (mode==='privacy') destination = {x:side*size*0.065,y:-size*0.095};
      else if (!passive && points[i]) destination = localPoint(points[i]!,tf);
      const follow = 1-Math.exp(-(mode==='poke'?42:mode==='mouse'?32:19)*dt);
      const wrist = motion.wrist = lerpPoint(motion.wrist ?? destination,destination,follow);
      motion.mouse += ((mode==='mouse'?1:0)-motion.mouse)*(1-Math.exp(-18*dt));
      motion.reach += ((passive?0:1)-motion.reach)*(1-Math.exp(-16*dt));
      const shoulder={x:side*size*0.105,y:size*0.065};
      const distance=Math.max(size*.1,Math.hypot(wrist.x-shoulder.x,wrist.y-shoulder.y));
      const slack=1.075-motion.reach*.035-motion.mouse*.030;
      const upper=Math.max(distance*.48*slack,size*.172);
      const lower=Math.max(distance*.52*slack,Math.abs(upper-distance)+size*.015);
      const solved=solveElbow(shoulder,wrist,side,upper,lower);
      const rawAngle=Math.atan2(solved.y-shoulder.y,solved.x-shoulder.x)-Math.PI/2;
      const restAngle=-side*Math.atan2(.035,.14);
      // Cross-body keys are reached by the forearm, not by twisting the shoulder inward.
      const angle=i===0?Math.max(-.08,Math.min(.55,rawAngle-restAngle)):Math.max(-.55,Math.min(.08,rawAngle-restAngle));
      const stretch=Math.max(.88,Math.min(1.10,upper/(size*.198)));
      motion.angle+=(angle-motion.angle)*(1-Math.exp(-16*dt));
      motion.stretch+=(stretch-motion.stretch)*(1-Math.exp(-14*dt));
      this.clothMotion[i]={angle:motion.angle,stretch:motion.stretch};
      const elbow={x:shoulder.x-Math.sin(restAngle+motion.angle)*upper,y:shoulder.y+Math.cos(restAngle+motion.angle)*upper};
      const restCuff=takagiCuffPoint(side);
      const q=deformTakagiClothPoint(restCuff,this.clothMotion);
      const cuff={x:q.x*size,y:q.y*size};
      this.animating ||= Math.hypot(wrist.x-destination.x,wrist.y-destination.y)>0.35 ||
        Math.abs(motion.mouse-(mode==='mouse'?1:0))>0.005 || Math.abs(motion.reach-(passive?0:1))>.005 ||
        Math.abs(angle-motion.angle)>.002 || Math.abs(stretch-motion.stretch)>.002;
      return {shoulder,elbow,cuff,wrist,side,mouse:motion.mouse,foreground:!passive};
    });
    // Both cuffs use the final shared mesh, including any pull from the opposite sleeve.
    for (const pose of this.poses) {
      const q=deformTakagiClothPoint(takagiCuffPoint(pose.side),this.clothMotion);
      pose.cuff={x:q.x*size,y:q.y*size};
      // The exposed upper arm continues on the actual deformed sleeve axis.
      const length=Math.hypot(pose.elbow.x-pose.shoulder.x,pose.elbow.y-pose.shoulder.y);
      const dx=pose.cuff.x-pose.shoulder.x,dy=pose.cuff.y-pose.shoulder.y;
      const cuffLength=Math.max(.001,Math.hypot(dx,dy));
      pose.elbow={x:pose.shoulder.x+dx/cuffLength*length,y:pose.shoulder.y+dy/cuffLength*length};
    }
  }

  public drawCharacter(ctx: CanvasRenderingContext2D,img: HTMLImageElement): void {
    this.characterImage = img;
    drawTakagiCloth(ctx,img,this.size,this.clothMotion);
  }
  public drawBodyArms(ctx: CanvasRenderingContext2D): void {
    for(const pose of this.poses)if(!pose.foreground){this.drawForearm(ctx,pose);this.drawCuff(ctx,pose);}
  }
  public drawFront(ctx: CanvasRenderingContext2D): void {
    for(const pose of this.poses)if(pose.foreground){this.drawForearm(ctx,pose);this.drawCuff(ctx,pose);}
  }
  private drawCuff(ctx: CanvasRenderingContext2D,pose: ArmPose): void {
    if (this.characterImage) drawTakagiCuff(ctx,this.characterImage,this.size,this.clothMotion,pose.side);
  }
  private drawForearm(ctx: CanvasRenderingContext2D,pose: ArmPose): void {
    const size=this.size,{cuff,elbow,wrist}=pose;
    const before=lerpPoint(cuff,elbow,.78),after=lerpPoint(elbow,wrist,.18);
    ctx.save();ctx.lineCap='round';ctx.lineJoin='round';
    ctx.beginPath();ctx.moveTo(cuff.x,cuff.y);ctx.lineTo(before.x,before.y);
    ctx.quadraticCurveTo(elbow.x,elbow.y,after.x,after.y);ctx.lineTo(wrist.x,wrist.y);
    ctx.strokeStyle='#8d6256';ctx.lineWidth=size*0.055;ctx.stroke();
    ctx.strokeStyle='#ffe1d4';ctx.lineWidth=size*0.046;ctx.stroke();
    this.drawMitten(ctx,pose);ctx.restore();
  }
  private drawMitten(ctx: CanvasRenderingContext2D,pose: ArmPose): void {
    const size=this.size,{wrist,elbow,side,mouse}=pose,cuff=lerpPoint(wrist,elbow,0.17);
    ctx.beginPath();ctx.moveTo(cuff.x,cuff.y);ctx.lineTo(wrist.x,wrist.y);
    ctx.strokeStyle='#c2a08c';ctx.lineWidth=size*0.063;ctx.stroke();
    ctx.strokeStyle='#fff3e7';ctx.lineWidth=size*0.052;ctx.stroke();
    ctx.save();ctx.translate(wrist.x,wrist.y);ctx.rotate(side*0.08-mouse*0.22);ctx.scale(1.10,1.05);
    ctx.beginPath();ctx.moveTo(-size*0.034,size*0.003);
    ctx.bezierCurveTo(-size*0.034,-size*0.031,size*0.029,-size*0.033,size*0.035,0);
    ctx.quadraticCurveTo(size*0.042,size*0.025,0,size*0.029);
    ctx.quadraticCurveTo(-size*0.039,size*0.025,-size*0.034,size*0.003);
    ctx.fillStyle='#fff5ea';ctx.fill();ctx.strokeStyle='#ab8270';ctx.lineWidth=size*0.004;ctx.stroke();
    ctx.strokeStyle='#d3b8a6';ctx.lineWidth=size*0.003;
    for(const toe of [-1,1]){ctx.beginPath();ctx.moveTo(toe*size*0.012,size*0.015);ctx.lineTo(toe*size*0.012,size*0.024);ctx.stroke()}
    ctx.restore();
  }
}

