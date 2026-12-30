// Kajoom chess engine: rules, status, perft and alpha-beta AI, compiled to wasm32.
// No libc: clang lowers struct copies and loops to wasm bulk-memory instructions.
typedef int i32;
typedef unsigned int u32;

#define EXPORT(name) __attribute__((export_name(#name)))
__attribute__((import_module("env"), import_name("now_ms"))) extern i32 now_ms(void);

enum { WHITE = 0, BLACK = 1 };
enum { EMPTY = 0, PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6 };
enum {
  WK = 1, WQ = 2, BK = 4, BQ = 8,
  F_CAPTURE = 1, F_EP = 2, F_CASTLE_K = 4, F_CASTLE_Q = 8, F_DOUBLE = 16
};
enum { ST_PLAYING = 0, ST_CHECKMATE = 1, ST_STALEMATE = 2, ST_DRAW = 3 };
enum {
  M_TURN = 0, M_CASTLE = 1, M_EP = 2, M_HALF = 3, M_FULL = 4,
  M_STATUS = 5, M_INCHECK = 6,
  M_LAST_FROM = 7, M_LAST_TO = 8, M_LAST_FLAGS = 9, M_LAST_CAPTURED = 10,
  M_LAST_CAP_SQ = 11, M_LAST_PROMO = 12, M_LAST_CHECK = 13,
  META_COUNT = 16
};

typedef struct {
  i32 board[64];
  i32 turn, castle, ep, half, full;
} Pos;

typedef struct {
  i32 from, to, promo, flags, piece, captured, captured_sq, gave_check;
} MoveInfo;

typedef struct {
  Pos prev;
  i32 last[7];
} Undo;

static Pos g_pos;
static i32 g_meta[META_COUNT];
static i32 g_moves[256];
static Undo g_undo[1024];
static i32 g_undo_sp;

static inline i32 iabs(i32 x) { return x < 0 ? -x : x; }
static inline i32 kind_of(i32 p) { return iabs(p); }
static inline i32 color_of(i32 p) { return p > 0 ? WHITE : BLACK; }
static inline i32 sign_of(i32 c) { return c == WHITE ? 1 : -1; }

static const i32 KNIGHT_D[8][2] = {
  {-2, -1}, {-2, 1}, {-1, -2}, {-1, 2}, {1, -2}, {1, 2}, {2, -1}, {2, 1}
};
static const i32 KING_D[8][2] = {
  {-1, -1}, {-1, 0}, {-1, 1}, {0, -1}, {0, 1}, {1, -1}, {1, 0}, {1, 1}
};
static const i32 ROOK_D[4][2] = {{-1, 0}, {1, 0}, {0, -1}, {0, 1}};
static const i32 BISHOP_D[4][2] = {{-1, -1}, {-1, 1}, {1, -1}, {1, 1}};

static inline i32 on_board(i32 r, i32 c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }
static inline i32 pack_move(i32 from, i32 to, i32 promo, i32 flags) {
  return from | (to << 6) | (promo << 12) | (flags << 15);
}
static inline i32 move_from(i32 m) { return m & 63; }
static inline i32 move_to(i32 m) { return (m >> 6) & 63; }
static inline i32 move_promo(i32 m) { return (m >> 12) & 7; }
static inline i32 move_flags(i32 m) { return m >> 15; }

static i32 find_king(const i32 *board, i32 color) {
  i32 target = color == WHITE ? KING : -KING;
  for (i32 i = 0; i < 64; i++) if (board[i] == target) return i;
  return -1;
}

