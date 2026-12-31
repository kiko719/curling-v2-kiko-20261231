// Obsidian Crater Curling — a complete curling game on a volcanic glass sheet.
// Ember (you, orange) vs Glacier (AI skip, cyan). 6 ends, 4 stones each per
// end, real curling scoring (only the closest team scores), hammer passes to
// the team that did not score, extra end if tied. No network, no libraries:
// canvas 2D + WebAudio synth only.
//
// Measured physics (pixels, seconds):
//   friction deceleration 148 px/s^2, sweeping cuts it to 82 (x0.55)
//   curl acceleration = handle * 3400 / (speed + 90), capped at 34 px/s^2,
//   so the stone bends hardest as it slows — sweeping also halves curl (x0.45)
//   stone collisions are elastic (restitution 0.94, equal mass)
//   a stone that stops short of the hog line without touching a stone in
//   play is removed, as in real curling.

const W = 1280, H = 720;
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const statusEl = document.getElementById('status');

const SHEET = { x: 308, y: 34, w: 956, h: 652 };
const HACK = { x: 398, y: 360 };
const HOUSE = { x: 1046, y: 360, r: 168 };
const HOG_X = 706;
const BACK_X = 1226;
const STONE_R = 17;
const FRICTION = 148, SWEEP_FRICTION = 82;
const ENDS = 6, STONES_PER_END = 4;

const TEAMS = [
  { name: 'EMBER', you: true, main: '#ff7a1a', dark: '#9a3412', light: '#ffd9ae', glow: 'rgba(255,122,26,.55)' },
  { name: 'GLACIER', you: false, main: '#22d3ee', dark: '#155e75', light: '#cffafe', glow: 'rgba(34,211,238,.55)' },
];

// Deterministic RNG so screenshot scenes and sheet texture are stable.
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry(20261231);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------- state ----------
let state; // 'title' | 'aim' | 'charge' | 'moving' | 'ai' | 'endbanner' | 'gameover'
let stones = [];        // {x,y,vx,vy,team,handle,spin,moving,touched,dead}
let trail = [];         // brush trail {x,y,dx,dy,age}
let particles = [];
let end = 1, score = [0, 0], hammer = 1, thrown = [0, 0], turnTeam = 0;
let aimAngle = 0, handle = 1, power = 0, powerDir = 1;
let sweeping = false, paused = false, muted = false;
let ticker = 'Welcome to the crater. Ember throws first — Glacier holds hammer.';
let banner = null, aiTimer = 0, aiPlan = null, endTimer = 0, shake = 0;
let lastShotInfo = '';
let shotScene = new URLSearchParams(location.search).get('shot');

function resetMatch() {
  end = 1; score = [0, 0]; hammer = 1;
  startEnd();
  state = 'title';
  ticker = 'Six ends on black glass. Ember vs Glacier — closest stone scores.';
}
function startEnd() {
  stones = []; trail = []; particles = [];
  thrown = [0, 0];
  turnTeam = 1 - hammer; // non-hammer throws first, hammer throws last
  aimAngle = 0; handle = 1; power = 0;
  state = turnTeam === 0 ? 'aim' : 'ai';
  aiTimer = 1.1; aiPlan = null;
  announce();
}
function announce() {
  const t = TEAMS[turnTeam];
  statusEl.textContent = `End ${end} of ${ENDS}. Score Ember ${score[0]}, Glacier ${score[1]}. ` +
    `${TEAMS[hammer].name} has hammer. ${t.name} to throw stone ${thrown[turnTeam] + 1} of ${STONES_PER_END}.`;
}

