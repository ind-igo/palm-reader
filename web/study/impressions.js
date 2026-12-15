import { circle, guilloche } from "../guilloche.js";

const tau = Math.PI * 2;
const { cos, sin, PI, floor, min, sqrt } = Math;

function engraving(ctx, {field, digest}) {
  // A copperplate wash beneath crossed cuts, stipple and fine contour lines.
  const R = 187;
  const size = 150;
  const step = 2*R/size;
  const rows = Array.from({length:size+1}, (_, j) =>
    Array.from({length:size+1}, (_, i) => field(i*2/size-1, j*2/size-1)));
  ctx.save();
  ctx.translate(-R, -R);
  for (let j=0; j<size; j++) {
    for (let i=0; i<size; i++) {
      const value = rows[j][i];
      ctx.fillStyle = 'rgba(232,155,82,' + (.04 + .26 * value) + ')';
      ctx.fillRect(i*step, j*step, step+.1, step+.1);
    }
  }
  ctx.restore();
  const slant = (30 + digest[12]%24) * PI/180;
  for (const sign of [-1, 1]) {
    ctx.save();
    ctx.rotate(slant * sign);
    const c = cos(slant), s = sin(slant) * sign;
    const pitch = sign === 1 ? 4.6 : 5;
    for (let y=-R; y<=R; y+=pitch) {
      const edge = sqrt(R*R - y*y);
      for (let x=-edge; x<edge; x+=2) {
        const z = field((x*c-y*s)/R, (x*s+y*c)/R);
        if (sign === 1) {
          ctx.fillStyle = '#efcb8e';
          ctx.fillRect(x, y, 2.1, .12+2.72*z*z);
        } else if (z > .54) {
          ctx.fillStyle = '#ffdf9d';
          ctx.fillRect(x, y, 2.1, (z-.54)*2.4);
        } else if (z > .09 && floor(x)%6 === 0) {
          ctx.fillStyle = '#e6b477';
          ctx.fillRect(x, y, 1, 1);
        }
      }
    }
    ctx.restore();
  }
  // Marching squares traces the boundaries between tones on the plate.
  ctx.save();
  ctx.translate(-R, -R);
  for (let n=1;n<11;n++) {
    const level = n/11;
    const path = new Path2D();
    for (let j=0; j<size; j++) {
      for (let i=0; i<size; i++) {
        const a=rows[j][i], b=rows[j][i+1], c=rows[j+1][i+1], d=rows[j+1][i];
        const at = (u,v) => (level-u)/(v-u);
        const edge = [];
        if ((a<level)!==(b<level)) edge.push([at(a,b),0]);
        if ((b<level)!==(c<level)) edge.push([1,at(b,c)]);
        if ((d<level)!==(c<level)) edge.push([at(d,c),1]);
        if ((a<level)!==(d<level)) edge.push([0,at(a,d)]);
        for(let k=0;k<edge.length;k+=2) {
          path.moveTo((i+edge[k][0])*step,(j+edge[k][1])*step);
          path.lineTo((i+edge[k+1][0])*step,(j+edge[k+1][1])*step);
        }
      }
    }
    ctx.lineWidth = n % 3 === 0 ? 2.3 : 1.4;
    ctx.strokeStyle = '#49181b';
    ctx.stroke(path);
    ctx.lineWidth = n % 3 === 0 ? 1.25 : .65;
    ctx.strokeStyle = '#ffdfa2';
    ctx.stroke(path);
  }
  ctx.restore();
}

const glassColors = [
  ['#360d22','#73122b','#b92738','#e96a45','#f5bc72','#ffedd0'],
  ['#08212a','#084645','#127665','#56b89b','#b5dfb2','#ffe3a3'],
  ['#200e33','#462452','#75407c','#bc719c','#ecada4','#ffeace'],
  ['#381314','#762718','#b8571d','#ee9928','#ffce65','#fff5ce'],
  ['#0d1637','#1b346a','#285c9a','#559fc8','#aad9dd','#f7ebbf'],
  ['#132429','#304c32','#78943d','#b8b951','#e8c36b','#fff1b8'],
];

function glass(ctx, {field, digest}) {
  // Rosette of curved panes. Angles and ring spacing change with the sample.
  const palette = glassColors[digest[0]%6];
  const petals = 6 + 2*(digest[4]%4);
  const unit = tau/petals;
  const rings = [0, 24+digest[9]%12, 57+digest[7]%16, 96+digest[8]%12, 137+digest[10]%10, 166, 189];
  const point = (r, a) => [r*cos(a), r*sin(a)];
  function pane(path, r, a, band, part) {
    const [x,y] = point(r,a);
    const v = field(x/189,y/189);
    const tone = min(5, floor(5.99*v));
    const accent = part === 2 && band === 4 || band === 5 && part === 1;
    const color = accent ? glassColors[3][2+tone%3] : palette[part===0 ? 5-tone : tone];
    ctx.fillStyle = color;
    ctx.fill(path);
    const shine = ctx.createLinearGradient(x-12,y-22,x+16,y+20);
    shine.addColorStop(0,'#fff5cb50');
    shine.addColorStop(.29,'#ffde9105');
    shine.addColorStop(.8,'#15061775');
    shine.addColorStop(1,'#09050f25');
    ctx.fillStyle = shine;
    ctx.fill(path);
    ctx.strokeStyle = '#210c16';
    ctx.lineWidth = 3.8;
    ctx.stroke(path);
    ctx.strokeStyle = '#e4af65';
    ctx.lineWidth = .8;
    ctx.stroke(path);
  }
  ctx.save();
  ctx.lineJoin = 'round';
  for (let k=0;k<petals;k++) {
    const a = k*unit - PI/2;
    for (let b=0;b<rings.length-1;b++) {
      const inner=rings[b], outer=rings[b+1], mid=(outer+inner)/2;
      const half=unit/2;
      const step = b%2===0 ? a : a+half;
      const P = (r,t) => point(r,step+t*half);
      const blade = new Path2D();
      blade.moveTo(...P(inner, 0));
      blade.quadraticCurveTo(...P(mid,-1), ...P(outer,0));
      blade.quadraticCurveTo(...P(mid,1), ...P(inner,0));
      pane(blade,mid,step,b,0);
      for (const sign of [-1,1]) {
        const flank = new Path2D();
        flank.moveTo(...P(inner,0));
        flank.quadraticCurveTo(...P(mid,sign), ...P(outer,0));
        flank.arc(0,0,outer,step,step+sign*half,sign<0);
        flank.lineTo(...P(inner,sign));
        if(inner) flank.arc(0,0,inner,step+sign*half,step,sign>0);
        flank.closePath();
        pane(flank,mid,step+sign*half*.8,b, b===0 || b===5 ? 1 : 2);
      }
    }
  }
  for (const r of rings.slice(1,-1)) circle(ctx,r,'#e9c17b',1.1);
  ctx.restore();
}

export const treatments = [engraving, glass, guilloche];
