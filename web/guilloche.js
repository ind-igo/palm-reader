import { fingerprintPixels, IMAGE_SIZE } from "./key-art.js";

const tau = Math.PI * 2;
const { cos, sin, PI, floor, abs, min, max, sqrt } = Math;
const clamp = x => min(1, max(0, x));
const mix = (a, b, t) => a + (b - a) * t;

export function sample(digest) {
  const pixels = fingerprintPixels(digest);
  const size = IMAGE_SIZE;
  const levels = Array.from({length: size * size}, (_, i) =>
    .25 * pixels[4*i] + .65 * pixels[4*i+1] + .10 * pixels[4*i+2]);
  const sorted = levels.slice().sort((a, b) => a - b);
  const black = sorted[16], range = max(1, sorted.at(-17) - black);
  const raw = levels.map(x => clamp((x - black) / range));
  const at = (x,y) => raw[min(size-1,max(0,y))*size + min(size-1,max(0,x))];
  const gray = raw.map((v,i) => {
    const x = i%size, y = floor(i/size);
    return (4*v + at(x-1,y) + at(x+1,y) + at(x,y+1) + at(x,y-1))/8;
  });

  // Concentric mapping fits all four corners of the square into the dial.
  function field(x, y) {
    const radius = min(1, sqrt(x*x + y*y));
    const angle = Math.atan2(y, x) * 4 / PI;
    const side = Math.round(angle / 2);
    const arc = angle - side * 2;
    const u = [1, -arc, -1, arc][(side+4)%4];
    const v = [arc, 1, -arc, -1][(side+4)%4];
    const px = (size-1) * (1 + u * radius) / 2;
    const py = (size-1) * (1 + v * radius) / 2;
    const col = min(floor(px), size-2), row = min(floor(py), size-2);
    const i = row * size + col;
    return mix(mix(gray[i], gray[i+1], px-col), mix(gray[i+size], gray[i+size+1], px-col), py-row);
  }
  return {digest, pixels, field};
}

export function circle(ctx, r, color, width = .8) {
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, tau);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function dial(ctx) {
  ctx.strokeStyle = '#b18b54';
  ctx.lineWidth = .8;
  for (let i = 0; i < 72; i++) {
    ctx.beginPath();
    ctx.moveTo(214, 0);
    ctx.lineTo(i % 6 ? 217 : 225, 0);
    ctx.stroke();
    ctx.rotate(tau/72);
  }
  circle(ctx, 209, '#c6a064', 1);
  ctx.setLineDash([1, 5]);
  circle(ctx, 203.5, '#b6935d', 5);
  ctx.setLineDash([]);
  circle(ctx, 197, '#bc955d');
  circle(ctx, 190, '#78503a');
  for (let i=0;i<4;i++) {
    ctx.rotate(PI/2);
    ctx.fillStyle = '#ffdf9e';
    ctx.fill(new Path2D('M209 -10Q210 -1 224 0Q210 1 209 10Q208 1 194 0Q208 -1 209 -10'));
  }
}

// Ground, main ink, highlight, counter-wound ink. The brass dial stays fixed.
const inks = [
  ['#340e20', '#ff4778', '#ffced0', '#ffa561'],
  ['#072a28', '#39dfa4', '#cdffda', '#e8c16a'],
  ['#25143c', '#b277ff', '#f4d6ff', '#ff79ba'],
  ['#341708', '#ff952f', '#fff3ae', '#ed6345'],
  ['#0c1d3d', '#5595ff', '#c5eeff', '#60e0ee'],
  ['#20270f', '#b9d953', '#fffabe', '#efa550'],
  ['#371112', '#ff6758', '#ffe4ae', '#fb83be'],
  ['#082635', '#29d7e1', '#bbfff1', '#ffaf69'],
  ['#211634', '#cf9fff', '#fff1fd', '#79bfff'],
  ['#310e28', '#fd72b8', '#ffdda5', '#ff874a'],
  ['#15173d', '#807dff', '#c6dcff', '#ff9fad'],
  ['#08251e', '#5fd784', '#eefdb0', '#52dedb'],
];

export function paletteFor(digest) {
  return inks[digest[0] % 6 + 6 * (digest[1] & 1)];
}