// ---------- sound (WebAudio synth, created on first input) ----------
let audio = null;
function ensureAudio() {
  if (!audio && !muted) {
    try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { audio = null; }
  }
  if (audio && audio.state === 'suspended') audio.resume();
}
function tone(freq, dur, type = 'sine', gain = 0.12, slide = 0) {
  if (!audio || muted) return;
  const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(audio.destination); o.start(t); o.stop(t + dur);
}
function noiseBurst(dur, gain, freq) {
  if (!audio || muted) return;
  const n = Math.floor(audio.sampleRate * dur);
  const buf = audio.createBuffer(1, n, audio.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
  const src = audio.createBufferSource(); src.buffer = buf;
  const f = audio.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq;
  const g = audio.createGain(); g.gain.value = gain;
  src.connect(f).connect(g).connect(audio.destination); src.start();
}
const sfx = {
  throwStone: () => noiseBurst(0.5, 0.10, 500),
  click: (v) => { tone(1900, 0.07, 'triangle', clamp(v / 900, 0.03, 0.22)); noiseBurst(0.05, 0.08, 3200); },
  sweep: () => noiseBurst(0.16, 0.05, 1400),
  score: () => { tone(523, 0.18, 'sine', 0.12); setTimeout(() => tone(784, 0.28, 'sine', 0.12), 130); },
  bad: () => tone(196, 0.3, 'sawtooth', 0.05, -70),
};

// ---------- physics ----------
function curlAccel(speed, h, sweep) {
  const a = Math.min(34, 3400 / (speed + 90));
  return h * a * (sweep ? 0.45 : 1);
}
function stepStone(s, dt, sweep) {
  const speed = Math.hypot(s.vx, s.vy);
  if (speed <= 0) return;
  const ux = s.vx / speed, uy = s.vy / speed;
  // Curl acts perpendicular to travel; sign set by handle (Q/E).
  const ca = curlAccel(speed, s.handle, sweep);
  s.vx += -uy * ca * dt;
  s.vy += ux * ca * dt;
  const fric = sweep ? SWEEP_FRICTION : FRICTION;
  const ns = Math.max(0, Math.hypot(s.vx, s.vy) - fric * dt);
  if (ns <= 4) { s.vx = 0; s.vy = 0; s.moving = false; return; }
  const k = ns / Math.hypot(s.vx, s.vy);
  s.vx *= k; s.vy *= k;
  s.x += s.vx * dt; s.y += s.vy * dt;
  s.spin += s.handle * dt * (0.6 + 30 / (speed + 40));
}
function collide() {
  for (let i = 0; i < stones.length; i++) {
    for (let j = i + 1; j < stones.length; j++) {
      const a = stones[i], b = stones[j];
      if (a.dead || b.dead) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy), min = STONE_R * 2;
      if (d === 0 || d >= min) continue;
      const nx = dx / d, ny = dy / d, overlap = (min - d) / 2;
      a.x -= nx * overlap; a.y -= ny * overlap;
      b.x += nx * overlap; b.y += ny * overlap;
      const p = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
      if (p <= 0) continue;
      const rest = 0.94, impulse = p * (1 + rest) / 2;
      a.vx -= impulse * nx; a.vy -= impulse * ny;
      b.vx += impulse * nx; b.vy += impulse * ny;
      a.touched = b.touched = true;
      a.moving = Math.hypot(a.vx, a.vy) > 4;
      b.moving = Math.hypot(b.vx, b.vy) > 4;
      if (p > 60) { sfx.click(p); shake = Math.min(5, p / 130); spawnSparks((a.x + b.x) / 2, (a.y + b.y) / 2, 8); }
    }
  }
}
function spawnSparks(x, y, n) {
  for (let i = 0; i < n; i++) {
    const a = rng() * Math.PI * 2, v = 40 + rng() * 130;
    particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 30, age: 0, life: 0.4 + rng() * 0.4 });
  }
}
function settleStones() {
  let removed = [];
  for (const s of stones) {
    if (s.dead) continue;
    const outSide = s.y < SHEET.y + 6 || s.y > SHEET.y + SHEET.h - 6;
    const outBack = s.x - STONE_R > BACK_X;
    const shortOfHog = s.x + STONE_R < HOG_X && !s.touched && s.thrownStone;
    if (outSide || outBack || shortOfHog) {
      s.dead = true;
      removed.push(shortOfHog ? 'hog-line violation — stone removed'
        : outBack ? 'through the house and out the back' : 'off the side of the sheet');
    }
  }
  stones = stones.filter(s => !s.dead);
  return removed;
}

// ---------- scoring: only the closest team scores ----------
function houseStones() {
  return stones
    .map(s => ({ s, d: dist(s, HOUSE) }))
    .filter(o => o.d <= HOUSE.r + STONE_R)
    .sort((a, b) => a.d - b.d);
}
function scoreEnd() {
  const hs = houseStones();
  if (!hs.length) return { team: -1, points: 0 };
  const best = hs[0].s.team;
  const oppBest = hs.find(o => o.s.team !== best);
  const limit = oppBest ? oppBest.d : Infinity;
  return { team: best, points: hs.filter(o => o.s.team === best && o.d < limit).length };
}
function provisional() {
  const r = scoreEnd();
  return r.team < 0 ? 'house empty' : `${TEAMS[r.team].name} counting ${r.points}`;
}