static i32 attacked(const Pos *p, i32 sq, i32 by) {
  if (sq < 0) return 0;
  const i32 *b = p->board;
  i32 r = sq >> 3, c = sq & 7;
  i32 s = by == WHITE ? 1 : -1;
  // A white pawn attacks upward (decreasing row), so it sits one row below the target.
  i32 pr = by == WHITE ? r + 1 : r - 1;
  if (pr >= 0 && pr < 8) {
    if (c > 0 && b[pr * 8 + c - 1] == s * PAWN) return 1;
    if (c < 7 && b[pr * 8 + c + 1] == s * PAWN) return 1;
  }
  for (i32 k = 0; k < 8; k++) {
    i32 rr = r + KNIGHT_D[k][0], cc = c + KNIGHT_D[k][1];
    if (on_board(rr, cc) && b[rr * 8 + cc] == s * KNIGHT) return 1;
  }
  for (i32 k = 0; k < 8; k++) {
    i32 rr = r + KING_D[k][0], cc = c + KING_D[k][1];
    if (on_board(rr, cc) && b[rr * 8 + cc] == s * KING) return 1;
  }
  for (i32 k = 0; k < 4; k++) {
    i32 rr = r + ROOK_D[k][0], cc = c + ROOK_D[k][1];
    while (on_board(rr, cc)) {
      i32 q = b[rr * 8 + cc];
      if (q) {
        if (q == s * ROOK || q == s * QUEEN) return 1;
        break;
      }
      rr += ROOK_D[k][0]; cc += ROOK_D[k][1];
    }
  }
  for (i32 k = 0; k < 4; k++) {
    i32 rr = r + BISHOP_D[k][0], cc = c + BISHOP_D[k][1];
    while (on_board(rr, cc)) {
      i32 q = b[rr * 8 + cc];
      if (q) {
        if (q == s * BISHOP || q == s * QUEEN) return 1;
        break;
      }
      rr += BISHOP_D[k][0]; cc += BISHOP_D[k][1];
    }
  }
  return 0;
}

static i32 in_check(const Pos *p, i32 color) {
  return attacked(p, find_king(p->board, color), color ^ 1);
}