export function guilloche(ctx, {field,digest}) {
  const [ground, ink, light, accent] = paletteFor(digest);
  const wash = ctx.createRadialGradient(0, 0, 25, 0, 0, 187);
  wash.addColorStop(0, ground);
  wash.addColorStop(1, '#100811');
  ctx.fillStyle = wash;
  ctx.fillRect(-187, -187, 374, 374);

  // Move the glint across the linework with the key, even within a palette.
  const angle = digest[24] / 256 * tau;
  const x = 150 * cos(angle), y = 150 * sin(angle);
  const ribbonInk = ctx.createLinearGradient(-x, -y, x, y);
  ribbonInk.addColorStop(0, ink);
  ribbonInk.addColorStop(.25 + .5 * digest[25] / 255, light);
  ribbonInk.addColorStop(1, ink);

  const order = 5 + digest[9]%9;
  const phase = digest[6]/255*tau;
  // Smooth each circular reading before bending the pen path. This gives
  // distinct silhouettes without magnifying the source pixels into kinks.
  function waveform(radius) {
    const values = Array.from({length: 128}, (_,i) => {
      const a = tau*i/128;
      return field(radius*cos(a),radius*sin(a)) - .5;
    });
    const smooth = values.map((_, i) => {
      let sum = 0;
      for(let j=-6;j<=6;j++) sum += values[(i+j+128)%128]*(7-abs(j));
      return sum/49;
    });
    return angle => {
      const i = angle*128/tau;
      return mix(smooth[floor(i)%128], smooth[(floor(i)+1)%128], i%1);
    };
  }
  const outerWave=waveform(.9), middleWave=waveform(.63), innerWave=waveform(.33);
  // Each pass moves a family of pen strokes across the same undulating band.
  function band(count, color, width, curve) {
    ctx.lineWidth=width;
    ctx.strokeStyle=color;
    const steps=order*90;
    for(let i=0;i<count;i++) {
      const f=i/(count-1);
      ctx.beginPath();
      for(let j=0;j<=steps;j++) {
        const a=j*tau/steps;
        const [r, twist=0] = curve(a,f);
        ctx.lineTo(r*cos(a+twist), r*sin(a+twist));
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
  const depth = 16 + digest[15]/255*22;
  const inner = 4 + digest[7]%7;
  const rim = order * (1 + digest[22]%3);
  const twist = .28 + digest[18]/255*.68;
  const offset = (digest[28]%4)*PI/2;
  const scale = 88 + digest[27]/255*38;
  const ribbon = 8 + digest[19]/255*14;
  band(16, ink, .72, (a,f) => [
    163 + 9*cos(rim*a+f*tau)+7*cos(order*a+offset)+outerWave(a)*12
  ]);
  for(const sign of [1,-1]) {
    band(14, sign>0 ? ribbonInk : accent, .8, (a,f) => [
      scale+(depth+6*f)*cos(order*a+offset)+ribbon*(f-.5)+middleWave(a)*23,
      sign * (.08 + twist*f)*PI/order
    ]);
  }
  band(15, ink, .74, (a,f) => [
    .53*scale + 17*cos(inner*a+phase+tau*f) + 14*cos(inner*a+phase) + innerWave(a)*15
  ]);
  band(10, light, .85, (a,f) => [
    15+f*13+8*cos(order*a+phase+f*2)
  ]);
  circle(ctx, 5, '#f7d089',1.4);
}

export function draw(canvas, data, treatment = guilloche) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.save();
  ctx.translate(canvas.width/2,canvas.height/2);
  ctx.scale(canvas.width/476,canvas.height/476);
  dial(ctx);
  ctx.beginPath();
  ctx.arc(0,0,187,0,tau);
  ctx.clip();
  ctx.fillStyle = '#210811';
  ctx.fillRect(-190,-190,380,380);
  treatment(ctx,data);
  ctx.restore();
}

// Downsample the master with a high-quality filter. Direct CSS scaling can
// alias the fine hatching badly, especially on low-density displays.
export function createPlate(canvas) {
  const master = document.createElement('canvas');
  master.width = master.height = 1140;
  const present = () => {
    const size = Math.round(canvas.clientWidth * devicePixelRatio);
    if (!size) return;
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(master,0,0,size,size);
  };
  new ResizeObserver(present).observe(canvas);
  return {master,present};
}