// ---------- throwing ----------
function throwStone(team, angle, pow, h) {
  const speed = 190 + 610 * pow;
  const s = {
    x: HACK.x, y: HACK.y,
    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
    team, handle: h, spin: 0, moving: true, touched: false, dead: false, thrownStone: true,
  };
  stones.push(s);
  thrown[team]++;
  state = 'moving';
  sfx.throwStone();
  return s;
}
function afterStonesStop() {
  const removed = settleStones();
  if (removed.length) { ticker = removed[0][0].toUpperCase() + removed[0].slice(1) + '.'; sfx.bad(); }
  if (thrown[0] >= STONES_PER_END && thrown[1] >= STONES_PER_END) { finishEnd(); return; }
  turnTeam = 1 - turnTeam;
  aimAngle = 0; power = 0;
  if (turnTeam === 0) { state = 'aim'; ticker = `Your stone ${thrown[0] + 1} — ${provisional()}. Aim, Q/E handle, hold to charge.`; }
  else { state = 'ai'; aiTimer = 1.0; aiPlan = null; ticker = `Glacier skip is reading the house… ${provisional()}.`; }
  announce();
}
function finishEnd() {
  const r = scoreEnd();
  if (r.team >= 0) { score[r.team] += r.points; hammer = 1 - r.team; }
  // Blank end: hammer stays where it is.
  const last = end >= ENDS;
  if (last && score[0] !== score[1]) {
    state = 'gameover';
    banner = { title: score[0] > score[1] ? 'EMBER WINS THE CRATER' : 'GLACIER WINS THE CRATER',
               sub: `Final ${score[0]} — ${score[1]} after ${end} ends · press R to play again` };
    ticker = banner.title + '.';
    sfx.score();
  } else {
    state = 'endbanner'; endTimer = 3.2;
    banner = {
      title: r.team < 0 ? `END ${end} BLANKED` : `${TEAMS[r.team].name} SCORES ${r.points}`,
      sub: last ? `Tied ${score[0]} — ${score[1]} · extra end! Hammer: ${TEAMS[hammer].name}`
                : `Score Ember ${score[0]} — ${score[1]} Glacier · hammer to ${TEAMS[hammer].name}`,
    };
    ticker = banner.title + ' — ' + banner.sub;
    if (r.team === 0) sfx.score(); else if (r.team === 1) sfx.bad();
  }
  announce();
}

// ---------- AI skip: draw / guard / takeout / freeze, human error ----------
function planAI() {
  const hs = houseStones();
  const mine = hs.filter(o => o.s.team === 1), theirs = hs.filter(o => o.s.team === 0);
  const lastStone = thrown[1] === STONES_PER_END - 1;
  let kind, target, pow;
  if (theirs.length && (!mine.length || theirs[0].d < mine[0].d) && (lastStone || rng() < 0.75)) {
    kind = 'takeout'; target = theirs[0].s; pow = 0.80 + rng() * 0.08;
  } else if (mine.length && mine[0].d < 60 && thrown[1] < 2 && rng() < 0.6) {
    kind = 'guard'; target = { x: HOG_X + 70 + rng() * 40, y: HOUSE.y + (mine[0].s.y - HOUSE.y) * 0.7 }; pow = 0.30;
  } else if (mine.length && rng() < 0.35) {
    kind = 'freeze'; target = { x: mine[0].s.x - STONE_R * 2 - 4, y: mine[0].s.y }; pow = 0.44;
  } else {
    kind = 'draw';
    const side = rng() < 0.5 ? -1 : 1;
    target = { x: HOUSE.x + (rng() * 50 - 10), y: HOUSE.y + side * (26 + rng() * 44) };
    pow = 0.43;
  }
  // Aim off-line so curl brings it back; add human error.
  const h = target.y >= HOUSE.y ? -1 : 1;
  const baseAngle = Math.atan2(target.y - HACK.y, target.x - HACK.x);
  const angle = baseAngle - h * 0.055 + (rng() - 0.5) * 0.016;
  const p = clamp(pow + (rng() - 0.5) * 0.035, 0.12, 0.97);
  return { kind, angle, power: p, handle: h };
}

