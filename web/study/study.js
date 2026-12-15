import { createPlate, draw, sample } from "../guilloche.js";
import { treatments } from "./impressions.js?v=3";
import { IMAGE_SIZE } from "../key-art.js";

// Recreate the twelve digests from the original palette study.
const examples = [0,2,26,9,19,20,8,4,12,10,5,7];
const samples = await Promise.all(examples.map(async n => {
  const text = new TextEncoder().encode('Palm Reader ' + n);
  return sample(new Uint8Array(await crypto.subtle.digest('SHA-256',text)));
}));

const byId = id => document.getElementById(id);
const designs = [...document.querySelectorAll('.design')];
const number = n => String(n+1).padStart(2,'0');
const code = data => Array.from(data.digest.subarray(0,8), b=>b.toString(16).padStart(2,'0')).join('').replace(/(.{8})(?=.)/g,'$1 ');
let current = 0;
let focus = -1;
const plates = designs.map(design => createPlate(design.querySelector('canvas')));
const buttons = samples.map((data,i) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = IMAGE_SIZE;
  canvas.getContext('2d').putImageData(new ImageData(data.pixels,IMAGE_SIZE),0,0);
  const button = document.createElement('button');
  button.title = 'Sample ' + number(i) + ' · ' + code(data);
  button.setAttribute('aria-label',button.title);
  button.append(canvas);
  button.onclick = () => select(i);
  byId('samples').append(button);
  return button;
});

const palms = document.querySelectorAll('.palm');
function stopPreview() {
  for (const palm of palms) palm.getAnimations().forEach(animation => animation.cancel());
}

byId('replay').onclick = () => {
  stopPreview();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const palm of palms) {
    if (reduced) {
      palm.animate([{ opacity:1 }, { opacity:1 }], 1000);
      continue;
    }
    palm.animate([
      { opacity:0 },
      { opacity:1, offset:.16 },
      { opacity:1, offset:.56 },
      { opacity:0 }
    ], {duration:1800, easing:'ease-in-out'});
  }
};

function select(index) {
  stopPreview();
  current = (index + samples.length) % samples.length;
  const data = samples[current];
  byId('counter').textContent = 'Sample ' + number(current) + ' / ' + samples.length;
  byId('code').textContent = code(data);
  buttons.forEach((button,i) => button.setAttribute('aria-pressed',i===current));
  plates.forEach(({master,present},i) => {
    if(focus!==-1 && focus!==i) return;
    draw(master,data,treatments[i]);
    present();
  });
  history.replaceState(null,'','#'+(current+1));
}

function zoom(index) {
  stopPreview();
  const last = focus;
  focus = index;
  byId('designs').classList.toggle('enlarged',index!==-1);
  byId('help').textContent = index===-1 ? 'Select a design to enlarge it.' : 'Select the design again to compare all three.';
  designs.forEach((button,i)=>{
    button.hidden = index!==-1 && i!==index;
    button.setAttribute('aria-expanded',index===i);
    if (index===-1 && last!==i) draw(plates[i].master,samples[current],treatments[i]);
  });
  const target = designs[index===-1 ? last : index];
  if (target && matchMedia('(max-width:630px)').matches) {
    target.scrollIntoView({block:'center'});
  }
}
designs.forEach((design,i) => design.onclick = () => zoom(focus===i ? -1 : i));
byId('previous').onclick = () => select(current-1);
byId('next').onclick = () => select(current+1);
document.addEventListener('keydown', e=>{
  if(e.altKey || e.ctrlKey || e.metaKey) return;
  if(e.key==='ArrowRight') select(current+1);
  if(e.key==='ArrowLeft') select(current-1);
  if(e.key==='Escape' && focus!==-1) zoom(-1);
});
if (new URLSearchParams(location.search).get('view') === 'guilloche') zoom(2);
const initial = Number(location.hash.slice(1));
select(Number.isInteger(initial) && initial>=1 && initial<=samples.length ? initial-1 : 0);
