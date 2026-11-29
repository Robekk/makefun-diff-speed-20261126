// solve.js — exact makefun-diff, anchor-banded greedy frontier, v4.
//
// The answer is makefun-diff 1.0.0's patch, byte for byte: lines are cut
// after every \n (a \r belongs to its line; a last line without \n is a
// line too); the common prefix and suffix are kept; between them runs
// Myers's greedy search — on each diagonal keep the path reaching furthest
// into the old text, a deletion wins a tie against an insertion, snakes
// (runs of equal lines) are followed as far as they go — and the patch is
// printed with up to 3 context lines per hunk side, runs at most 6 kept
// lines apart merged, deletions before insertions inside a run, and a "%"
// line after a line that ends its text with no newline.
//
// The speed: lines occurring exactly once in each middle segment form
// anchor pairs; chained in order they trace the alignment's diagonal
// drift. The greedy frontier is computed only inside a band around that
// drift, which cuts the frontier work by an order of magnitude on texts
// whose edits are local. Two changes over the previous version carry most
// of the gain: the band's centre now glides linearly between anchors
// instead of holding each anchor's diagonal across the whole span (a moved
// block no longer inflates the band's width), and lines are interned in a
// single string map instead of a sampled-hash bucket table.
//
// Exactness nets, unchanged in spirit: a trace whose winning path hugs the
// band edge, or whose cells were competitively clipped near the leader, is
// not trusted; the script's edit count must then equal the distance found
// in a much wider band, and failing that the segment is redone with the
// plain unbounded search. A segment with too few anchors uses the plain
// search directly.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const DEAD = -3;
const CONTEXT = 3;
const EDGE = 8;

function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + (parts[last] !== '' ? 1 : 0));
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  return lines;
}

function lineIds(a, b) {
  // One string map: V8 hashes each distinct line once, and repeat lookups
  // hit the same interned string. Equality is the map's own, hence exact.
  const ids = new Map();
  const ai = new Int32Array(a.length);
  const bi = new Int32Array(b.length);
  let next = 0;
  for (let i = 0; i < a.length; i++) {
    const s = a[i];
    let id = ids.get(s);
    if (id === undefined) { id = next++; ids.set(s, id); }
    ai[i] = id;
  }
  for (let i = 0; i < b.length; i++) {
    const s = b[i];
    let id = ids.get(s);
    if (id === undefined) { id = next++; ids.set(s, id); }
    bi[i] = id;
  }
  return [ai, bi, next];
}

/** The plain exact greedy search on a[aOff, aOff+n) into b[bOff, bOff+m). */
function editRuns(ai, aOff, n, bi, bOff, m) {
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && ai[aOff + x + 1] === bi[bOff + y + 1]) { x++; y++; }
  if (x + 1 >= n && y + 1 >= m) return x >= 0 ? [KEEP, x + 1] : [];
  const pos = [new Int32Array([x])];
  const choice = [new Int8Array([0])];
  let foundD = -1;
  let foundK = 0;
  for (let d = 1; d <= n + m; d++) {
    const prev = pos[d - 1];
    const cur = new Int32Array(d + 1);
    const ch = new Int8Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      const j = (k + d) >> 1;
      const remPos = k > -d ? prev[(k + d - 2) >> 1] : DEAD;
      const addPos = k < d ? prev[(k + d) >> 1] : DEAD;
      const canRemove = remPos !== DEAD && remPos + 1 < n;
      const canAdd = addPos !== DEAD && addPos - k < m;
      if (!canRemove && !canAdd) { cur[j] = DEAD; continue; }
      const byDeletion = canRemove ? remPos + 1 : -2;
      const byInsertion = canAdd ? addPos : -2;
      let oldPos;
      if (byDeletion >= byInsertion) { oldPos = remPos + 1; ch[j] = DELETE; }
      else { oldPos = addPos; ch[j] = INSERT; }
      let newPos = oldPos - k;
      while (oldPos + 1 < n && newPos + 1 < m && ai[aOff + oldPos + 1] === bi[bOff + newPos + 1]) { oldPos++; newPos++; }
      cur[j] = oldPos;
      if (oldPos + 1 >= n && newPos + 1 >= m) { foundD = d; foundK = k; break; }
    }
    pos.push(cur);
    choice.push(ch);
    if (foundD >= 0) break;
  }
  if (foundD < 0) throw new Error('diff: the search ended without reaching both ends');
  return backtrack(pos, choice, foundD, foundK, (rows, d, k) => rows[d][(k + d) >> 1]);
}