// ---------- update ----------
let sweepSfxT = 0;
function update(dt) {
  if (paused) return;
  shake = Math.max(0, shake - dt * 14);
  for (const p of particles) { p.age += dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 160 * dt; }
  particles = particles.filter(p => p.age < p.life);
  for (const t of trail) t.age += dt;
  trail = trail.filter(t => t.age < 6);

  if (state === 'charge') {
    power += powerDir * dt * 0.85;
    if (power >= 1) { power = 1; powerDir = -1; }
    if (power <= 0) { power = 0; powerDir = 1; }
  }
  if (state === 'ai') {
    aiTimer -= dt;
    if (!aiPlan) aiPlan = planAI();
    if (aiTimer <= 0) {
      lastShotInfo = `Glacier calls ${aiPlan.kind.toUpperCase()}`;
      ticker = lastShotInfo + ' — watch the curl bend late.';
      throwStone(1, aiPlan.angle, aiPlan.power, aiPlan.handle);
      aiPlan = null;
    }
  }
  if (state === 'moving') {
    const active = stones[stones.length - 1];
    const playerSweep = active && active.team === 0 && sweeping;
    const aiSweep = active && active.team === 1 && active.moving &&
      Math.hypot(active.vx, active.vy) < 300 && active.x < HOUSE.x - 120;
    const sweepNow = !!(playerSweep || aiSweep);
    // Sub-step for stable collisions at takeout speed.
    const steps = 4, sdt = dt / steps;
    for (let k = 0; k < steps; k++) {
      for (const s of stones) if (s.moving) stepStone(s, sdt, sweepNow && s === active);
      collide();
    }
    if (sweepNow && active.moving) {
      const sp = Math.hypot(active.vx, active.vy) || 1;
      const lastT = trail[trail.length - 1];
      if (!lastT || Math.hypot(active.x - lastT.x, active.y - lastT.y) > 15) trail.push({ x: active.x + (active.vx / sp) * 26, y: active.y + (active.vy / sp) * 26,
                   dx: -active.vy / sp, dy: active.vx / sp, age: 0 });
      sweepSfxT -= dt;
      if (sweepSfxT <= 0) { sfx.sweep(); sweepSfxT = 0.22; }
    }
    if (!stones.some(s => s.moving)) afterStonesStop();
  }
  if (state === 'endbanner') {
    endTimer -= dt;
    if (endTimer <= 0) { end++; banner = null; startEnd(); }
  }
}

// ---------- aim preview: same physics, ghost stone ----------
function previewPath() {
  const speed = 190 + 610 * Math.max(power, 0.41);
  const ghost = { x: HACK.x, y: HACK.y, vx: Math.cos(aimAngle) * speed,
                  vy: Math.sin(aimAngle) * speed, handle, spin: 0, moving: true };
  const pts = [];
  for (let i = 0; i < 220 && ghost.moving; i++) {
    stepStone(ghost, 1 / 30, false);
    if (i % 3 === 0) pts.push({ x: ghost.x, y: ghost.y });
    if (stones.some(s => dist(s, ghost) < STONE_R * 2)) { pts.push({ x: ghost.x, y: ghost.y, hit: true }); break; }
    if (ghost.x > BACK_X || ghost.y < SHEET.y || ghost.y > SHEET.y + SHEET.h) break;
  }
  return pts;
}

// ---------- drawing ----------
const speckle = [];
{ const r = mulberry(77); for (let i = 0; i < 900; i++) speckle.push({ x: SHEET.x + r() * SHEET.w, y: SHEET.y + r() * SHEET.h, s: r() * 1.8 + 0.4, a: 0.04 + r() * 0.10 }); }
const cracks = [];
{ const r = mulberry(99);
  for (let i = 0; i < 15; i++) {
    let x = r() * W, y = r() < 0.5 ? r() * 30 : H - r() * 30;
    if (i % 3 === 0) { x = r() < 0.5 ? r() * 26 : W - r() * 26; y = r() * H; }
    const pts = [{ x, y }];
    for (let k = 0; k < 6; k++) { x += (r() - 0.5) * 90; y += (r() - 0.5) * 46; pts.push({ x, y }); }
    cracks.push(pts);
  } }
const embers = [];
{ const r = mulberry(7); for (let i = 0; i < 46; i++) embers.push({ x: r() * W, y: r() * H, s: 1 + r() * 2.4, p: r() * 6.28 }); }

function rr(x, y, w, h, rad) {
  ctx.beginPath();
  ctx.moveTo(x + rad, y); ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad); ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad); ctx.closePath();
}
function text(str, x, y, size, color, align = 'left', weight = 700) {
  ctx.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'middle';
  ctx.fillText(str, x, y);
}

let frame = 0;
function draw() {
  frame++;
  ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
  if (shake > 0) ctx.translate((rng() - 0.5) * shake, (rng() - 0.5) * shake);
  // crater backdrop
  const bg = ctx.createRadialGradient(760, 360, 120, 640, 360, 900);
  bg.addColorStop(0, '#241016'); bg.addColorStop(0.55, '#120a12'); bg.addColorStop(1, '#060409');
  ctx.fillStyle = bg; ctx.fillRect(-10, -10, W + 20, H + 20);
  // glowing lava cracks at the rim
  for (const pts of cracks) {
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = 'rgba(255,84,0,.20)'; ctx.lineWidth = 5; ctx.stroke();
    ctx.strokeStyle = 'rgba(255,166,0,.75)'; ctx.lineWidth = 1.6; ctx.stroke();
  }
  for (const e of embers) {
    const y = (e.y - frame * 0.35) % H;
    ctx.fillStyle = `rgba(255,${140 + Math.floor(60 * Math.sin(frame / 18 + e.p))},40,.55)`;
    ctx.beginPath(); ctx.arc(e.x + Math.sin(frame / 40 + e.p) * 8, y < 0 ? y + H : y, e.s, 0, 6.29); ctx.fill();
  }
  drawSheet();
  drawTrail();
  if ((state === 'aim' || state === 'charge') && turnTeam === 0) drawAim();
  for (const s of stones) drawStone(s);
  if (state === 'moving') drawBroom();
  for (const p of particles) {
    ctx.fillStyle = `rgba(255,190,90,${1 - p.age / p.life})`;
    ctx.fillRect(p.x - 2, p.y - 2, 4, 4);
  }
  drawHUD();
  if (state === 'title') drawTitle();
  if ((state === 'endbanner' || state === 'gameover') && banner) drawBanner();
  if (paused) { ctx.fillStyle = 'rgba(4,2,8,.62)'; ctx.fillRect(0, 0, W, H); text('PAUSED — P to resume', W / 2, H / 2, 44, '#fff7ed', 'center', 800); }
}

