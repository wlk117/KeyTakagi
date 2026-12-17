type Point = {x: number; y: number};

/** A tapered long-haired tail; the very tip still lands on the native typing target. */
export function drawTakagiFluffyTail(ctx: CanvasRenderingContext2D, size: number,
  start: Point, control1: Point, control2: Point, end: Point): void {
  const sample = (t: number) => {
    const u=1-t;
    const x=u*u*u*start.x+3*u*u*t*control1.x+3*u*t*t*control2.x+t*t*t*end.x;
    const y=u*u*u*start.y+3*u*u*t*control1.y+3*u*t*t*control2.y+t*t*t*end.y;
    const dx=3*u*u*(control1.x-start.x)+6*u*t*(control2.x-control1.x)+3*t*t*(end.x-control2.x);
    const dy=3*u*u*(control1.y-start.y)+6*u*t*(control2.y-control1.y)+3*t*t*(end.y-control2.y);
    const length=Math.max(.001,Math.hypot(dx,dy));
    const radius=size*(.017+.035*Math.pow(Math.sin(Math.PI*t),.8))*(1-Math.exp(-(1-t)*27));
    return {x,y,tx:dx/length,ty:dy/length,radius};
  };
  const edge = (t: number, side: number, fluff=1, sweep=0): Point => {
    const p=sample(t);
    return {x:p.x-p.ty*p.radius*side*fluff-p.tx*sweep*size,
      y:p.y+p.tx*p.radius*side*fluff-p.ty*sweep*size};
  };
  const line=(p: Point) => ctx.lineTo(p.x,p.y);
  const contour = (side: number, reverse=false) => {
    const locks=16;
    for(let j=0;j<locks;j++){
      const i=reverse?locks-1-j:j;
      // Broad, swept locks give a soft outline without a regular sawtooth edge.
      const points=[edge(i/locks,side),edge((i+.54)/locks,side,1.08,.004),edge((i+.72)/locks,side,.96)];
      if(reverse)points.reverse();
      for(const p of points)line(p);
    }
  };
  ctx.save();ctx.lineJoin='round';ctx.lineCap='round';
  ctx.beginPath();const root=edge(0,1);ctx.moveTo(root.x,root.y);
  contour(1);line(end);contour(-1,true);line(edge(0,-1));ctx.closePath();
  const fur=ctx.createLinearGradient(start.x-size*.03,start.y,end.x+size*.05,end.y);
  fur.addColorStop(0,'#9d694e');fur.addColorStop(.48,'#c28d65');fur.addColorStop(1,'#b77d58');
  ctx.fillStyle=fur;ctx.fill();ctx.strokeStyle='#80583f';ctx.lineWidth=size*.0045;ctx.stroke();
  ctx.clip();

  // The cream brush tip shares the furry outline, including its tapered end.
  ctx.beginPath();const first=edge(.75,1);ctx.moveTo(first.x,first.y);
  for(let t=.76;t<1;t+=.012)line(edge(t,1,1.15));
  line(end);
  for(let t=.99;t>.75;t-=.012)line(edge(t,-1,1.15));
  for(let i=0;i<=8;i++)line(edge(.75+(i%2?.025:-.012),-1+i/4,1.06));
  ctx.closePath();ctx.fillStyle='#f5e5ce';ctx.fill();

  // A few long strands follow the bend instead of moving independently of it.
  ctx.lineWidth=size*.0026;
  for(const [t,side] of [[.16,1],[.31,-1],[.46,1],[.59,-1],[.82,1],[.87,-1]]){
    const a=edge(t,side,.54),b=edge(t+.055,side,.80),c=edge(Math.min(.98,t+.11),side,.64);
    ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.quadraticCurveTo(b.x,b.y,c.x,c.y);
    ctx.strokeStyle=t>.75?'#d7bb98':'#a57251';ctx.stroke();
  }
  ctx.restore();
}