static i32 gen_pseudo(const Pos *p, i32 from, i32 *out) {
  const i32 *b = p->board;
  i32 piece = b[from];
  if (!piece) return 0;
  i32 color = color_of(piece);
  if (color != p->turn) return 0;
  i32 kind = kind_of(piece);
  i32 r = from >> 3, c = from & 7;
  i32 n = 0, enemy = color ^ 1;

  if (kind == PAWN) {
    i32 dr = color == WHITE ? -1 : 1;
    i32 start_row = color == WHITE ? 6 : 1;
    i32 promo_row = color == WHITE ? 0 : 7;
    i32 one_r = r + dr;
    if (on_board(one_r, c) && !b[one_r * 8 + c]) {
      i32 to = one_r * 8 + c;
      if (one_r == promo_row) {
        i32 promos[4] = {QUEEN, ROOK, BISHOP, KNIGHT};
        for (i32 k = 0; k < 4; k++) out[n++] = pack_move(from, to, promos[k], 0);
      } else {
        out[n++] = pack_move(from, to, 0, 0);
        if (r == start_row && !b[(r + dr * 2) * 8 + c])
          out[n++] = pack_move(from, (r + dr * 2) * 8 + c, 0, F_DOUBLE);
      }
    }
    for (i32 dc = -1; dc <= 1; dc += 2) {
      i32 cc = c + dc;
      if (!on_board(one_r, cc)) continue;
      i32 to = one_r * 8 + cc;
      i32 target = b[to];
      if (target && color_of(target) == enemy) {
        if (one_r == promo_row) {
          i32 promos[4] = {QUEEN, ROOK, BISHOP, KNIGHT};
          for (i32 k = 0; k < 4; k++) out[n++] = pack_move(from, to, promos[k], F_CAPTURE);
        } else out[n++] = pack_move(from, to, 0, F_CAPTURE);
      } else if (!target && to == p->ep) {
        out[n++] = pack_move(from, to, 0, F_CAPTURE | F_EP);
      }
    }
    return n;
  }

  if (kind == KNIGHT || kind == KING) {
    const i32 (*d)[2] = kind == KNIGHT ? KNIGHT_D : KING_D;
    for (i32 k = 0; k < 8; k++) {
      i32 rr = r + d[k][0], cc = c + d[k][1];
      if (!on_board(rr, cc)) continue;
      i32 to = rr * 8 + cc, target = b[to];
      if (target && color_of(target) == color) continue;
      out[n++] = pack_move(from, to, 0, target ? F_CAPTURE : 0);
    }
    if (kind == KING) {
      i32 home = color == WHITE ? 7 : 0;
      i32 e = home * 8 + 4;
      if (from == e) {
        i32 kright = color == WHITE ? WK : BK;
        i32 qright = color == WHITE ? WQ : BQ;
        if ((p->castle & kright) && b[home * 8 + 7] == sign_of(color) * ROOK &&
            !b[home * 8 + 5] && !b[home * 8 + 6] &&
            !attacked(p, e, enemy) && !attacked(p, home * 8 + 5, enemy))
          out[n++] = pack_move(from, home * 8 + 6, 0, F_CASTLE_K);
        if ((p->castle & qright) && b[home * 8 + 0] == sign_of(color) * ROOK &&
            !b[home * 8 + 1] && !b[home * 8 + 2] && !b[home * 8 + 3] &&
            !attacked(p, e, enemy) && !attacked(p, home * 8 + 3, enemy))
          out[n++] = pack_move(from, home * 8 + 2, 0, F_CASTLE_Q);
      }
    }
    return n;
  }

  i32 dirs = kind == ROOK ? 4 : kind == BISHOP ? 4 : 8;
  for (i32 k = 0; k < dirs; k++) {
    i32 dr, dc;
    if (kind == ROOK) { dr = ROOK_D[k][0]; dc = ROOK_D[k][1]; }
    else if (kind == BISHOP) { dr = BISHOP_D[k][0]; dc = BISHOP_D[k][1]; }
    else {
      if (k < 4) { dr = ROOK_D[k][0]; dc = ROOK_D[k][1]; }
      else { dr = BISHOP_D[k - 4][0]; dc = BISHOP_D[k - 4][1]; }
    }
    i32 rr = r + dr, cc = c + dc;
    while (on_board(rr, cc)) {
      i32 to = rr * 8 + cc, target = b[to];
      if (!target) out[n++] = pack_move(from, to, 0, 0);
      else {
        if (color_of(target) == enemy) out[n++] = pack_move(from, to, 0, F_CAPTURE);
        break;
      }
      rr += dr; cc += dc;
    }
  }
  return n;
}

static void apply_raw(Pos *p, i32 move, MoveInfo *mi) {
  i32 *b = p->board;
  i32 from = move_from(move), to = move_to(move);
  i32 promo = move_promo(move), flags = move_flags(move);
  i32 piece = b[from], color = p->turn, kind = kind_of(piece);
  i32 enemy = color ^ 1;
  i32 captured = 0, cap_sq = to;

  mi->from = from; mi->to = to; mi->promo = promo; mi->flags = flags; mi->piece = piece;
  if (flags & F_EP) {
    cap_sq = to + (color == WHITE ? 8 : -8);
    captured = b[cap_sq];
    b[cap_sq] = 0;
  } else if (b[to]) captured = b[to];
  mi->captured = captured; mi->captured_sq = cap_sq;

  b[to] = promo ? sign_of(color) * promo : piece;
  b[from] = 0;
  if (flags & F_CASTLE_K) {
    i32 home = color == WHITE ? 56 : 0;
    b[home + 5] = b[home + 7]; b[home + 7] = 0;
  } else if (flags & F_CASTLE_Q) {
    i32 home = color == WHITE ? 56 : 0;
    b[home + 3] = b[home + 0]; b[home + 0] = 0;
  }

  i32 rights = p->castle;
  if (kind == KING) rights &= color == WHITE ? ~(WK | WQ) : ~(BK | BQ);
  if (kind == ROOK || captured) {
    if (from == 63 || cap_sq == 63) rights &= ~WK;
    if (from == 56 || cap_sq == 56) rights &= ~WQ;
    if (from == 7 || cap_sq == 7) rights &= ~BK;
    if (from == 0 || cap_sq == 0) rights &= ~BQ;
  }
  p->castle = rights;
  p->ep = (kind == PAWN && (flags & F_DOUBLE)) ? (from + to) / 2 : -1;
  p->half = (kind == PAWN || captured) ? 0 : p->half + 1;
  if (color == BLACK) p->full++;
  p->turn = enemy;
  i32 ek = find_king(b, enemy);
  mi->gave_check = ek >= 0 && attacked(p, ek, color);
}