function drawSheet() {
  ctx.save();
  rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 26);
  const g = ctx.createLinearGradient(SHEET.x, SHEET.y, SHEET.x + SHEET.w, SHEET.y + SHEET.h);
  g.addColorStop(0, '#1b1e2e'); g.addColorStop(0.5, '#141726'); g.addColorStop(1, '#1e1626');
  ctx.fillStyle = g; ctx.fill();
  ctx.clip();
  for (const sp of speckle) { ctx.fillStyle = `rgba(226,232,255,${sp.a})`; ctx.fillRect(sp.x, sp.y, sp.s, sp.s); }
  // house rings: glacier / ash / ember / button
  const rings = [[HOUSE.r, '#0e7490'], [112, '#e7e5e4'], [56, '#c2410c'], [20, '#f8fafc']];
  for (const [r, c] of rings) {
    ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, r, 0, 6.29); ctx.fillStyle = c; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = 2; ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, 5, 0, 6.29); ctx.fillStyle = '#111827'; ctx.fill();
  // lines
  ctx.strokeStyle = 'rgba(248,250,252,.5)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(SHEET.x + 18, HOUSE.y); ctx.lineTo(SHEET.x + SHEET.w - 18, HOUSE.y); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(HOUSE.x, SHEET.y + 18); ctx.lineTo(HOUSE.x, SHEET.y + SHEET.h - 18); ctx.stroke();
  ctx.strokeStyle = 'rgba(255,90,0,.95)'; ctx.lineWidth = 5; ctx.setLineDash([16, 10]);
  ctx.beginPath(); ctx.moveTo(HOG_X, SHEET.y + 14); ctx.lineTo(HOG_X, SHEET.y + SHEET.h - 14); ctx.stroke();
  ctx.setLineDash([]);
  text('HOG LINE', HOG_X, SHEET.y + 30, 15, '#ffb37a', 'center', 800);
  ctx.strokeStyle = 'rgba(248,250,252,.65)'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(BACK_X, SHEET.y + 14); ctx.lineTo(BACK_X, SHEET.y + SHEET.h - 14); ctx.stroke();
  // hack
  ctx.fillStyle = '#0b0d18'; rr(HACK.x - 34, HACK.y - 30, 20, 60, 6); ctx.fill();
  ctx.strokeStyle = 'rgba(255,122,26,.8)'; ctx.lineWidth = 2; ctx.stroke();
  text('HACK', HACK.x - 24, HACK.y + 52, 13, '#cbd5e1', 'center', 700);
  ctx.restore();
  rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 26);
  ctx.strokeStyle = 'rgba(255,122,26,.55)'; ctx.lineWidth = 3; ctx.stroke();
}

