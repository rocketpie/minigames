// Game logic tests for kajoom.html: `node --test`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('./kajoom.html', import.meta.url), 'utf8');
const code = html.match(/<script>([\s\S]*)<\/script>/)[1];
const wasmBytes = readFileSync(new URL('./engine.wasm', import.meta.url));

// ---- 1. Freestanding WASM engine: perft, status, undo, AI ----
function makeEngine() {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, { env: { now_ms: () => Date.now() } });
  const e = inst.exports;
  const board = new Int32Array(e.memory.buffer, e.board_ptr(), 64);
  const meta = new Int32Array(e.memory.buffer, e.meta_ptr(), 16);
  const moves = new Int32Array(e.memory.buffer, e.moves_ptr(), 256);
  const pieces = { p: -1, n: -2, b: -3, r: -4, q: -5, k: -6, P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 };
  function loadFen(fen) {
    const [pos, turn, castle, ep, half, full] = fen.split(' ');
    board.fill(0);
    let sq = 0;
    for (const ch of pos) {
      if (ch === '/') continue;
      if (/\d/.test(ch)) { sq += Number(ch); continue; }
      board[sq++] = pieces[ch];
    }
    meta[0] = turn === 'w' ? 0 : 1;
    meta[1] = (castle.includes('K') ? 1 : 0) | (castle.includes('Q') ? 2 : 0) | (castle.includes('k') ? 4 : 0) | (castle.includes('q') ? 8 : 0);
    meta[2] = ep === '-' ? -1 : (8 - Number(ep[1])) * 8 + 'abcdefgh'.indexOf(ep[0]);
    meta[3] = Number(half); meta[4] = Number(full);
    return e.refresh();
  }
  const sq = name => (8 - Number(name[1])) * 8 + 'abcdefgh'.indexOf(name[0]);
  return { e, board, meta, moves, loadFen, sq };
}