static i32 legal_after(const Pos *p, i32 move) {
  Pos q = *p;
  MoveInfo mi;
  i32 color = p->turn;
  apply_raw(&q, move, &mi);
  i32 k = find_king(q.board, color);
  return k >= 0 && !attacked(&q, k, color ^ 1);
}

static i32 gen_legal(const Pos *p, i32 from, i32 *out) {
  i32 tmp[256], n = 0;
  if (from >= 0 && from < 64) {
    i32 c = gen_pseudo(p, from, tmp);
    for (i32 i = 0; i < c; i++) if (legal_after(p, tmp[i])) out[n++] = tmp[i];
    return n;
  }
  for (i32 sq = 0; sq < 64; sq++) {
    if (!p->board[sq]) continue;
    i32 c = gen_pseudo(p, sq, tmp);
    for (i32 i = 0; i < c; i++) if (legal_after(p, tmp[i])) out[n++] = tmp[i];
  }
  return n;
}

static i32 insufficient(const i32 *b) {
  i32 minors = 0, bishop_shade = -1, shades_ok = 1;
  for (i32 i = 0; i < 64; i++) {
    i32 k = kind_of(b[i]);
    if (!k || k == KING) continue;
    if (k == PAWN || k == ROOK || k == QUEEN) return 0;
    minors++;
    if (k == BISHOP) {
      i32 shade = ((i >> 3) + (i & 7)) & 1;
      if (bishop_shade < 0) bishop_shade = shade;
      else if (bishop_shade != shade) shades_ok = 0;
    } else shades_ok = 0;
  }
  if (minors <= 1) return 1;
  return minors == 2 && shades_ok;
}

static i32 compute_status(const Pos *p) {
  Pos q = *p;
  i32 count = 0;
  for (i32 sq = 0; sq < 64 && !count; sq++) count = gen_legal(&q, sq, g_moves) ? 1 : 0;
  // gen_legal into shared g_moves is fine here; count of legal moves only.
  if (!count) return in_check(p, p->turn) ? ST_CHECKMATE : ST_STALEMATE;
  if (p->half >= 100) return ST_DRAW;
  if (insufficient(p->board)) return ST_DRAW;
  return ST_PLAYING;
}

static void meta_to_pos(void) {
  g_pos.turn = g_meta[M_TURN];
  g_pos.castle = g_meta[M_CASTLE];
  g_pos.ep = g_meta[M_EP];
  g_pos.half = g_meta[M_HALF];
  g_pos.full = g_meta[M_FULL];
}
static void pos_to_meta(void) {
  g_meta[M_TURN] = g_pos.turn;
  g_meta[M_CASTLE] = g_pos.castle;
  g_meta[M_EP] = g_pos.ep;
  g_meta[M_HALF] = g_pos.half;
  g_meta[M_FULL] = g_pos.full;
}
static void finalize_meta(void) {
  g_meta[M_INCHECK] = in_check(&g_pos, g_pos.turn);
  g_meta[M_STATUS] = compute_status(&g_pos);
}