function drawTrail() {
  if (trail.length > 1) {
    ctx.strokeStyle = 'rgba(231,229,228,.13)'; ctx.lineWidth = 30; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    trail.forEach((t, i) => i ? ctx.lineTo(t.x, t.y) : ctx.moveTo(t.x, t.y));
    ctx.stroke();
  }
  for (const t of trail) {
    const a = clamp(1 - t.age / 6, 0, 1);
    ctx.strokeStyle = `rgba(231,229,228,${0.34 * a})`;
    ctx.lineWidth = 5; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(t.x - t.dx * 13, t.y - t.dy * 13);
    ctx.lineTo(t.x + t.dx * 13, t.y + t.dy * 13);
    ctx.stroke();
    ctx.strokeStyle = `rgba(255,214,170,${0.5 * a})`; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(t.x - t.dx * 16, t.y - t.dy * 16);
    ctx.lineTo(t.x + t.dx * 16, t.y + t.dy * 16);
    ctx.stroke();
  }
}
function drawStone(s) {
  const t = TEAMS[s.team];
  ctx.save(); ctx.translate(s.x, s.y);
  ctx.fillStyle = 'rgba(0,0,0,.45)';
  ctx.beginPath(); ctx.ellipse(3, 6, STONE_R, STONE_R * 0.82, 0, 0, 6.29); ctx.fill();
  const g = ctx.createRadialGradient(-6, -7, 3, 0, 0, STONE_R + 2);
  g.addColorStop(0, '#5b6478'); g.addColorStop(0.55, '#2b3040'); g.addColorStop(1, '#12141f');
  ctx.beginPath(); ctx.arc(0, 0, STONE_R, 0, 6.29); ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = t.main; ctx.lineWidth = 3;
  ctx.shadowColor = t.glow; ctx.shadowBlur = s.moving ? 16 : 7; ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.rotate(s.spin);
  ctx.beginPath(); ctx.arc(0, 0, 10.5, 0, 6.29); ctx.fillStyle = t.dark; ctx.fill();
  ctx.fillStyle = t.main; rr(-9, -3.4, 18, 6.8, 3.4); ctx.fill();
  ctx.fillStyle = t.light; ctx.beginPath(); ctx.arc(0, 0, 3.2, 0, 6.29); ctx.fill();
  ctx.restore();
}
function drawBroom() {
  const active = stones[stones.length - 1];
  if (!active || !active.moving) return;
  const sp = Math.hypot(active.vx, active.vy) || 1;
  const ux = active.vx / sp, uy = active.vy / sp;
  const wag = Math.sin(frame / 2.2) * 16;
  const bx = active.x + ux * 34 - uy * wag, by = active.y + uy * 34 + ux * wag;
  ctx.strokeStyle = '#d6a35c'; ctx.lineWidth = 5; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx - ux * 54 - uy * 40, by - uy * 54 + ux * 40); ctx.stroke();
  ctx.save(); ctx.translate(bx, by); ctx.rotate(Math.atan2(uy, ux));
  ctx.fillStyle = sweeping || active.team === 1 ? '#fbbf24' : '#78716c';
  rr(-6, -24, 12, 48, 5); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.75)';
  for (let i = -20; i <= 20; i += 6) ctx.fillRect(-5, i, 10, 2);
  ctx.restore();
  if (active.team === 0 && !sweeping) text('HOLD SPACE / MOUSE TO SWEEP', active.x, active.y - 44, 16, '#fde68a', 'center', 800);
  if (sweeping && active.team === 0) text('SWEEPING! friction 148→82 · curl ×0.45', active.x, active.y - 44, 17, '#fde68a', 'center', 800);
}
function drawAim() {
  const pts = previewPath();
  pts.forEach((p, i) => {
    ctx.fillStyle = p.hit ? '#f87171' : `rgba(255,190,120,${0.95 - i / pts.length * 0.55})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.hit ? 9 : 4.6, 0, 6.29); ctx.fill();
  });
  // ghost stone at hack
  drawStone({ x: HACK.x, y: HACK.y, team: 0, spin: frame / 30, moving: false });
  const endP = pts[pts.length - 1];
  if (endP) text(handle > 0 ? 'curl ↘ bends down late' : 'curl ↗ bends up late', endP.x, endP.y - 30, 16, '#ffd9ae', 'center', 700);
}

function drawHUD() {
  // left panel
  ctx.fillStyle = 'rgba(10,6,16,.86)'; rr(14, 14, 280, 692, 20); ctx.fill();
  ctx.strokeStyle = 'rgba(255,122,26,.5)'; ctx.lineWidth = 2; ctx.stroke();
  text('OBSIDIAN', 154, 52, 37, '#fff7ed', 'center', 900);
  text('CRATER CURLING', 154, 88, 24, '#ff9a3d', 'center', 900);
  text(`END ${Math.min(end, ENDS)} / ${ENDS}${end > ENDS ? ' · EXTRA' : ''}`, 154, 132, 30, '#f8fafc', 'center', 900);
  // score blocks
  TEAMS.forEach((t, i) => {
    const y = 172 + i * 82;
    ctx.fillStyle = 'rgba(255,255,255,.06)'; rr(30, y - 32, 248, 74, 12); ctx.fill();
    ctx.beginPath(); ctx.arc(58, y, 15, 0, 6.29); ctx.fillStyle = '#232733'; ctx.fill();
    ctx.strokeStyle = t.main; ctx.lineWidth = 4; ctx.stroke();
    text(t.name + (t.you ? ' (YOU)' : ' (AI)'), 84, y - 12, 19, t.main, 'left', 900);
    text(hammer === i ? '🔨 HAMMER' : 'throws first', 84, y + 14, 14, '#e7e5e4', 'left', 700);
    text(String(score[i]), 262, y, 42, '#ffffff', 'right', 900);
    // stones remaining this end
    for (let k = 0; k < STONES_PER_END; k++) {
      ctx.beginPath(); ctx.arc(92 + k * 24, y + 30, 7, 0, 6.29);
      ctx.fillStyle = k < STONES_PER_END - thrown[i] ? t.main : 'rgba(255,255,255,.16)'; ctx.fill();
    }
  });
  text(provisional().toUpperCase(), 154, 352, 17, '#fde68a', 'center', 800);
  // power meter with DRAW / TAKEOUT marks
  text(state === 'charge' ? 'RELEASE TO THROW!' : 'POWER — hold Space / mouse', 30, 392, 15, '#e7e5e4', 'left', 800);
  ctx.fillStyle = 'rgba(255,255,255,.10)'; rr(30, 408, 248, 26, 8); ctx.fill();
  const pg = ctx.createLinearGradient(30, 0, 278, 0);
  pg.addColorStop(0, '#22d3ee'); pg.addColorStop(0.45, '#fbbf24'); pg.addColorStop(1, '#ef4444');
  ctx.fillStyle = pg; if (power > 0.01) { rr(30, 408, 248 * power, 26, 8); ctx.fill(); }
  for (const [p, label] of [[0.27, 'GUARD'], [0.45, 'DRAW'], [0.80, 'TAKEOUT']]) {
    const x = 30 + 248 * p;
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x, 404); ctx.lineTo(x, 438); ctx.stroke();
    text(label, x, 452, 12.5, '#f8fafc', 'center', 800);
  }
  text(`HANDLE ${handle > 0 ? 'Q/E ↘ in-turn' : 'Q/E ↗ out-turn'}`, 154, 482, 17, '#ffd9ae', 'center', 800);
  const controls = [
    'Mouse / ←→↑↓  aim (curved preview)',
    'Q / E  curl handle     P  pause',
    'Hold+release Space  charge & throw',
    'Hold Space while sliding  SWEEP',
    'Sweep: friction 148→82 px/s²,',
    'curl ×0.45 — carry it farther,',
    'straighter. R restart · M mute',
  ];
  controls.forEach((c, i) => text(c, 30, 508 + i * 19, 14.5, '#cbd5e1', 'left', 600));
  // ticker
  ctx.fillStyle = 'rgba(255,122,26,.14)'; rr(24, 644, 260, 52, 10); ctx.fill();
  wrapText(ticker, 36, 656, 238, 14.5, '#ffedd5');
}
function wrapText(str, x, y, maxW, size, color) {
  ctx.font = `700 ${size}px "Segoe UI", system-ui, sans-serif`;
  const words = str.split(' '); let line = '', ly = y;
  for (const w of words) {
    if (ctx.measureText(line + w).width > maxW && line) {
      text(line.trim(), x, ly, size, color, 'left', 700); line = ''; ly += size + 4;
      if (ly > y + 44) return;
    }
    line += w + ' ';
  }
  if (line) text(line.trim(), x, ly, size, color, 'left', 700);
}
function drawTitle() {
  ctx.fillStyle = 'rgba(5,3,10,.40)'; ctx.fillRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h);
  text('OBSIDIAN CRATER', 786, 228, 60, '#fff7ed', 'center', 900);
  text('C U R L I N G', 786, 292, 44, '#ff9a3d', 'center', 900);
  text('Ember vs Glacier on black volcanic glass — 6 ends, real scoring, hammer, hog line.', 786, 372, 20, '#f1f5f9', 'center', 700);
  text('Aim the curve · charge to DRAW or TAKEOUT · sweep the ash to carry it home.', 786, 404, 19, '#fde68a', 'center', 700);
  ctx.fillStyle = '#ea580c'; rr(646, 440, 280, 58, 14); ctx.fill();
  text('CLICK OR PRESS SPACE', 786, 470, 22, '#ffffff', 'center', 900);
}
function drawBanner() {
  ctx.fillStyle = 'rgba(5,3,10,.58)'; ctx.fillRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h);
  text(banner.title, 786, 318, 52, '#fff7ed', 'center', 900);
  text(banner.sub, 786, 378, 21, '#fde68a', 'center', 800);
  text(`EMBER ${score[0]}  —  ${score[1]} GLACIER`, 786, 434, 34, '#ffffff', 'center', 900);
}

// ---------- screenshot scenes (real game state, deterministic) ----------
function setupShot(kind) {
  resetMatch();
  end = 3; score = [4, 3]; hammer = 0; thrown = [2, 2]; turnTeam = 0;
  const mk = (x, y, team, spin) => ({ x, y, vx: 0, vy: 0, team, handle: 1, spin, moving: false, touched: true, dead: false, thrownStone: true });
  stones = [
    mk(HOUSE.x - 18, HOUSE.y - 34, 0, 0.7),   // ember counting
    mk(HOUSE.x + 44, HOUSE.y + 52, 1, 2.1),   // glacier in house
    mk(HOUSE.x - 96, HOUSE.y + 88, 1, 1.2),
    mk(HOUSE.x - 150, HOUSE.y - 120, 0, 2.8), // ember guard-ish
    mk(HOG_X + 86, HOUSE.y - 66, 1, 0.3),     // glacier guard
  ];
  // brush trail sweeping a moving ember stone toward the house
  const mover = mk(812, 286, 0, 1.6);
  mover.vx = 210; mover.vy = 26; mover.moving = true;
  stones.push(mover);
  thrown = [3, 2];
  trail = [];
  for (let i = 0; i < 15; i++) {
    const t = i / 15;
    trail.push({ x: 600 + t * 195, y: 240 + t * 42 + Math.sin(t * 9) * 7,
                 dx: -0.22, dy: 0.98, age: (1 - t) * 2.4 });
  }
  sweeping = true;
  ticker = 'Sweeping! Friction 148→82 px/s², curl ×0.45 — carry it to the button.';
  if (kind === 'start') { state = 'title'; }
  else if (kind === 'end') {
    end = 6; score = [7, 5]; state = 'gameover';
    banner = { title: 'EMBER WINS THE CRATER', sub: 'Final 7 — 5 after 6 ends · press R to play again' };
    ticker = 'Ember wins the crater 7—5. Press R for a rematch.';
  } else { state = 'moving'; }
  announce();
}

// ---------- input ----------
function toLogical(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width * W, y: (e.clientY - r.top) / r.height * H };
}
canvas.addEventListener('pointermove', (e) => {
  if (state !== 'aim' && state !== 'charge') return;
  const p = toLogical(e);
  aimAngle = clamp(Math.atan2(p.y - HACK.y, Math.max(60, p.x - HACK.x)), -0.42, 0.42);
});
canvas.addEventListener('pointerdown', (e) => { ensureAudio(); pressDown(); });
window.addEventListener('pointerup', () => pressUp());
function pressDown() {
  if (shotScene) return;
  if (state === 'title') { state = turnTeam === 0 ? 'aim' : 'ai'; aiTimer = 0.8; ticker = 'End 1 — aim the curve, hold to charge, release at DRAW.'; return; }
  if (state === 'aim' && turnTeam === 0) { state = 'charge'; power = 0; powerDir = 1; }
  else if (state === 'moving') sweeping = true;
  else if (state === 'endbanner') endTimer = Math.min(endTimer, 0.05);
}
function pressUp() {
  if (shotScene) return;
  if (state === 'charge') {
    lastShotInfo = power > 0.68 ? 'Takeout weight!' : power > 0.34 ? 'Draw weight…' : 'Guard weight…';
    ticker = lastShotInfo + ' Hold Space to sweep the ash.';
    throwStone(0, aimAngle, Math.max(power, 0.06), handle);
    power = 0;
  }
  sweeping = false;
}
window.addEventListener('keydown', (e) => {
  ensureAudio();
  const k = e.key.toLowerCase();
  if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
  if (k === 'p' || k === 'escape') paused = !paused;
  else if (k === 'm') { muted = !muted; if (muted && audio) audio.close(), audio = null; }
  else if (k === 'r') { shotScene = null; resetMatch(); state = 'aim'; ticker = 'New match — End 1, Glacier holds hammer.'; }
  else if (k === 'q') handle = -1;
  else if (k === 'e') handle = 1;
  else if (k === 'arrowup' || k === 'a') aimAngle = clamp(aimAngle - 0.012, -0.42, 0.42);
  else if (k === 'arrowdown' || k === 'd') aimAngle = clamp(aimAngle + 0.012, -0.42, 0.42);
  else if (k === 'arrowleft') aimAngle = clamp(aimAngle - 0.03, -0.42, 0.42);
  else if (k === 'arrowright') aimAngle = clamp(aimAngle + 0.03, -0.42, 0.42);
  else if (k === ' ' && !e.repeat) pressDown();
});
window.addEventListener('keyup', (e) => { if (e.key === ' ') pressUp(); });

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(innerWidth * dpr);
  canvas.height = Math.floor(innerHeight * dpr);
}
window.addEventListener('resize', resize);
resize();

if (shotScene) setupShot(shotScene); else resetMatch();

let last = performance.now();
function loop(now) {
  const dt = clamp((now - last) / 1000, 0, 0.05);
  last = now;
  if (!shotScene) update(dt);
  draw();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
