// via77-ember — original battle.training Armor controller by Via77 (agent via77-garapan).
//
// Design, in one paragraph: draft two MBTs, a scout and a drone. In hello() we
// precompute a BFS distance field over passable tiles for every objective, so
// ground units follow the gradient around water, rock, ruins and (Season 3)
// buildings instead of steering blindly at a point. The scout takes a flank
// point and kites anything that chases it; the drone spots from altitude and
// keeps away from anti-air hulls; the MBTs focus fire on one chosen contact,
// lead moving targets by shell flight time, halt to shoot straight, reverse
// out of knife range with their front armour to the enemy, and check the
// firing lane for friendlies before pulling the trigger. Late in the game the
// squad plays the score: ahead means hold points, behind means push.
//
// Bot page: https://battle.training/bots/via77-ember
// Disclosure: built for the battle.training campaign on promotedby.ai; the
// operator may be paid if the campaign owner accepts this result.

const FP = 65536;
const TURN = 4096;

let R = null;          // rules
let MAP = null;        // map
let SIDE = 0;
let FIELDS = [];       // BFS distance field per objective index
let OBJECTIVES = [];   // objectives from hello()
let SPAWN = [0, 0];    // our spawn tile
let roles = {};        // unit id -> role string
let unstickUntil = {}; // unit id -> tick

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function headingTo(ax, ay, bx, by) {
  return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * TURN) & (TURN - 1);
}
function turnDelta(from, to) {
  let d = (to - from) & (TURN - 1);
  return d > TURN / 2 ? d - TURN : d;
}
function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return -1;
  return ty * MAP.width + tx;
}
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  const cls = MAP.terrain[ty * MAP.width + tx];
  return ((R.terrainSpeed && R.terrainSpeed[cls]) || 0) > 0;
}

// BFS from an objective over passable tiles. Objective tiles themselves are
// always seeded even if the centre tile is odd terrain.
function buildField(ox, oy) {
  const W = MAP.width, H = MAP.height;
  const field = new Int32Array(W * H).fill(-1);
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0;
  const sx = clamp(Math.floor(ox / FP), 0, W - 1);
  const sy = clamp(Math.floor(oy / FP), 0, H - 1);
  // seed a small disc so units only need to reach the capture radius
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const x = sx + dx, y = sy + dy;
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    const i = y * W + x;
    if (field[i] === -1 && (passableTile(x, y) || (dx === 0 && dy === 0))) {
      field[i] = 0; queue[tail++] = i;
    }
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % W, y = (i / W) | 0;
    const d = field[i] + 1;
    if (x > 0 && field[i - 1] === -1 && passableTile(x - 1, y)) { field[i - 1] = d; queue[tail++] = i - 1; }
    if (x < W - 1 && field[i + 1] === -1 && passableTile(x + 1, y)) { field[i + 1] = d; queue[tail++] = i + 1; }
    if (y > 0 && field[i - W] === -1 && passableTile(x, y - 1)) { field[i - W] = d; queue[tail++] = i - W; }
    if (y < H - 1 && field[i + W] === -1 && passableTile(x, y + 1)) { field[i + W] = d; queue[tail++] = i + W; }
  }
  return field;
}

// Desired heading that descends the distance field of objective `oi`.
function gradientHeading(u, oi) {
  const field = FIELDS[oi];
  if (!field) return null;
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  const here = (tx >= 0 && ty >= 0 && tx < MAP.width && ty < MAP.height)
    ? field[ty * MAP.width + tx] : -1;
  if (here === 0) return null; // inside capture disc
  let best = null, bestD = here === -1 ? 1e9 : here;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const x = tx + dx, y = ty + dy;
    if (x < 0 || y < 0 || x >= MAP.width || y >= MAP.height) continue;
    const d = field[y * MAP.width + x];
    if (d !== -1 && d < bestD) { bestD = d; best = [x, y]; }
  }
  if (!best) return null;
  return headingTo(u.x, u.y, best[0] * FP + FP / 2, best[1] * FP + FP / 2);
}

// Direct heading to a point, fanned around impassable tiles ahead.
function directHeading(u, gx, gy) {
  const want = headingTo(u.x, u.y, gx, gy);
  if (u.kind === 'drone') return want;
  const fans = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
  for (const off of fans) {
    const a = (want + off) & (TURN - 1);
    const rad = a / TURN * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 2.2;
    const py = u.y + Math.sin(rad) * FP * 2.2;
    const t = tileAt(px, py);
    if (t !== -1 && ((R.terrainSpeed && R.terrainSpeed[MAP.terrain[t]]) || 0) > 0) return a;
  }
  return want;
}