static void clear_state(void) {
  for (i32 i = 0; i < 64; i++) g_pos.board[i] = 0;
  for (i32 i = 0; i < META_COUNT; i++) g_meta[i] = 0;
  g_meta[M_EP] = -1;
  g_meta[M_FULL] = 1;
  g_meta[M_LAST_FROM] = -1;
  g_meta[M_LAST_TO] = -1;
  g_meta[M_LAST_CAP_SQ] = -1;
  g_undo_sp = 0;
}

EXPORT(board_ptr) i32 *board_ptr(void) { return g_pos.board; }
EXPORT(meta_ptr) i32 *meta_ptr(void) { return g_meta; }
EXPORT(moves_ptr) i32 *moves_ptr(void) { return g_moves; }

EXPORT(reset) void reset(void) {
  clear_state();
  static const i32 back[8] = {ROOK, KNIGHT, BISHOP, QUEEN, KING, BISHOP, KNIGHT, ROOK};
  for (i32 c = 0; c < 8; c++) {
    g_pos.board[c] = -back[c];
    g_pos.board[8 + c] = -PAWN;
    g_pos.board[48 + c] = PAWN;
    g_pos.board[56 + c] = back[c];
  }
  g_pos.turn = WHITE; g_pos.castle = WK | WQ | BK | BQ; g_pos.ep = -1; g_pos.half = 0; g_pos.full = 1;
  pos_to_meta();
  finalize_meta();
}

EXPORT(refresh) i32 refresh(void) {
  meta_to_pos();
  finalize_meta();
  return g_meta[M_STATUS];
}

EXPORT(gen_moves) i32 gen_moves(i32 from) {
  meta_to_pos();
  if (from < -1 || from > 63) return 0;
  return gen_legal(&g_pos, from, g_moves);
}

EXPORT(make_move) i32 make_move(i32 from, i32 to, i32 promo) {
  meta_to_pos();
  if (from < 0 || from > 63 || to < 0 || to > 63) return 0;
  if (g_meta[M_STATUS] != ST_PLAYING) return 0;
  if (promo < 0 || promo > 6 || promo == PAWN || promo == KING) return 0;
  i32 list[256];
  i32 n = gen_legal(&g_pos, from, list);
  i32 chosen = -1;
  for (i32 i = 0; i < n; i++) {
    i32 m = list[i], mp = move_promo(m);
    if (move_to(m) != to) continue;
    if (mp) {
      i32 want = promo ? promo : QUEEN;
      if (mp != want) continue;
    } else if (promo) continue;
    chosen = m;
    break;
  }
  if (chosen < 0) return 0;
  if (g_undo_sp >= 1024) return 0;
  Undo *u = &g_undo[g_undo_sp++];
  u->prev = g_pos;
  for (i32 i = 0; i < 7; i++) u->last[i] = g_meta[M_LAST_FROM + i];
  MoveInfo mi;
  apply_raw(&g_pos, chosen, &mi);
  pos_to_meta();
  g_meta[M_LAST_FROM] = mi.from;
  g_meta[M_LAST_TO] = mi.to;
  g_meta[M_LAST_FLAGS] = mi.flags;
  g_meta[M_LAST_CAPTURED] = mi.captured;
  g_meta[M_LAST_CAP_SQ] = mi.captured_sq;
  g_meta[M_LAST_PROMO] = mi.promo;
  g_meta[M_LAST_CHECK] = mi.gave_check;
  finalize_meta();
  return 1;
}

EXPORT(undo_move) i32 undo_move(void) {
  if (g_undo_sp <= 0) return 0;
  Undo *u = &g_undo[--g_undo_sp];
  g_pos = u->prev;
  pos_to_meta();
  for (i32 i = 0; i < 7; i++) g_meta[M_LAST_FROM + i] = u->last[i];
  finalize_meta();
  return 1;
}

// ---------- Evaluation and search ----------

static const i32 VAL[7] = {0, 100, 320, 330, 500, 900, 0};
static const i32 PHASE[7] = {0, 0, 1, 1, 2, 4, 0};