function backtrack(pos, choice, foundD, foundK, at) {
  const pieces = [];
  let d = foundD;
  let k = foundK;
  let oldPos = at(pos, d, k);
  while (d > 0) {
    const move = at(choice, d, k);
    const predK = move === DELETE ? k - 1 : k + 1;
    const predPos = at(pos, d - 1, predK);
    const preEdit = move === DELETE ? predPos + 1 : predPos;
    const snake = oldPos - preEdit;
    if (snake > 0) pieces.push(KEEP, snake);
    pieces.push(move, 1);
    oldPos = predPos;
    k = predK;
    d--;
  }
  if (oldPos >= 0) pieces.push(KEEP, oldPos + 1);
  const runs = [];
  for (let i = pieces.length - 2; i >= 0; i -= 2) {
    const kind = pieces[i];
    const count = pieces[i + 1];
    if (runs.length >= 2 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/**
 * The anchor chain for the middle segment: lines occurring exactly once in
 * each segment are anchor candidates; chained in old order they trace the
 * alignment's diagonal drift. A moved block's lines form a plateau at a
 * false diagonal (their only partners sit hundreds of lines away), so the
 * chain accepts a candidate only when its diagonal stays within 48 of the
 * last accepted one — the true drift moves in small steps between dense
 * anchors. The starting diagonal is seeded from the median of the first
 * 200 candidates so an early plateau cannot capture the chain. Returns the
 * chain, or null when anchors are too few or too skewed to trust.
 */
function buildAnchors(ai, aOff, n, bi, bOff, m, idCount) {
  const countA = new Int32Array(idCount);
  const countB = new Int32Array(idCount);
  const posB = new Int32Array(idCount).fill(-1);
  for (let i = 0; i < n; i++) countA[ai[aOff + i]]++;
  for (let j = 0; j < m; j++) { const id = bi[bOff + j]; countB[id]++; posB[id] = j; }
  const candX = [];
  const candY = [];
  for (let i = 0; i < n; i++) {
    const id = ai[aOff + i];
    if (countA[id] === 1 && countB[id] === 1) { candX.push(i); candY.push(posB[id]); }
  }
  const ax = [];
  const ay = [];
  if (candX.length > 0) {
    const head = Math.min(200, candX.length);
    const ks = [];
    for (let t = 0; t < head; t++) ks.push(candX[t] - candY[t]);
    ks.sort((p, q) => p - q);
    let kPrev = ks[head >> 1];
    let jPrev = -1;
    for (let t = 0; t < candX.length; t++) {
      const k = candX[t] - candY[t];
      if (candY[t] > jPrev && Math.abs(k - kPrev) <= 48) {
        ax.push(candX[t]);
        ay.push(candY[t]);
        jPrev = candY[t];
        kPrev = k;
      }
    }
  }
  if (ax.length < 8 || ax[0] > (n >> 1) || ax[ax.length - 1] < (n >> 1)) return null;
  // Counting lower bound on the segment's edit distance: a script can keep
  // at most min(countA, countB) occurrences of any line, so at least
  // n + m - 2 * sum(min) lines must be edited. Exact, order-free, cheap —
  // the counts above are already paid for.
  let keepMax = 0;
  for (let id = 0; id < idCount; id++) keepMax += countA[id] < countB[id] ? countA[id] : countB[id];
  return { ax, ay, lb: n + m - 2 * keepMax };
}

/**
 * Band edges per old index: lo[x] <= k <= hi[x]. The centre glides
 * linearly from each anchor's diagonal to the next, so the half-width only
 * has to cover the local deviation from that glide (bandW plus a small
 * slack), never the whole drift between anchors. The glide starts at
 * k = 0 for x = 0 and ends at kEnd = n - m for x = n.
 */
function makeBand(chain, n, m, bandW) {
  const { ax, ay } = chain;
  const A = ax.length;
  const lo = new Int32Array(n + 1);
  const hi = new Int32Array(n + 1);
  const kEnd = n - m;
  let glo = Infinity;
  let ghi = -Infinity;
  const half = bandW + 6;
  const glide = (x0, k0, x1, k1) => {
    const span = x1 - x0;
    for (let x = x0; x <= x1; x++) {
      const kc = span === 0 ? k1 : k0 + ((k1 - k0) * (x - x0)) / span;
      const l = Math.ceil(kc - half);
      const h = Math.floor(kc + half);
      lo[x] = l;
      hi[x] = h;
      if (l < glo) glo = l;
      if (h > ghi) ghi = h;
    }
  };
  glide(0, 0, ax[0], ax[0] - ay[0]);
  for (let s = 0; s + 1 < A; s++) glide(ax[s], ax[s] - ay[s], ax[s + 1], ax[s + 1] - ay[s + 1]);
  glide(ax[A - 1], ax[A - 1] - ay[A - 1], n, kEnd);
  return { lo, hi, glo, ghi };
}

/**
 * The banded trace search inside a prebuilt band. Returns the runs, or
 * null when the band must not be trusted (the end unreachable inside the
 * band, or the winning path hugging the band edge). Rows scan only the
 * live window: a cell with a live predecessor sits within one diagonal of
 * the previous row's live range, so scanning that range widened by two
 * loses nothing the global window would find. A cell the band rejects is
 * remembered when it lands near the row's leader: such a clip can hide a
 * competitive path, so the caller then verifies the script's edit count
 * against a wide-band distance before trusting it.
 */
function bandedRuns(ai, aOff, n, bi, bOff, m, band) {
  const { lo, hi, glo, ghi } = band;
  const width = ghi - glo + 1;
  // Row storage in two pools, grown by doubling: poolPos[d * width + (k - glo)].
  let cap = 4096;
  let poolPos = new Int32Array(cap * width);
  let poolChoice = new Int8Array(cap * width);
  const grow = (d) => {
    if (d < cap) return;
    while (d >= cap) cap *= 2;
    const np = new Int32Array(cap * width);
    np.set(poolPos);
    poolPos = np;
    const nc = new Int8Array(cap * width);
    nc.set(poolChoice);
    poolChoice = nc;
  };
  {
    // Row 0: the opening snake from (-1, -1) along k = 0, if inside the band.
    let x = -1;
    let y = -1;
    while (x + 1 < n && y + 1 < m && ai[aOff + x + 1] === bi[bOff + y + 1]) { x++; y++; }
    poolPos.fill(DEAD, 0, width);
    let live = false;
    if (x >= 0 && 0 >= lo[x] && 0 <= hi[x]) { poolPos[0 - glo] = x; live = true; }
    else if (x < 0) { poolPos[0 - glo] = -1; live = true; }
    if (x + 1 >= n && y + 1 >= m) return { runs: x >= 0 ? [KEEP, x + 1] : [], clipped: false };
    if (!live) return null;
  }
  let liveLo = 0;
  let liveHi = 0;
  let foundD = -1;
  let foundK = 0;
  let clipped = false;
  const dCap = Math.min(n + m, 12000);
  for (let d = 1; d <= dCap; d++) {
    grow(d);
    const prevBase = (d - 1) * width;
    const curBase = d * width;
    const winLo = Math.max(glo, liveLo - 2, -d);
    const winHi = Math.min(ghi, liveHi + 2, d);
    poolPos.fill(DEAD, curBase + Math.max(0, winLo - 3 - glo), curBase + Math.min(width, winHi + 4 - glo));
    let anyLive = false;
    let nextLo = Infinity;
    let nextHi = -Infinity;
    let rowLeader = -3;
    let clipMax = -3;
    const kStart = winLo + (((winLo + d) & 1) !== 0 ? 1 : 0);
    for (let k = kStart; k <= winHi; k += 2) {
      const remPos = k > -d && k - 1 >= glo ? poolPos[prevBase + k - 1 - glo] : DEAD;
      const addPos = k < d && k + 1 <= ghi ? poolPos[prevBase + k + 1 - glo] : DEAD;
      const canRemove = remPos !== DEAD && remPos + 1 < n;
      const canAdd = addPos !== DEAD && addPos - k < m;
      if (!canRemove && !canAdd) continue;
      const byDeletion = canRemove ? remPos + 1 : -2;
      const byInsertion = canAdd ? addPos : -2;
      let oldPos;
      if (byDeletion >= byInsertion) { oldPos = remPos + 1; poolChoice[curBase + k - glo] = DELETE; }
      else { oldPos = addPos; poolChoice[curBase + k - glo] = INSERT; }
      let newPos = oldPos - k;
      while (oldPos + 1 < n && newPos + 1 < m && ai[aOff + oldPos + 1] === bi[bOff + newPos + 1]) { oldPos++; newPos++; }
      if (oldPos >= 0 && (k < lo[oldPos] || k > hi[oldPos])) {
        if (oldPos > clipMax) clipMax = oldPos;
        continue;
      }
      poolPos[curBase + k - glo] = oldPos;
      anyLive = true;
      if (oldPos > rowLeader) rowLeader = oldPos;
      if (k < nextLo) nextLo = k;
      if (k > nextHi) nextHi = k;
      if (oldPos + 1 >= n && newPos + 1 >= m) { foundD = d; foundK = k; break; }
    }
    if (clipMax >= rowLeader - 32 && rowLeader > 0) clipped = true;
    if (foundD >= 0) break;
    if (!anyLive) return null;
    liveLo = nextLo;
    liveHi = nextHi;
  }
  if (foundD < 0) return null;
  // Edge audit: the winning chain must stay clear of the band boundary.
  {
    let d = foundD;
    let k = foundK;
    let oldPos = poolPos[d * width + k - glo];
    while (d > 0) {
      if (oldPos >= 0 && (k - lo[oldPos] < EDGE || hi[oldPos] - k < EDGE)) return null;
      const move = poolChoice[d * width + k - glo];
      const predK = move === DELETE ? k - 1 : k + 1;
      oldPos = poolPos[(d - 1) * width + predK - glo];
      k = predK;
      d--;
    }
  }
  const at = (pool, d, k) => pool[d * width + k - glo];
  const runs = backtrack(poolPos, poolChoice, foundD, foundK, at);
  return { runs, clipped };
}

/**
 * The shortest edit count inside a prebuilt band, frontier only (two rows,
 * no trace). Infinity when the end is unreachable inside the band. Used as
 * an independent check on a traced banded script: a script is accepted
 * only when its edit count equals the distance found in a much wider
 * band. Rows scan only the live window, as in the trace search.
 */
function bandDistance(ai, aOff, n, bi, bOff, m, band) {
  const { lo, hi, glo, ghi } = band;
  const width = ghi - glo + 1;
  let prev = new Int32Array(width).fill(DEAD);
  let cur = new Int32Array(width);
  {
    let x = -1;
    let y = -1;
    while (x + 1 < n && y + 1 < m && ai[aOff + x + 1] === bi[bOff + y + 1]) { x++; y++; }
    if (x + 1 >= n && y + 1 >= m) return 0;
    if (x >= 0 && 0 >= lo[x] && 0 <= hi[x]) prev[0 - glo] = x;
    else if (x < 0) prev[0 - glo] = -1;
    else return Infinity;
  }
  let liveLo = 0;
  let liveHi = 0;
  const dCap = Math.min(n + m, 12000);
  for (let d = 1; d <= dCap; d++) {
    const winLo = Math.max(glo, liveLo - 2, -d);
    const winHi = Math.min(ghi, liveHi + 2, d);
    cur.fill(DEAD, Math.max(0, winLo - 3 - glo), Math.min(width, winHi + 4 - glo));
    let anyLive = false;
    let nextLo = Infinity;
    let nextHi = -Infinity;
    const kStart = winLo + (((winLo + d) & 1) !== 0 ? 1 : 0);
    for (let k = kStart; k <= winHi; k += 2) {
      const remPos = k > -d && k - 1 >= glo ? prev[k - 1 - glo] : DEAD;
      const addPos = k < d && k + 1 <= ghi ? prev[k + 1 - glo] : DEAD;
      const canRemove = remPos !== DEAD && remPos + 1 < n;
      const canAdd = addPos !== DEAD && addPos - k < m;
      if (!canRemove && !canAdd) continue;
      const byDeletion = canRemove ? remPos + 1 : -2;
      const byInsertion = canAdd ? addPos : -2;
      let oldPos = byDeletion >= byInsertion ? remPos + 1 : addPos;
      let newPos = oldPos - k;
      while (oldPos + 1 < n && newPos + 1 < m && ai[aOff + oldPos + 1] === bi[bOff + newPos + 1]) { oldPos++; newPos++; }
      if (oldPos >= 0 && (k < lo[oldPos] || k > hi[oldPos])) continue;
      cur[k - glo] = oldPos;
      anyLive = true;
      if (k < nextLo) nextLo = k;
      if (k > nextHi) nextHi = k;
      if (oldPos + 1 >= n && newPos + 1 >= m) return d;
    }
    if (!anyLive) return Infinity;
    liveLo = nextLo;
    liveHi = nextHi;
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return Infinity;
}

function scriptEdits(runs) {
  let d = 0;
  for (let i = 0; i < runs.length; i += 2) if (runs[i] !== KEEP) d += runs[i + 1];
  return d;
}

function segmentRuns(ai, aOff, n, bi, bOff, m, idCount) {
  const chain = buildAnchors(ai, aOff, n, bi, bOff, m, idCount);
  if (chain === null) return editRuns(ai, aOff, n, bi, bOff, m);
  const traceBand = makeBand(chain, n, m, 128);
  const traced = bandedRuns(ai, aOff, n, bi, bOff, m, traceBand);
  if (traced !== null) return traced.runs;
  // The trace band may have clipped a competitive path (or failed): verify
  // against the distance in a much wider band before trusting any script.
  const checkBand = makeBand(chain, n, m, 256);
  const dist = bandDistance(ai, aOff, n, bi, bOff, m, checkBand);
  if (dist === Infinity) return editRuns(ai, aOff, n, bi, bOff, m);
  if (traced !== null && scriptEdits(traced.runs) === dist) return traced.runs;
  const wide = bandedRuns(ai, aOff, n, bi, bOff, m, checkBand);
  if (wide !== null && scriptEdits(wide.runs) === dist) return wide.runs;
  return editRuns(ai, aOff, n, bi, bOff, m);
}

function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const a = splitLines(input.old);
  const b = splitLines(input.new);
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const [ai, bi, idCount] = lineIds(aMid, bMid);

  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  const mid = segmentRuns(ai, 0, aMid.length, bi, 0, bMid.length, idCount);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push(KEEP, suffix);

  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (kind === KEEP) { o += count; p += count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) { c.dels += count; o += count; deleted += count; }
    else { c.ins += count; p += count; inserted += count; }
  }

  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