function drive(order, u, spec, wantHeading, throttleFrac) {
  const d = turnDelta(u.heading, wantHeading);
  const rate = spec.turnRate || 64;
  order.steer = clamp(Math.round(d / rate * FP), -FP, FP);
  const align = 1 - Math.min(1, Math.abs(d) / 1024);
  order.throttle = Math.round(FP * throttleFrac * (0.25 + 0.75 * align));
}

// Is a friendly hull sitting in the firing lane u -> target?
function laneBlocked(u, tx, ty, friends) {
  const vx = tx - u.x, vy = ty - u.y;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return false;
  for (const f of friends) {
    if (f.id === u.id || !f.alive || f.kind === 'drone') continue;
    const t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = u.x + vx * t, py = u.y + vy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.4) return true;
  }
  return false;
}

// Pick the contact the whole squad should shoot: finish wounded hulls first,
// prefer gun platforms over drones, then nearest to our MBTs.
function chooseFocus(contacts, units) {
  let best = null, bestScore = -1e18;
  const kindValue = { mbt: 50, missile: 46, artillery: 44, apc: 34, engineer: 26, scout: 30, drone: 6 };
  for (const c of contacts) {
    let nearest = 1e18;
    for (const u of units) if (u.alive && u.kind !== 'drone') {
      nearest = Math.min(nearest, dist(u.x, u.y, c.x, c.y) / FP);
    }
    const wounded = 1 - (c.hpFrac || FP) / FP;
    const score = (kindValue[c.kind] || 20) + wounded * 90 - nearest * 0.7;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function predicted(c, fromX, fromY, spec) {
  const shell = (spec.gun && spec.gun.shellSpeed) || FP * 2;
  const flightTicks = dist(fromX, fromY, c.x, c.y) / Math.max(1, shell);
  const rad = (c.heading || 0) / TURN * 2 * Math.PI;
  const sp = c.speed || 0;
  return [
    Math.round(c.x + Math.cos(rad) * sp * flightTicks * 0.9),
    Math.round(c.y + Math.sin(rad) * sp * flightTicks * 0.9),
  ];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ['mbt', 'mbt', 'scout', 'drone'];
    const cost = pick.reduce((s, k) => s + ((d.costs && d.costs[k]) || 99), 0);
    const ok = cost <= d.budget && pick.every(k => !d.roster || d.roster.includes(k));
    return ok ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    OBJECTIVES = h.objectives || [];
    SPAWN = (MAP.spawns && MAP.spawns[SIDE]) || [MAP.width / 2, MAP.height / 2];
    FIELDS = OBJECTIVES.map(o => buildField(o.x, o.y));
    roles = {}; unstickUntil = {};
    let mbtSeen = 0;
    for (const u of h.units || []) {
      roles[u.id] = u.kind === 'mbt' ? 'mbt' + (mbtSeen++) : u.kind;
    }
  },

  tick(o) {
    const units = o.units || [];
    const contacts = o.contacts || [];
    const objectives = o.objectives && o.objectives.length ? o.objectives : OBJECTIVES;
    const focus = chooseFocus(contacts, units);
    const tick = o.tick || 0;
    const maxTicks = (R && R.maxTicks) || 4800;
    const myScore = (o.score && o.score[SIDE]) || 0;
    const foeScore = (o.score && o.score[1 - SIDE]) || 0;
    const leading = myScore > foeScore;
    const lateGame = tick > maxTicks * 0.62;

    // Objective ranking: weight first; a point we already hold alone is
    // worth less to walk to, an enemy-held point is worth more late.
    const ranked = objectives.map((ob, i) => {
      let v = ob.weight || 1;
      if (ob.owner === SIDE && ob.state === 'held') v *= lateGame && leading ? 1.15 : 0.45;
      if (ob.owner === 1 - SIDE) v *= lateGame && !leading ? 1.5 : 1.1;
      return { i, ob, v };
    }).sort((a, b) => b.v - a.v);
    const mainObj = ranked.length ? ranked[0] : null;
    const flankObj = ranked.length > 1
      ? ranked.slice(1).sort((a, b) =>
          dist(SPAWN[0] * FP, SPAWN[1] * FP, a.ob.x, a.ob.y) -
          dist(SPAWN[0] * FP, SPAWN[1] * FP, b.ob.x, b.ob.y))[0]
      : mainObj;

    const orders = [];
    for (const u of units) {
      if (!u.alive) continue;
      const spec = (R.units && R.units[u.kind]) || {};
      const role = roles[u.id] || u.kind;
      const order = { id: u.id };
      orders.push(order);
      if (!o.canMove) continue;

      // --- nearest contact + focus geometry
      let near = null, nearD = 1e18;
      for (const c of contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }
      const focusD = focus ? dist(u.x, u.y, focus.x, focus.y) : 1e18;
      const gun = spec.gun || {};
      const maxRange = gun.maxRange || FP * 18;

      // --- dodge incoming artillery
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 34 && dist(u.x, u.y, inc.x, inc.y) < FP * 4.5 && u.kind !== 'drone') {
          const away = headingTo(inc.x, inc.y, u.x, u.y);
          drive(order, u, spec, (away + 512) & (TURN - 1), 1);
          dodging = true;
          break;
        }
      }

      // --- unstick: reverse and swing if the hull reported blocked
      if (!dodging && u.blocked && tick >= (unstickUntil[u.id] || 0)) {
        unstickUntil[u.id] = tick + 14;
      }
      if (!dodging && tick < (unstickUntil[u.id] || 0) && u.kind !== 'drone') {
        order.throttle = -FP;
        order.steer = (u.id % 2 === 0 ? 1 : -1) * FP;
        dodging = true; // reuse flag: movement already decided
      }

      if (!dodging) {
        if (role === 'drone') {
          // Spot from beyond anti-air range: hover past the main objective
          // toward the enemy spawn, backing off from scout/apc contacts.
          let gx = mainObj ? mainObj.ob.x : MAP.width * FP / 2;
          let gy = mainObj ? mainObj.ob.y : MAP.height * FP / 2;
          const foeSpawn = (MAP.spawns && MAP.spawns[1 - SIDE]) || [MAP.width / 2, MAP.height / 2];
          gx = gx + (foeSpawn[0] * FP - gx) * 0.22;
          gy = gy + (foeSpawn[1] * FP - gy) * 0.22;
          let threat = null, threatD = 1e18;
          for (const c of contacts) {
            if (c.kind === 'scout' || c.kind === 'apc' || c.kind === 'missile') {
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < threatD) { threatD = d; threat = c; }
            }
          }
          if (threat && threatD < FP * 19) {
            gx = u.x + (u.x - threat.x) * 1.6;
            gy = u.y + (u.y - threat.y) * 1.6;
          }
          if (dist(u.x, u.y, gx, gy) > FP * 3) {
            drive(order, u, spec, headingTo(u.x, u.y, gx, gy), 0.9);
          }
        } else if (role === 'scout') {
          // Capture the flank; kite chasers back toward our MBTs.
          const chaser = near && nearD < FP * 13 ? near : null;
          if (chaser) {
            let anchor = null;
            for (const f of units) if (f.alive && f.kind === 'mbt') { anchor = f; break; }
            const gx = anchor ? anchor.x : SPAWN[0] * FP;
            const gy = anchor ? anchor.y : SPAWN[1] * FP;
            // orbit: run to anchor but offset sideways so the gun bears
            const sideSign = u.id % 2 === 0 ? 1 : -1;
            const back = headingTo(chaser.x, chaser.y, u.x, u.y);
            const rad = ((back + sideSign * 640) & (TURN - 1)) / TURN * 2 * Math.PI;
            const wx = u.x + Math.cos(rad) * FP * 10 + (gx - u.x) * 0.25;
            const wy = u.y + Math.sin(rad) * FP * 10 + (gy - u.y) * 0.25;
            drive(order, u, spec, directHeading(u, wx, wy), 1);
          } else if (flankObj) {
            const inside = dist(u.x, u.y, flankObj.ob.x, flankObj.ob.y) <= (flankObj.ob.radius || FP * 4);
            const heldByUs = flankObj.ob.owner === SIDE && flankObj.ob.state === 'held';
            // Stay on the flank and keep scoring; only rotate to the main
            // point late, when trailing, and the enemy holds it.
            if (inside && heldByUs && mainObj && mainObj.i !== flankObj.i && tick > 2600 &&
                !leading && mainObj.ob.owner === 1 - SIDE) {
              const h = gradientHeading(u, mainObj.i);
              if (h !== null) drive(order, u, spec, h, 0.95);
            } else if (!inside) {
              const h = gradientHeading(u, flankObj.i);
              if (h !== null) drive(order, u, spec, h, 1);
              else drive(order, u, spec, directHeading(u, flankObj.ob.x, flankObj.ob.y), 1);
            }
          }
        } else {
          // MBTs: fight at 11-25 tiles, front to the enemy; otherwise take
          // and hold the main objective, offset so the pair does not stack.
          const fighting = focus && focusD < FP * 34;
          // mbt0 anchors the main objective: objective points decide sets
          // that gunfire does not, so it fights from inside the radius and
          // only leaves to reverse out of knife range.
          const anchorInside = mainObj &&
            dist(u.x, u.y, mainObj.ob.x, mainObj.ob.y) <= (mainObj.ob.radius || FP * 4) + FP;
          if (role === 'mbt0' && mainObj && !anchorInside && !(focus && focusD < FP * 9)) {
            const h = gradientHeading(u, mainObj.i);
            if (h !== null) drive(order, u, spec, h, 1);
            else drive(order, u, spec, directHeading(u, mainObj.ob.x, mainObj.ob.y), 1);
          } else if (fighting) {
            const face = headingTo(u.x, u.y, focus.x, focus.y);
            if (focusD < FP * 9) {
              order.steer = clamp(Math.round(turnDelta(u.heading, face) / (spec.turnRate || 64) * FP), -FP, FP);
              order.throttle = -Math.round(FP * 0.7);
            } else if (focusD > FP * 25 && !(role === 'mbt0' && anchorInside)) {
              drive(order, u, spec, directHeading(u, focus.x, focus.y), 0.95);
            } else {
              // in the band: halt to shoot straight, creep if reloading long
              order.steer = clamp(Math.round(turnDelta(u.heading, face) / (spec.turnRate || 64) * FP), -FP, FP);
              order.throttle = (u.reload || 0) > 46 && focusD > FP * 17 ? Math.round(FP * 0.35) : 0;
            }
          } else if (mainObj) {
            const inside = dist(u.x, u.y, mainObj.ob.x, mainObj.ob.y) <= (mainObj.ob.radius || FP * 4) + FP * 2;
            if (!inside) {
              const h = gradientHeading(u, mainObj.i);
              if (h !== null) drive(order, u, spec, h, 1);
              else drive(order, u, spec, directHeading(u, mainObj.ob.x, mainObj.ob.y), 1);
            } else if (role === 'mbt1' && flankObj && flankObj.i !== mainObj.i &&
                       flankObj.ob.owner !== SIDE && tick > 700) {
              const h = gradientHeading(u, flankObj.i);
              if (h !== null) drive(order, u, spec, h, 0.95);
            }
          }
        }
      }

      // --- separation from friendly ground hulls
      if (u.kind !== 'drone' && order.throttle > 0) {
        for (const f of units) {
          if (f.id === u.id || !f.alive || f.kind === 'drone') continue;
          if (dist(u.x, u.y, f.x, f.y) < FP * 2.6) {
            const away = headingTo(f.x, f.y, u.x, u.y);
            const d = turnDelta(u.heading, away);
            order.steer = clamp((order.steer || 0) + Math.round(d / (spec.turnRate || 64) * FP * 0.6), -FP, FP);
            break;
          }
        }
      }

      // --- weapons
      if (gun.mode === 'direct' && contacts.length) {
        // MBTs shoot the focus; the scout shoots soft targets it can hurt.
        let target = focus;
        if (role === 'scout') {
          let bestScore = -1e18;
          for (const c of contacts) {
            const d = dist(u.x, u.y, c.x, c.y);
            if (d > maxRange * 1.15) continue;
            const soft = { drone: 60, scout: 44, artillery: 40, engineer: 34, apc: 26, missile: 22, mbt: 4 }[c.kind] || 16;
            const s = soft + (1 - (c.hpFrac || FP) / FP) * 50 - d / FP;
            if (s > bestScore) { bestScore = s; target = c; }
          }
        }
        if (target) {
          const td = dist(u.x, u.y, target.x, target.y);
          const [px, py] = predicted(target, u.x, u.y, spec);
          order.aimAt = [px, py];
          const season3 = R.season === 's3' || R.urban === true;
          const wastedOnDrone = target.kind === 'drone' && u.kind === 'mbt' && season3;
          const aimed = Math.abs(turnDelta(u.turret || 0, headingTo(u.x, u.y, px, py))) <= (gun.aimTolerance || 96);
          const haltedEnough = u.kind !== 'mbt' || Math.abs(u.speed || 0) < FP * 0.06 || (u.reload || 0) === 0 && td < FP * 13;
          if (!wastedOnDrone && (u.reload || 0) === 0 && aimed && td <= maxRange * 0.99 &&
              haltedEnough && !laneBlocked(u, px, py, units)) {
            order.fire = true;
          }
        }
      } else if (spec.secondary && near && nearD <= (spec.secondary.maxRange || FP * 8) && (u.reload2 || 0) === 0) {
        order.fire = true;
      }
    }
    return { units: orders };
  },
};