static const i32 PST_PAWN[64] = {
   0,  0,  0,  0,  0,  0,  0,  0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
   5,  5, 10, 25, 25, 10,  5,  5,
   0,  0,  0, 20, 20,  0,  0,  0,
   5, -5,-10,  0,  0,-10, -5,  5,
   5, 10, 10,-20,-20, 10, 10,  5,
   0,  0,  0,  0,  0,  0,  0,  0
};
static const i32 PST_KNIGHT[64] = {
 -50,-40,-30,-30,-30,-30,-40,-50,
 -40,-20,  0,  0,  0,  0,-20,-40,
 -30,  0, 10, 15, 15, 10,  0,-30,
 -30,  5, 15, 20, 20, 15,  5,-30,
 -30,  0, 15, 20, 20, 15,  0,-30,
 -30,  5, 10, 15, 15, 10,  5,-30,
 -40,-20,  0,  5,  5,  0,-20,-40,
 -50,-40,-30,-30,-30,-30,-40,-50
};
static const i32 PST_BISHOP[64] = {
 -20,-10,-10,-10,-10,-10,-10,-20,
 -10,  0,  0,  0,  0,  0,  0,-10,
 -10,  0,  5, 10, 10,  5,  0,-10,
 -10,  5,  5, 10, 10,  5,  5,-10,
 -10,  0, 10, 10, 10, 10,  0,-10,
 -10, 10, 10, 10, 10, 10, 10,-10,
 -10,  5,  0,  0,  0,  0,  5,-10,
 -20,-10,-10,-10,-10,-10,-10,-20
};
static const i32 PST_ROOK[64] = {
   0,  0,  0,  0,  0,  0,  0,  0,
   5, 10, 10, 10, 10, 10, 10,  5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
   0,  0,  0,  5,  5,  0,  0,  0
};
static const i32 PST_QUEEN[64] = {
 -20,-10,-10, -5, -5,-10,-10,-20,
 -10,  0,  0,  0,  0,  0,  0,-10,
 -10,  0,  5,  5,  5,  5,  0,-10,
  -5,  0,  5,  5,  5,  5,  0, -5,
   0,  0,  5,  5,  5,  5,  0, -5,
 -10,  5,  5,  5,  5,  5,  0,-10,
 -10,  0,  5,  0,  0,  0,  0,-10,
 -20,-10,-10, -5, -5,-10,-10,-20
};
static const i32 PST_KING_MID[64] = {
 -30,-40,-40,-50,-50,-40,-40,-30,
 -30,-40,-40,-50,-50,-40,-40,-30,
 -30,-40,-40,-50,-50,-40,-40,-30,
 -30,-40,-40,-50,-50,-40,-40,-30,
 -20,-30,-30,-40,-40,-30,-30,-20,
 -10,-20,-20,-20,-20,-20,-20,-10,
  20, 20,  0,  0,  0,  0, 20, 20,
  20, 30, 10,  0,  0, 10, 30, 20
};
static const i32 PST_KING_END[64] = {
 -50,-40,-30,-20,-20,-30,-40,-50,
 -30,-20,-10,  0,  0,-10,-20,-30,
 -30,-10, 20, 30, 30, 20,-10,-30,
 -30,-10, 30, 40, 40, 30,-10,-30,
 -30,-10, 30, 40, 40, 30,-10,-30,
 -30,-10, 20, 30, 30, 20,-10,-30,
 -30,-30,  0,  0,  0,  0,-30,-30,
 -50,-30,-30,-30,-30,-30,-30,-50
};

static const i32 *const PST[7] = {
  0, PST_PAWN, PST_KNIGHT, PST_BISHOP, PST_ROOK, PST_QUEEN, PST_KING_MID
};

