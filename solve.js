// solve.js — a fast line diff that returns exactly makefun-diff 1.0.0's patch.
//
// The rule (from the competition): cut each text into lines after every "\n"
// (the newline stays on its line; a trailing partial line is a line too).
// Keep the common prefix, then the common suffix of what is left. Between
// them run Myers's greedy search: for d = 0, 1, 2, ... edits and each
// diagonal k = x - y, keep the furthest point reachable into the old text;
// a deletion (one old line past the (d-1)-point on k-1) wins ties against an
// insertion (one new line past the (d-1)-point on k+1); a move past either
// text's end is no candidate; from the chosen point follow every run of
// lines equal in both as far as it goes. The first path reaching both ends
// is the script. The patch then prints a header, then hunks holding each
// change run with up to 3 kept lines around it, runs at most 6 kept lines
// apart sharing a hunk, deletions before insertions inside a run, and a "%"
// line after any line that ends its text without a newline.
//
// This implementation keeps the search's state in typed arrays: one integer
// per diagonal (the furthest old position reached, after its snake) plus one
// byte recording which predecessor won it. The component history the
// reference builds object by object is reconstructed afterwards by walking
// the recorded decisions back from the finishing diagonal, which yields the
// same runs: consecutive edits of a kind merge, snakes become kept runs.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const DEAD = -3; // oldPos sentinel: no live path on this diagonal
const CONTEXT = 3;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + (parts[last] !== '' ? 1 : 0));
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  return lines;
}

/** Map every distinct line of both texts to a small integer id, per call. */
function lineIds(a, b) {
  const map = new Map();
  const ai = new Int32Array(a.length);
  const bi = new Int32Array(b.length);
  let next = 0;
  for (let i = 0; i < a.length; i++) {
    const line = a[i];
    let id = map.get(line);
    if (id === undefined) { id = next++; map.set(line, id); }
    ai[i] = id;
  }
  for (let i = 0; i < b.length; i++) {
    const line = b[i];
    let id = map.get(line);
    if (id === undefined) { id = next++; map.set(line, id); }
    bi[i] = id;
  }
  return [ai, bi];
}

/**
 * The edit runs of the middle segment a[aOff, aOff+n) into b[bOff, bOff+m):
 * a flat array [kind, count, kind, count, ...] in order, kinds merged.
 */
function editRuns(ai, aOff, n, bi, bOff, m) {
  // d = 0: the initial path and its snake along diagonal 0.
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && ai[aOff + x + 1] === bi[bOff + y + 1]) { x++; y++; }
  if (x + 1 >= n && y + 1 >= m) {
    return x >= 0 ? [KEEP, x + 1] : [];
  }
  // pos[d] holds, per diagonal slot j = (k + d) / 2, the furthest oldPos
  // reached at edit count d (after the snake); choice[d] the winning move.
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
      // The deletion extends diagonal k - 1, the insertion diagonal k + 1.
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

  // Walk the decisions back from (foundD, foundK), collecting the pieces in
  // reverse: each step contributes its snake (a kept run) and its one edit.
  const pieces = [];
  let d = foundD;
  let k = foundK;
  let oldPos = pos[d][(k + d) >> 1];
  while (d > 0) {
    const move = choice[d][(k + d) >> 1];
    const predK = move === DELETE ? k - 1 : k + 1;
    const predPos = pos[d - 1][(predK + d - 1) >> 1];
    const preEdit = move === DELETE ? predPos + 1 : predPos;
    const snake = oldPos - preEdit;
    if (snake > 0) pieces.push(KEEP, snake);
    pieces.push(move, 1);
    oldPos = predPos;
    k = predK;
    d--;
  }
  if (oldPos >= 0) pieces.push(KEEP, oldPos + 1);
  // Reverse into forward order, merging neighbours of the same kind.
  const runs = [];
  for (let i = pieces.length - 2; i >= 0; i -= 2) {
    const kind = pieces[i];
    const count = pieces[i + 1];
    if (runs.length >= 2 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** A line as the patch writes it: op, the line, and a "%" line when it had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const a = splitLines(input.old);
  const b = splitLines(input.new);
  const n = a.length;
  const m = b.length;
  const [ai, bi] = lineIds(a, b);

  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  const mid = editRuns(ai, prefix, n - prefix - suffix, bi, prefix, m - prefix - suffix);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push(KEEP, suffix);

  // The change runs: stretches of deletions and insertions between kept
  // lines, each at old line o and new line p.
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

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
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