test('engine perft matches known start and Kiwipete values', () => {
  const { e, loadFen } = makeEngine();
  e.reset();
  assert.equal(e.perft(1), 20);
  assert.equal(e.perft(2), 400);
  assert.equal(e.perft(3), 8902);
  assert.equal(e.perft(4), 197281);
  loadFen('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
  assert.equal(e.perft(1), 48);
  assert.equal(e.perft(2), 2039);
  assert.equal(e.perft(3), 97862);
});

test('engine detects checkmate, stalemate, fifty-move draw and insufficient material', () => {
  const { e, loadFen, meta } = makeEngine();
  // Stalemate: black king a8, white queen b6 and king c6.
  assert.equal(loadFen('k7/8/1QK5/8/8/8/8/8 b - - 0 1'), 2);
  // Mate in one: Ra8#.
  assert.equal(loadFen('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1'), 0);
  assert.equal(e.make_move(56, 0, 0), 1);
  assert.equal(meta[5], 1);
  // Fifty-move draw after a quiet move when the clock sits at 99.
  loadFen('4k3/8/8/8/8/8/8/R3K3 w Q - 99 60');
  assert.equal(e.make_move(56, 48, 0), 1);
  assert.equal(meta[5], 3);
  // K vs K is a dead draw.
  assert.equal(loadFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1'), 3);
});

test('engine make_move / undo_move restore the exact position', () => {
  const { e, loadFen, board, meta, moves } = makeEngine();
  loadFen('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
  const beforeBoard = Array.from(board), beforeMeta = Array.from(meta);
  // Pick any legal move from the generated list.
  const count = e.gen_moves(-1);
  assert.ok(count > 0);
  const move = moves[0], from = move & 63, to = (move >> 6) & 63, promo = (move >> 12) & 7;
  assert.equal(e.make_move(from, to, promo), 1);
  assert.equal(e.undo_move(), 1);
  assert.deepEqual(Array.from(board), beforeBoard);
  assert.equal(meta[0], beforeMeta[0]);
  assert.equal(meta[1], beforeMeta[1]);
  assert.equal(meta[5], beforeMeta[5]);
  assert.equal(e.undo_move(), 0);
});

test('engine AI finds mate in one and returns legal moves', () => {
  const { e, loadFen, sq, meta, moves } = makeEngine();
  loadFen('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1');
  const m = e.ai_best(3, 1500, 0);
  assert.equal(m & 63, sq('a1'));
  assert.equal((m >> 6) & 63, sq('a8'));
  assert.ok(e.search_nodes() > 10);
  assert.equal(e.make_move(sq('a1'), sq('a8'), 0), 1);
  assert.equal(meta[5], 1);
  // From the start, the chosen move must be legal in the board's generated list.
  e.reset();
  const pick = e.ai_best(3, 1500, 0);
  assert.ok(pick >= 0);
  const n = e.gen_moves(-1);
  assert.ok(Array.from(moves.slice(0, n)).includes(pick));
});

// ---- 2. Page-level JS rules wrapper ----
function makeNode() {
  const node = {
    hidden: false, disabled: false, textContent: '', innerHTML: '', className: '', title: '', dataset: {}, offsetWidth: 0,
    scrollTop: 0, scrollHeight: 0, style: { setProperty() {} }, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append(...items) { this.children.push(...items); }, appendChild(c) { this.children.push(c); return c; },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    closest() { return null; }, focus() {}, blur() {}, getContext() { return null; },
    querySelector() { return makeNode(); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { width: 800, height: 600, left: 0, top: 0 }; },
  };
  return node;
}
const nodes = new Map();
const ctx = {
  document: {
    body: makeNode(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); },
    createElement: makeNode, querySelectorAll: () => [], querySelector: () => null, addEventListener() {},
  },
  window: { addEventListener() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  WebAssembly, atob, btoa, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
  performance: { now: () => 0 }, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);
const run = expression => vm.runInContext(expression, ctx);
const js = value => JSON.parse(JSON.stringify(value));

test('the inline wasm blob matches engine.wasm', () => {
  const inline = Buffer.from(run('ENGINE_WASM_B64'), 'base64');
  assert.ok(inline.equals(wasmBytes), 'run games/kajoom/build.sh to refresh the inline wasm');
});

const at = name => (8 - Number(name[1])) * 8 + 'abcdefgh'.indexOf(name[0]);
const empty = () => Array(64).fill(null);
const put = (board, name, piece) => { board[at(name)] = piece; return board; };
const CODES = { p: -1, n: -2, b: -3, r: -4, q: -5, k: -6, P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 };
function boardFrom(map) {
  const board = Array(64).fill(0);
  for (const [name, piece] of Object.entries(map)) board[at(name)] = CODES[piece];
  return board;
}
function position({ board, turn = 0, castle = 0, ep = -1, half = 0, full = 1 }) {
  return js(run(`loadPosition(${JSON.stringify({ board, turn, castle, ep, half, full })})`));
}
const apply = (state, move) => js(run(`applyMove(${JSON.stringify(state)}, ${JSON.stringify(move)})`));
const legal = (state, from) => js(run(`legalMoves(${JSON.stringify(state)}, ${Number(from)})`));
const applyOk = (state, move) => {
  const result = apply(state, move);
  assert.equal(result.ok, true, `${JSON.stringify(move)} rejected: ${result.reason}`);
  return result;
};
const play = (state, moves) => { let s = state; for (const m of moves) s = applyOk(s, m).state; return s; };

test('page wrapper: initial position, legal move generation and turn enforcement', () => {
  const start = js(run('newKajoom()'));
  assert.equal(start.board.filter(Boolean).length, 32);
  assert.equal(start.turn, 0);
  assert.equal(start.status, 'playing');
  assert.equal(legal(start, -1).length, 20);
  assert.equal(legal(start, at('e7')).length, 0, 'not Dusk\'s turn yet');
  assert.equal(apply(start, { from: at('e7'), to: at('e5') }).ok, false);
  assert.equal(apply(start, { from: at('e2'), to: at('e5') }).ok, false, 'pawns cannot jump three squares');
  assert.equal(apply(start, { from: at('a1'), to: at('a3') }).ok, false, 'rook is blocked');
  const after = applyOk(start, { from: at('e2'), to: at('e4') });
  assert.equal(after.state.turn, 1);
  assert.equal(after.state.board[at('e4')], 1);
  assert.equal(after.state.board[at('e2')], 0);
  assert.equal(after.state.ep, at('e3'));
  assert.equal(after.move.kind, 1);
  assert.equal(after.move.double, true);
  assert.equal(after.state.last.to, at('e4'));
});

test('page wrapper: normal capture, spoils and castling rights', () => {
  // 1. e4 d5 2. exd5 Qxd5
  let s = js(run('newKajoom()'));
  s = play(s, [{ from: at('e2'), to: at('e4') }, { from: at('d7'), to: at('d5') }]);
  const cap = applyOk(s, { from: at('e4'), to: at('d5') });
  assert.equal(cap.move.capture, true);
  assert.equal(cap.move.captured, -1);
  assert.equal(cap.move.capturedSq, at('d5'));
  assert.equal(cap.move.kind, 1);
  assert.deepEqual(cap.state.captured, [[-1], []]);
  assert.equal(cap.state.last.captured, -1);
  assert.equal(cap.state.half, 0);
  const qx = applyOk(cap.state, { from: at('d8'), to: at('d5') });
  assert.deepEqual(qx.state.captured, [[-1], [1]]);
  assert.equal(qx.state.board[at('d5')], -5);
});

test('page wrapper: en passant captures the passed pawn and expires afterwards', () => {
  let s = js(run('newKajoom()'));
  s = play(s, [
    { from: at('e2'), to: at('e4') }, { from: at('a7'), to: at('a6') },
    { from: at('e4'), to: at('e5') }, { from: at('d7'), to: at('d5') },
  ]);
  assert.equal(s.ep, at('d6'));
  const options = legal(s, at('e5'));
  assert.ok(options.some(m => m.to === at('d6') && m.ep && m.capture));
  const result = applyOk(s, { from: at('e5'), to: at('d6') });
  assert.equal(result.state.board[at('d6')], 1);
  assert.equal(result.state.board[at('d5')], 0);
  assert.equal(result.state.ep, -1);
  assert.deepEqual(result.state.captured, [[-1], []]);
  assert.equal(result.move.capturedSq, at('d5'));
  assert.equal(result.move.ep, true);
  assert.equal(result.state.last.captured, -1);
  // Once another move is made, en passant is no longer available.
  const next = play(result.state, [{ from: at('a6'), to: at('a5') }, { from: at('b1'), to: at('c3') }]);
  assert.equal(next.ep, -1);
});

test('page wrapper: castling moves the rook, updates rights and rejects castling through check', () => {
  const board = boardFrom({ e1: 'K', h1: 'R', a8: 'r', e8: 'k' });
  let s = position({ board, turn: 0, castle: 1 | 8 });
  const castle = applyOk(s, { from: at('e1'), to: at('g1') });
  assert.equal(castle.move.castleK, true);
  assert.equal(castle.state.board[at('g1')], 6);
  assert.equal(castle.state.board[at('f1')], 4);
  assert.equal(castle.state.board[at('h1')], 0);
  assert.equal(castle.state.castle, 8, 'only black queenside right remains');

  const queenSide = applyOk(castle.state, { from: at('e8'), to: at('c8') });
  assert.equal(queenSide.move.castleQ, true);
  assert.equal(queenSide.state.board[at('c8')], -6);
  assert.equal(queenSide.state.board[at('d8')], -4);
  assert.equal(queenSide.state.castle, 0);

  // Castling through an attacked square is illegal.
  const attacked = boardFrom({ e1: 'K', h1: 'R', e8: 'k', f8: 'r' });
  const illegal = legal(position({ board: attacked, turn: 0, castle: 1 }), at('e1'));
  assert.ok(!illegal.some(m => m.to === at('g1')));
  // A king move drops both rights.
  const simple = boardFrom({ e1: 'K', h1: 'R', a1: 'R', e8: 'k' });
  const moved = applyOk(position({ board: simple, turn: 0, castle: 3 }), { from: at('e1'), to: at('e2') });
  assert.equal(moved.state.castle, 0);
});

test('page wrapper: promotion supports underpromotion and defaults to a queen', () => {
  const board = boardFrom({ a7: 'P', e1: 'K', h8: 'k' });
  const s = position({ board, turn: 0 });
  const knight = applyOk(s, { from: at('a7'), to: at('a8'), promo: 2 });
  assert.equal(knight.move.promo, 2);
  assert.equal(knight.state.board[at('a8')], 2);
  assert.equal(knight.move.capture, false);
  const queen = applyOk(s, { from: at('a7'), to: at('a8') });
  assert.equal(queen.move.promo, 5);
  assert.equal(queen.state.board[at('a8')], 5);
  // Capturing promotion keeps the capture spoils.
  const capBoard = boardFrom({ b7: 'P', c8: 'n', e1: 'K', h8: 'k' });
  const cap = applyOk(position({ board: capBoard, turn: 0 }), { from: at('b7'), to: at('c8'), promo: 4 });
  assert.equal(cap.state.board[at('c8')], 4);
  assert.equal(cap.move.capture, true);
  assert.deepEqual(cap.state.captured, [[-2], []]);
});

test('page wrapper: checkmate, stalemate, draws and winner reporting', () => {
  // Qg7# (non-capture mate).
  const mateBoard = boardFrom({ g6: 'Q', f6: 'K', h8: 'k' });
  const mateState = position({ board: mateBoard, turn: 0 });
  assert.equal(mateState.status, 'playing');
  const mate = applyOk(mateState, { from: at('g6'), to: at('g7') });
  assert.equal(mate.state.status, 'checkmate');
  assert.equal(mate.state.winner, 0);
  assert.equal(mate.state.inCheck, true);
  assert.equal(mate.move.checkmate, true);
  assert.equal(legal(mate.state, at('h8')).length, 0);

  // Stalemate position is detected on load.
  const stale = position({ board: boardFrom({ a8: 'k', b6: 'Q', c6: 'K' }), turn: 1 });
  assert.equal(stale.status, 'stalemate');
  assert.equal(stale.reason, 'stalemate');
  assert.equal(stale.winner, null);
  assert.equal(legal(stale, at('a8')).length, 0);

  // Insufficient material.
  const bare = position({ board: boardFrom({ e8: 'k', e1: 'K' }), turn: 0 });
  assert.equal(bare.status, 'draw');
  assert.equal(bare.reason, 'material');
  assert.equal(apply(bare, { from: at('e1'), to: at('e2') }).ok, false);

  // Fifty-move rule after a quiet move at half-move clock 99.
  const fifty = position({ board: boardFrom({ e8: 'k', e1: 'K', a1: 'R' }), turn: 0, half: 99 });
  const drawn = applyOk(fifty, { from: at('a1'), to: at('a2') });
  assert.equal(drawn.state.status, 'draw');
  assert.equal(drawn.state.reason, 'fifty');
  assert.equal(drawn.state.winner, null);
});

test('page wrapper: threefold repetition is a draw', () => {
  let s = js(run('newKajoom()'));
  s = play(s, [
    { from: at('g1'), to: at('f3') }, { from: at('g8'), to: at('f6') },
    { from: at('f3'), to: at('g1') }, { from: at('f6'), to: at('g8') },
  ]);
  assert.equal(s.status, 'playing', 'position has only occurred twice');
  s = play(s, [
    { from: at('g1'), to: at('f3') }, { from: at('g8'), to: at('f6') },
    { from: at('f3'), to: at('g1') }, { from: at('f6'), to: at('g8') },
  ]);
  assert.equal(s.status, 'draw');
  assert.equal(s.reason, 'threefold');
  assert.equal(s.winner, null);
  const after = apply(s, { from: at('e2'), to: at('e4') });
  assert.equal(after.ok, false);
});

test('page wrapper: algebraic notation handles pieces, captures, castling and mate', () => {
  const start = js(run('newKajoom()'));
  const note = (state, move) => { const r = applyOk(state, move); return { text: js(run(`moveNotation(${JSON.stringify(state)}, ${JSON.stringify(r.move)}, ${JSON.stringify(r.state)})`)), state: r.state }; };
  let s = start;
  let n = note(s, { from: at('e2'), to: at('e4') }); assert.equal(n.text, 'e4'); s = n.state;
  n = note(s, { from: at('d7'), to: at('d5') }); assert.equal(n.text, 'd5'); s = n.state;
  n = note(s, { from: at('e4'), to: at('d5') }); assert.equal(n.text, 'exd5'); s = n.state;
  n = note(s, { from: at('d8'), to: at('d5') }); assert.equal(n.text, 'Qxd5'); s = n.state;
  // Castling notation from a clean position.
  const castleBoard = boardFrom({ e1: 'K', h1: 'R', a1: 'R', e8: 'k' });
  const castleRes = applyOk(position({ board: castleBoard, turn: 0, castle: 3 }), { from: at('e1'), to: at('g1') });
  assert.equal(run(`moveNotation(${JSON.stringify(position({ board: castleBoard, turn: 0, castle: 3 }))}, ${JSON.stringify(castleRes.move)}, ${JSON.stringify(castleRes.state)})`), 'O-O');
  // Scholar's mate: Qxf7#.
  let sch = js(run('newKajoom()'));
  sch = play(sch, [
    { from: at('e2'), to: at('e4') }, { from: at('e7'), to: at('e5') },
    { from: at('f1'), to: at('c4') }, { from: at('b8'), to: at('c6') },
    { from: at('d1'), to: at('h5') }, { from: at('g8'), to: at('f6') },
  ]);
  const qxf7 = note(sch, { from: at('h5'), to: at('f7') });
  assert.equal(qxf7.text, 'Qxf7#');
  assert.equal(qxf7.state.status, 'checkmate');
  assert.equal(qxf7.state.winner, 0);
});

test('page wrapper: WASM AI returns a legal move and finishes mate in one', () => {
  const aiMove = (state, depth = 3, time = 800, rand = 0) => js(run(`wasmAiMove(${JSON.stringify(state)}, ${depth}, ${time}, ${rand})`));
  const start = js(run('newKajoom()'));
  const m = aiMove(start, 2, 500, 0);
  assert.ok(m && Number.isInteger(m.from) && Number.isInteger(m.to));
  const res = applyOk(start, m);
  assert.equal(res.state.turn, 1);
  // AI must play the mating move from the mate-in-one position.
  const mateState = position({ board: boardFrom({ g8: 'k', f7: 'p', g7: 'p', h7: 'p', f2: 'P', g2: 'P', h2: 'P', a1: 'R', g1: 'K' }), turn: 0 });
  const aiMate = aiMove(mateState, 3, 1500, 0);
  assert.deepEqual({ from: aiMate.from, to: aiMate.to }, { from: at('a1'), to: at('a8') });
  const done = applyOk(mateState, aiMate);
  assert.equal(done.state.status, 'checkmate');
  assert.equal(done.state.winner, 0);
});

test('cinematic finishers keep downward cameras, bishop summons a fairy with big arrows, knight has a horse and queen a dragon', () => {
  run(`R.meshes.lowSphere = {}; R.meshes.thickTorus = {}; R.meshes.unitTorus = {};
    for (let s = 0; s < 2; s++) {
      FX.dragons[s] = { body: {}, wingL: {}, wingR: {} };
      FX.fairies[s] = { body: {}, wingL: {}, wingR: {} };
      FX.horses[s] = { body: {}, leg: {} };
      for (const k of ['lance', 'sword', 'crown', 'wingR', 'wingL', 'arrow', 'pitchfork']) FX.m[k + s] = {};
    }`);
  const names = ['finisherPawn', 'finisherKnight', 'finisherBishop', 'finisherRook', 'finisherQueen', 'finisherKing'];
  const expected = [5.5, 6.0, 7.25, 7.6, 7.55, 8.6];
  names.forEach((name, i) => {
    const summary = js(run(`(() => {
      const d = ${name}({ pal: PAL[0], color: 0, kind: ${i + 1}, tx: 1, tz: -1,
        cam0: { pos: [0, 9.5, 9.8], target: [0, .55, 0], fov: .72 },
        camEnd: { pos: [0, 9.5, 9.8], target: [0, .55, 0], fov: .72 }, victim: null });
      let minMargin = 99, maxDraw = 0, fairy = false, arrows = false, horse = false, dragon = false, arrowScale = 0;
      for (let t = 0; t <= d.duration; t += .1) {
        const c = d.camera(t);
        minMargin = Math.min(minMargin, c.pos[1] - c.target[1]);
        const out = { litActors: [], fxActors: [], runes: [], lights: [], env: null };
        d.addFrame(Math.min(t, d.duration), out);
        maxDraw = Math.max(maxDraw, out.fxActors.length + out.litActors.length);
        if (out.litActors.some(a => a.mesh === FX.fairies[0].body)) fairy = true;
        if (out.fxActors.some(a => a.mesh === FX.m.arrow0)) arrows = true;
        if (out.litActors.some(a => a.mesh === FX.horses[0].body)) horse = true;
        if (out.fxActors.some(a => a.mesh === FX.dragons[0].body)) dragon = true;
        for (const a of out.fxActors) if (a.mesh === FX.m.arrow0) arrowScale = Math.max(arrowScale, Math.hypot(a.model[0], a.model[1], a.model[2]));
      }
      return { duration: d.duration, minMargin, maxDraw, fairy, arrows, horse, dragon, arrowScale };
    })()`));
    assert.equal(summary.duration, expected[i], `${name} duration`);
    assert.ok(summary.minMargin > 1.0, `${name} camera should stay above its target`);
    assert.ok(summary.maxDraw > 0, `${name} should draw effects`);
    if (name === 'finisherKnight') assert.ok(summary.horse, 'knight should summon the giant horse');
    if (name === 'finisherBishop') assert.ok(summary.fairy && summary.arrows && summary.arrowScale > 1.5, 'bishop should show the fairy and big flying arrows');
    if (name === 'finisherQueen') assert.ok(summary.dragon, 'queen should also include the storm dragon');
  });
  // Rune overlay quad: four vertices of pos(3)+uv(2), not a scrambled 21-float fold.
  const runeQuad = html.match(/gl\.bufferData\(gl\.ARRAY_BUFFER, new Float32Array\(\[([\s\S]*?)\]\), gl\.STATIC_DRAW\);\s*gl\.enableVertexAttribArray\(0\); gl\.vertexAttribPointer\(0, 3, gl\.FLOAT, false, 20, 0\);/);
  assert.ok(runeQuad);
  assert.deepEqual(runeQuad[1].match(/-?\d+(?:\.\d+)?/g).map(Number), [-1, 0, -1, -1, -1, 1, 0, -1, 1, -1, 1, 0, 1, 1, 1, -1, 0, 1, -1, 1]);
});

test('kajoom shows the deployed version from version.txt in its title tech line', () => {
  assert.match(html, /<span id="versionLabel">/);
  assert.match(html, /fetch\('\.\.\/version\.txt', \{ cache: 'no-store' \}\)/);
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(index, /fetch\('version\.txt', \{ cache: 'no-store' \}\)/);
  assert.match(index, /url\.searchParams\.set\('v', version\)/);
});

test('pawn pitchfork catapults the victim, and checkmate clears the board around a persistent winning crown', () => {
  run(`R.meshes.pieces[1][1] = { vao: {}, count: 0 };`);
  const pawn = js(run(`(() => {
    const victim = { alive: true, color: 1, kind: 1 };
    const d = finisherPawn({ pal: PAL[0], color: 0, kind: 1, tx: 1, tz: -1, victim,
      cam0: { pos: [0, 9.5, 9.8], target: [0, .55, 0], fov: .72 },
      camEnd: { pos: [0, 9.5, 9.8], target: [0, .55, 0], fov: .72 } });
    const out = { litActors: [], fxActors: [], runes: [], lights: [], env: null };
    d.addFrame(3.7, out);
    const fork = out.fxActors.some(a => a.mesh === FX.m.pitchfork0);
    d.events.forEach(e => e.fn());
    out.litActors.length = 0;
    d.addFrame(4.1, out);
    return { fork, victimAlive: victim.alive, flyingVictim: out.litActors.some(a => a.mesh === R.meshes.pieces[1][1]) };
  })()`));
  assert.ok(pawn.fork && !pawn.victimAlive && pawn.flyingVictim);

  const board = boardFrom({ e1: 'K', a8: 'k', d5: 'Q', h7: 'p', a2: 'P' });
  const mate = js(run(`(() => {
    APP.game = { board: ${JSON.stringify(board)}, turn: 1, status: 'checkmate', winner: 0, captured: [[], []], last: null, inCheck: true };
    APP.mode = 'local'; APP.humanColor = 0; APP.screen = 'playing';
    for (let c = 0; c < 2; c++) for (let k = 1; k <= 6; k++) R.meshes.pieces[c][k] = { c, k };
    rebuildVisuals(APP.game);
    playCheckmateSequence(0, ${at('a8')});
    const cine = CINE.current;
    cine.events.slice().sort((a, b) => a.t - b.t).forEach(e => e.fn());
    const alive = VIS.pieces.filter(p => p.alive).map(p => [p.color, p.kind]);
    const out = { litActors: [], fxActors: [], runes: [], lights: [], env: null };
    cine.addFrame(1.8, out);
    const flying = out.litActors.length;
    endCinematic(false);
    const frame = buildFrame(.016, 1, { pos: [0, 8, 12], target: [0, 1, 0], fov: .72 });
    return {
      alive, flying, pieces: frame.pieces.length,
      crown: frame.fxActors.some(a => a.mesh === FX.m.crown0),
      victory: { active: VICTORY.active, color: VICTORY.color },
    };
  })()`));
  assert.deepEqual(mate.alive, [[0, 6]], 'only the winning king remains');
  assert.ok(mate.flying > 0, 'other pieces should be blown off the board');
  assert.equal(mate.pieces, 1);
  assert.ok(mate.crown, 'winning king keeps the hovering crown after the cinematic');
  assert.deepEqual(mate.victory, { active: true, color: 0 });
});

test('simple camera is on by default: top-down gameplay pose and random wide near-level finisher framing', () => {
  assert.equal(run('uiSettings.simpleCam'), true);
  const info = js(run(`(() => {
    R.w = 1600; R.h = 900; APP.mode = 'local'; APP.humanColor = 0;
    uiSettings.simpleCam = true;
    const polar = c => {
      const dx = c.pos[0] - c.target[0], dy = c.pos[1] - c.target[1], dz = c.pos[2] - c.target[2], r = Math.hypot(dx, dy, dz);
      return { r, elev: Math.asin(dy / r) * 180 / Math.PI, yaw: Math.atan2(dx, dz) * 180 / Math.PI };
    };
    const gp = polar(gameplayCam(0, .74, 1, .55));
    const cine = { focus: [1, 2, -1] };
    const a = simpleCineCam(cine), b = simpleCineCam(cine);
    const cp = polar(a);
    const drift = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]);
    const showGame = monolithsVisible(simpleGameplayCam()), showCine = monolithsVisible(a);
    const world = buildWorld();
    const cam = { pos: [0, 5, 20] };
    const spires = [spireVisible({ x: 0, z: 24 }, cam), spireVisible({ x: 0, z: -24 }, cam)];
    uiSettings.simpleCam = false;
    const off = polar(gameplayCam(0, .74, 1, .55));
    uiSettings.simpleCam = true;
    return { gp, cp, drift, target: a.target, off, showGame, showCine, worldParts: [world.world.nv, world.monoliths.nv], spireCount: world.spires.length, spires };
  })()`));
  assert.ok(info.gp.elev > 83 && info.gp.elev < 87, `simple gameplay elevation ${info.gp.elev}`);
  assert.ok(Math.abs(info.gp.yaw) > 2 && Math.abs(info.gp.yaw) < 4.5, `simple gameplay yaw ${info.gp.yaw}`);
  assert.ok(info.showGame && !info.showCine, 'arena monoliths only show from inside the ring');
  assert.ok(info.worldParts[0] > 0 && info.worldParts[1] > 0, 'world and monoliths are separate meshes');
  assert.equal(info.spireCount, 20);
  assert.deepEqual(info.spires, [false, true], 'only far-side silhouette spires render');
  assert.ok(info.cp.elev >= 10 && info.cp.elev <= 20, `simple finisher elevation ${info.cp.elev}`);
  const relativeYaw = info.cp.yaw - info.gp.yaw;
  assert.ok(relativeYaw >= -35.01 && relativeYaw <= 35.01, `simple finisher relative yaw ${relativeYaw}`);
  assert.ok(info.cp.r > info.gp.r * 1.3, 'simple finisher camera should zoom out');
  assert.equal(info.drift, 0, 'simple finisher angle should stay fixed for the whole cinematic');
  assert.deepEqual(info.target, [1, 2, -1]);
  assert.ok(Math.abs(info.off.elev - 42.4) < .5, 'turning simple camera off restores the orbit pitch');
});