static i32 evaluate(const Pos *p) {
  i32 phase = 0, wb = 0, bb = 0, score = 0;
  for (i32 sq = 0; sq < 64; sq++) {
    i32 piece = p->board[sq];
    if (!piece) continue;
    i32 k = kind_of(piece);
    phase += PHASE[k];
    if (k == BISHOP) { if (piece > 0) wb++; else bb++; }
  }
  i32 endgame = phase <= 6;
  for (i32 sq = 0; sq < 64; sq++) {
    i32 piece = p->board[sq];
    if (!piece) continue;
    i32 k = kind_of(piece), color = color_of(piece);
    i32 idx = color == WHITE ? sq : (sq ^ 56);
    i32 pst = (endgame && k == KING) ? PST_KING_END[idx] : PST[k][idx];
    i32 v = VAL[k] + pst;
    if (color == WHITE) score += v; else score -= v;
  }
  if (wb >= 2) score += 28;
  if (bb >= 2) score -= 28;
  return p->turn == WHITE ? score : -score;
}

#define INF 1000000
#define MATE 100000

static i32 s_stop, s_nodes, s_deadline, s_use_time;

static inline void tick(void) {
  s_nodes++;
  if (s_use_time && !s_stop && (s_nodes & 255) == 0 && now_ms() >= s_deadline) s_stop = 1;
}

static i32 order_score(const Pos *p, i32 m) {
  i32 fl = move_flags(m), to = move_to(m), from = move_from(m);
  i32 victim = p->board[to];
  if ((fl & F_EP)) victim = sign_of(p->turn ^ 1) * PAWN;
  i32 s = 0;
  if (victim) s += 10 * VAL[kind_of(victim)] - VAL[kind_of(p->board[from])];
  i32 promo = move_promo(m);
  if (promo) s += VAL[promo] * 8;
  if (fl & (F_CASTLE_K | F_CASTLE_Q)) s += 60;
  return s;
}

static void order_moves(const Pos *p, i32 *moves, i32 n) {
  i32 scores[256];
  for (i32 i = 0; i < n; i++) scores[i] = order_score(p, moves[i]);
  for (i32 i = 1; i < n; i++) {
    i32 m = moves[i], sc = scores[i], j = i - 1;
    while (j >= 0 && scores[j] < sc) {
      moves[j + 1] = moves[j]; scores[j + 1] = scores[j]; j--;
    }
    moves[j + 1] = m; scores[j + 1] = sc;
  }
}

static i32 quiesce(Pos *p, i32 alpha, i32 beta, i32 ply);
static i32 negamax(Pos *p, i32 depth, i32 alpha, i32 beta, i32 ply);

