type Point = { x: number; y: number };
export type SleeveBone = { angle: number; stretch: number };
export type TakagiClothMotion = [SleeveBone, SleeveBone];
type ClothRegion = { left: number; right: number; top: number; bottom: number };

/** Source-space cuff centre, just inside the illustrated opening. */
export function takagiCuffPoint(side: number): Point { return {x:side*.140,y:.218}; }

/** Repaint the same moving sleeve over the arm root, so skin emerges UNDER its hem. */
export function drawTakagiCuff(ctx: CanvasRenderingContext2D, img: HTMLImageElement,
  size: number, motion: TakagiClothMotion, side: number): void {
  const contour = [
    [.099,.164],[.172,.145],[.197,.192],[.193,.204],
    [.166,.220],[.140,.229],[.109,.230],[.100,.197],
  ].map(([x,y]) => deformTakagiClothPoint({x:side*x,y},motion));
  ctx.save();ctx.beginPath();
  contour.forEach((p,i) => i ? ctx.lineTo(p.x*size,p.y*size) : ctx.moveTo(p.x*size,p.y*size));
  ctx.closePath();ctx.clip();
  drawTakagiCloth(ctx,img,size,motion,{left:side<0?-.20:.095,right:side<0?-.095:.20,top:.14,bottom:.235});
  ctx.restore();
}

function smooth(a: number, b: number, v: number): number {
  const t = Math.max(0, Math.min(1, (v-a)/(b-a)));
  return t*t*(3-2*t);
}

/** The illustrated sleeve rotates with its upper-arm bone; the shirt shares the same mesh. */
export function deformTakagiClothPoint(point: Point, motion: TakagiClothMotion): Point {
  // Integrate small local rotations instead of blending one large displaced patch.
  // Each step preserves the connected cloth around the shoulder and cuff.
  const steps=12;
  const transforms=motion.map((bone,i)=>({
    side:i===0?-1:1,
    c:Math.cos(bone.angle/steps),s:Math.sin(bone.angle/steps),
    scale:Math.pow(bone.stretch,1/steps),
  }));
  let x=point.x,y=point.y;
  for(let step=0;step<steps;step++)for(const bone of transforms){
    const rootX=bone.side*.105,rootY=.065,dx=x-rootX,dy=y-rootY;
    const vertical=smooth(.02,.065,y)*(1-smooth(.235,.40,y));
    const sideGate=smooth(.070,.085,bone.side*x);
    const horizontal=1-smooth(.100,.32,Math.abs(dx));
    const weight=sideGate*horizontal*vertical;
    const tx=rootX+dx*bone.c-dy*bone.scale*bone.s;
    const ty=rootY+dx*bone.s+dy*bone.scale*bone.c;
    x+=(tx-x)*weight;y+=(ty-y)*weight;
  }
  return{x,y};
}

function triangle(ctx: CanvasRenderingContext2D, img: HTMLImageElement, size: number, width: number,
  s0: Point, s1: Point, s2: Point, d0: Point, d1: Point, d2: Point): void {
  const sx1 = s1.x - s0.x, sy1 = s1.y - s0.y, sx2 = s2.x - s0.x, sy2 = s2.y - s0.y;
  const dx1 = d1.x - d0.x, dy1 = d1.y - d0.y, dx2 = d2.x - d0.x, dy2 = d2.y - d0.y;
  const denominator = sx1 * sy2 - sx2 * sy1;
  const a = (dx1 * sy2 - dx2 * sy1) / denominator;
  const b = (dy1 * sy2 - dy2 * sy1) / denominator;
  const c = (dx2 * sx1 - dx1 * sx2) / denominator;
  const d = (dy2 * sx1 - dy1 * sx2) / denominator;
  const e = d0.x - a * s0.x - c * s0.y, f = d0.y - b * s0.x - d * s0.y;
  const cx = (d0.x + d1.x + d2.x) / 3, cy = (d0.y + d1.y + d2.y) / 3;
  const expand = (p: Point) => {
    const length = Math.max(0.01, Math.hypot(p.x - cx, p.y - cy));
    return { x: p.x + (p.x - cx) / length * 0.32, y: p.y + (p.y - cy) / length * 0.32 };
  };
  const p0 = expand(d0), p1 = expand(d1), p2 = expand(d2);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, -width / 2, -size / 2, width, size);
  ctx.restore();
}

export function drawTakagiCloth(ctx: CanvasRenderingContext2D, img: HTMLImageElement,
  size: number, motion: TakagiClothMotion, region?: ClothRegion): void {
  const aspect = img.naturalWidth / img.naturalHeight, width = aspect * size;
  if (!region && motion.every(p => Math.abs(p.angle) < 0.0003 && Math.abs(p.stretch - 1) < 0.0003)) {
    ctx.drawImage(img, -width / 2, -size / 2, width, size);
    return;
  }
  // The head and legs are never deformed. Only the continuous shirt band is meshed.
  const top = 0.02, bottom = 0.43;
  const topV = top + 0.5 + 0.0015, bottomV = bottom + 0.5 - 0.0015;
  if (!region) { ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight * topV,
    -width / 2, -size / 2, width, size * topV);
  ctx.drawImage(img, 0, img.naturalHeight * bottomV, img.naturalWidth, img.naturalHeight * (1 - bottomV),
    -width / 2, size * (bottomV - 0.5), width, size * (1 - bottomV)); }
  const columns = 28, rows = 12;
  const source: Point[][] = [], dest: Point[][] = [];
  for (let row = 0; row <= rows; row++) {
    source[row] = []; dest[row] = [];
    for (let col = 0; col <= columns; col++) {
      const p = { x: -aspect / 2 + aspect * col / columns, y: top + (bottom - top) * row / rows };
      const q = deformTakagiClothPoint(p, motion);
      source[row][col] = { x: p.x * size, y: p.y * size };
      dest[row][col] = { x: q.x * size, y: q.y * size };
    }
  }
  for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
    const s0 = source[row][col], s1 = source[row][col + 1], s2 = source[row + 1][col + 1], s3 = source[row + 1][col];
    if (region && (s1.x < region.left*size || s0.x > region.right*size || s3.y < region.top*size || s0.y > region.bottom*size)) continue;
    const d0 = dest[row][col], d1 = dest[row][col + 1], d2 = dest[row + 1][col + 1], d3 = dest[row + 1][col];
    if ([ [s0,d0], [s1,d1], [s2,d2], [s3,d3] ].every(([s,d]) => Math.abs(s.x-d.x)+Math.abs(s.y-d.y) < 0.001)) {
      const pad = 0.32;
      ctx.drawImage(img, ((s0.x-pad) / width + 0.5) * img.naturalWidth, ((s0.y-pad) / size + 0.5) * img.naturalHeight,
        (s1.x-s0.x+pad*2) / width * img.naturalWidth, (s3.y-s0.y+pad*2) / size * img.naturalHeight,
        s0.x-pad, s0.y-pad, s1.x-s0.x+pad*2, s3.y-s0.y+pad*2);
    } else {
      triangle(ctx,img,size,width,s0,s1,s2,d0,d1,d2);
      triangle(ctx,img,size,width,s0,s2,s3,d0,d2,d3);
    }
  }
}