static i32 quiesce(Pos *p, i32 alpha, i32 beta, i32 ply) {
  tick();
  if (s_stop) return 0;
  i32 stand = evaluate(p);
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  if (ply >= 24) return alpha;
  i32 moves[256];
  i32 n = gen_legal(p, -1, moves);
  order_moves(p, moves, n);
  for (i32 i = 0; i < n; i++) {
    i32 m = moves[i], fl = move_flags(m);
    if (!(fl & F_CAPTURE) && !move_promo(m)) continue;
    // Delta pruning: capturing this piece cannot lift a losing stand-pat above alpha.
    if (!move_promo(m)) {
      i32 victim = (fl & F_EP) ? PAWN : kind_of(p->board[move_to(m)]);
      if (stand + VAL[victim] + 200 < alpha) continue;
    }
    Pos q = *p;
    MoveInfo mi;
    apply_raw(&q, m, &mi);
    i32 score = -quiesce(&q, -beta, -alpha, ply + 1);
    if (s_stop) return 0;
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

static i32 negamax(Pos *p, i32 depth, i32 alpha, i32 beta, i32 ply) {
  tick();
  if (s_stop) return 0;
  if (depth <= 0) return quiesce(p, alpha, beta, ply);
  if (p->half >= 100 || insufficient(p->board)) return 0;
  i32 moves[256];
  i32 n = gen_legal(p, -1, moves);
  if (n == 0) return in_check(p, p->turn) ? -MATE + ply : 0;
  order_moves(p, moves, n);
  i32 best = -INF;
  for (i32 i = 0; i < n; i++) {
    Pos q = *p;
    MoveInfo mi;
    apply_raw(&q, moves[i], &mi);
    i32 score = -negamax(&q, depth - 1, -beta, -alpha, ply + 1);
    if (s_stop) return 0;
    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return best;
}

static u32 rng_state = 0x9e3779b9u;
static u32 rng_next(void) {
  u32 x = rng_state;
  x ^= x << 13; x ^= x >> 17; x ^= x << 5;
  rng_state = x;
  return x;
}

EXPORT(ai_best) i32 ai_best(i32 max_depth, i32 time_ms, i32 randomness) {
  meta_to_pos();
  Pos root = g_pos;
  if (max_depth < 1) max_depth = 1;
  if (max_depth > 6) max_depth = 6;
  i32 root_moves[256];
  i32 nr = gen_legal(&root, -1, root_moves);
  if (nr == 0) return -1;
  order_moves(&root, root_moves, nr);
  i32 scores[256];
  for (i32 i = 0; i < nr; i++) scores[i] = -INF;
  i32 best_move = root_moves[0], best_score = -INF;
  s_use_time = time_ms > 0;
  i32 start = s_use_time ? now_ms() : 0;
  s_deadline = start + time_ms;
  s_stop = 0;
  s_nodes = 0;
  rng_state = (u32)now_ms() ^ (u32)(nr * 2654435761u) ^ 0x85ebca6bu;
  if (!rng_state) rng_state = 1;

  for (i32 depth = 1; depth <= max_depth; depth++) {
    i32 iter_scores[256];
    i32 iter_best = -1, iter_best_score = -INF;
    i32 completed = 1;
    for (i32 i = 0; i < nr; i++) {
      Pos q = root;
      MoveInfo mi;
      apply_raw(&q, root_moves[i], &mi);
      i32 score = -negamax(&q, depth - 1, -INF, INF, 1);
      if (s_stop) { completed = 0; break; }
      iter_scores[i] = score;
      if (score > iter_best_score) { iter_best_score = score; iter_best = i; }
    }
    if (completed && iter_best >= 0) {
      // Put the best root move first for the next iteration and keep aligned scores.
      i32 bm = root_moves[iter_best], bs = iter_scores[iter_best];
      root_moves[iter_best] = root_moves[0]; iter_scores[iter_best] = iter_scores[0];
      root_moves[0] = bm; iter_scores[0] = bs;
      for (i32 i = 0; i < nr; i++) scores[i] = iter_scores[i];
      best_move = bm; best_score = bs;
    }
    if (s_use_time && now_ms() >= s_deadline) break;
    if (best_score > MATE - 1000) break;
  }

  if (randomness > 0 && nr > 1) {
    i32 chosen = best_move, count = 0;
    for (i32 i = 0; i < nr; i++) {
      if (scores[i] >= best_score - randomness) {
        count++;
        if ((i32)(rng_next() % (u32)count) == 0) chosen = root_moves[i];
      }
    }
    best_move = chosen;
  }
  return best_move;
}

EXPORT(eval_current) i32 eval_current(void) {
  meta_to_pos();
  return evaluate(&g_pos);
}

static u32 perft_rec(Pos *p, i32 depth) {
  if (depth <= 0) return 1;
  i32 moves[256];
  i32 n = gen_legal(p, -1, moves);
  if (depth == 1) return (u32)n;
  u32 total = 0;
  for (i32 i = 0; i < n; i++) {
    Pos q = *p;
    MoveInfo mi;
    apply_raw(&q, moves[i], &mi);
    total += perft_rec(&q, depth - 1);
  }
  return total;
}

EXPORT(perft) i32 perft(i32 depth) {
  meta_to_pos();
  if (depth < 0) return 0;
  Pos p = g_pos;
  return (i32)perft_rec(&p, depth);
}

EXPORT(search_nodes) i32 search_nodes(void) { return s_nodes; }
