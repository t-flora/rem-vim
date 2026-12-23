/**
 * Pure, SDK-free helpers for the adapter — everything here is plain data math
 * so the unit suite can cover it directly (adapter.ts itself can only be
 * exercised live). The RichTextInterface import is type-only (erased at
 * runtime), so this module stays loadable outside the plugin sandbox.
 */
import type { RichTextInterface } from '@remnote/plugin-sdk';
import { ATOMIC_CH } from '../engine/motions';
import type { Mode, VimState } from '../engine/types';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Flatten RemNote rich text into the MODEL-SPACE string the engine reasons
 * about. The invariant (probed live 2026-07-08 on RemNote 1.26.30): the
 * result's UTF-16 length equals RemNote's own rich-text offset space — the
 * space `editor.selectText` ranges and `getSelection().range` are measured
 * in. Concretely:
 *
 *   - plain string segments and `{i:'m'}` text runs count their UTF-16 units
 *     (an emoji inside text is 2 units in both spaces);
 *   - every OTHER element (rem reference `q`, image `i`, LaTeX `x`, audio,
 *     card delimiter, …) is ATOMIC: RemNote gives it exactly 2 units, so it
 *     becomes the single astral placeholder ATOMIC_CH (2 units, 1 code
 *     point — one caret stop, which is also what `moveCaret` counts).
 *
 * The old approach (`richText.toString`, which expands a reference to its
 * full display name) shifted every offset right of the element by
 * name-length − 2: motions and deletes on formatted lines hit the wrong
 * characters, and the engine believed the line was longer than the editor
 * did. That was the user-visible "cursor thinks it's at EOL / chaos on
 * formatted lines" instability.
 */
export function flattenRich(rich: RichTextInterface | undefined | null): string {
  if (!rich) return '';
  let out = '';
  for (const el of rich) {
    if (typeof el === 'string') out += el;
    else if (el.i === 'm') out += el.text ?? '';
    else out += ATOMIC_CH;
  }
  return out;
}

/**
 * Strip atomic-element placeholders from text about to be INSERTED as plain
 * text (charwise `p`, the copyText reinsert path). A chip can't be recreated
 * from its placeholder — inserting the literal private-use char would put
 * garbage in the document. The whole-line register (dd/yy) keeps full rich
 * text and is unaffected; only charwise registers lose atomic elements,
 * which is documented as a known limitation.
 */
export function sanitizeInsert(text: string): string {
  return text.split(ATOMIC_CH).join('');
}

/**
 * Clip a wildmenu label to `max` code points, appending an ellipsis. The
 * command-line badge renders suggestions via CSS `content` with
 * `white-space: pre` (so multi-line stacking via literal `\A` works) and no
 * `text-overflow` can apply to that — a single very long Rem name/text would
 * otherwise push the badge off-screen. Truncate at the string level instead.
 */
export function truncateLabel(s: string, max = 60): string {
  return [...s].length > max ? [...s].slice(0, max).join('') + '…' : s;
}

/**
 * Infer the caret position after `pre` changed into `fresh`: find the common
 * prefix/suffix and put the caret at the end of the changed region (which is
 * where typing/deleting leaves it). If nothing changed, keep `fallback`.
 */
export function diffCaret(pre: string, fresh: string, fallback: number): number {
  if (pre === fresh) return clamp(fallback, 0, fresh.length);
  let p = 0;
  const maxP = Math.min(pre.length, fresh.length);
  while (p < maxP && pre[p] === fresh[p]) p++;
  let s = 0;
  const maxS = Math.min(pre.length - p, fresh.length - p);
  while (s < maxS && pre[pre.length - 1 - s] === fresh[fresh.length - 1 - s]) s++;
  return clamp(fresh.length - s, 0, fresh.length);
}

/**
 * Wrap `idx` by `dir` steps within `[0, len)`, vim tab-cycle style: past the
 * last index comes back to 0, before 0 comes back to the last. Used by
 * pane-focus cycling (Ctrl-H/Ctrl-L, Ctrl-W h/l) via `cyclePaneId` below.
 * Returns `idx` unchanged when `len` is 0 (nothing to wrap into).
 */
export function wrapIndex(len: number, idx: number, dir: -1 | 1): number {
  if (len <= 0) return idx;
  return (idx + dir + len) % len;
}

/**
 * The pane id `dir` steps away from `currentId` in `ids` (RemNote's flat
 * `getOpenPaneIds()` order), wrapping around at the ends. `undefined` when
 * there's nothing to cycle to (fewer than 2 panes). `currentId` not being
 * found in `ids` (shouldn't happen live) falls back to index 0 rather than
 * throwing.
 */
export function cyclePaneId(ids: string[], currentId: string, dir: -1 | 1): string | undefined {
  if (ids.length < 2) return undefined;
  const idx = Math.max(0, ids.indexOf(currentId));
  return ids[wrapIndex(ids.length, idx, dir)];
}

export interface SettleOpts {
  /** Extra confirmation reads after the first (default 3). */
  rounds?: number;
  /** Pause between reads (default 40 ms). */
  delayMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Read a lagging async source until two consecutive reads AGREE (bounded).
 * RemNote's editor read API can return text from a keystroke or two ago
 * right after native typing or an SDK edit — a single read at a mode
 * boundary can capture a truncated line, and every later offset computation
 * inherits the error ("cursor believes it is at the end of the line while
 * characters remain"). Agreement between two reads ~40 ms apart is the
 * cheapest observable signal that the editor has flushed.
 */
export async function settleRead<T>(
  read: () => Promise<T>,
  equals: (a: T, b: T) => boolean,
  opts: SettleOpts = {}
): Promise<T> {
  const {
    rounds = 3,
    delayMs = 40,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  } = opts;
  let prev = await read();
  for (let i = 0; i < rounds; i++) {
    await sleep(delayMs);
    const next = await read();
    if (equals(prev, next)) return next;
    prev = next;
  }
  return prev;
}

/**
 * Resolve the focused line's text after leaving insert mode. If no
 * `EditorTextEdited` event fired while insert mode was active, that's
 * independent proof nothing was typed — skip reading the editor entirely (no
 * network/IPC round trip to confirm something already certain, the fix for
 * the reported Insert→Normal switching delay). Otherwise read until it
 * settles, and if the settled value looks unchanged, give it one more,
 * longer-spaced confirmation read — a slow flush and "truly nothing changed"
 * are indistinguishable from a single read.
 */
export async function reconcileInsertText(
  pre: string,
  sawEdit: boolean,
  readLine: () => Promise<string | null>,
  opts: SettleOpts = {}
): Promise<string | null> {
  if (!sawEdit) return pre;
  let fresh = await settleRead(readLine, (a, b) => a === b, opts);
  if (fresh === pre) {
    fresh = await settleRead(readLine, (a, b) => a === b, { ...opts, rounds: 1, delayMs: 120 });
  }
  return fresh;
}

/**
 * Where should the caret land after `pre` became `fresh` on leaving insert
 * mode? Prefer a real DOM caret read when available (native mode only, see
 * `domCaret.ts`); otherwise infer it from the text diff.
 */
export function resolveInsertCaret(domCaret: number | null, pre: string, fresh: string, fallback: number): number {
  return clamp(domCaret ?? diffCaret(pre, fresh, fallback), 0, fresh.length);
}

/** A jumplist/mark entry: the target Rem plus which document was open in the
 * pane when it was recorded. `docId` is what makes a cross-document Ctrl-O
 * or mark-jump reopen the Rem's *actual* prior document — walking `.parent`
 * up from the target after the fact can't recover this (it has no principled
 * stopping point short of the true tree root, which over-shoots past any
 * document nested inside a folder-like parent — DEVELOPMENT.md round 5b/5c).
 */
export interface JumpEntry {
  id: string;
  docId?: string;
}

export interface JumpStepResult {
  jumps: JumpEntry[];
  jumpPos: number;
  /** The entry to focus, or `undefined` if this hop is a no-op (list
   * exhausted in that direction, or the target is already where we are). */
  target: JumpEntry | undefined;
}

/**
 * Pure jumplist stack transition for Ctrl-O (`dir: -1`) / Ctrl-I (`dir: 1`).
 * Mirrors vim's model: `jumpPos === jumps.length` means "at the live end,"
 * not currently browsing history. The first Ctrl-O off the live end stashes
 * `cur` as a new entry (so Ctrl-I can return to it) before stepping back —
 * callers should only resolve `docId` (an SDK call) when that branch is
 * actually about to run, i.e. `dir === -1 && jumpPos === jumps.length`.
 */
export function computeJumpStep(
  jumps: readonly JumpEntry[],
  jumpPos: number,
  dir: -1 | 1,
  cur: string | undefined,
  docId: string | undefined
): JumpStepResult {
  let nextJumps = jumps as JumpEntry[];
  let nextPos = jumpPos;
  if (dir === -1) {
    if (jumpPos === jumps.length) {
      if (cur && jumps[jumps.length - 1]?.id !== cur) {
        nextJumps = [...jumps, { id: cur, docId }];
      }
      // Clamped: an empty list with no `cur` to stash (focus lost) would
      // otherwise leave `nextPos` at -1, permanently wedging every future
      // hop (recordJump's `slice(0, jumpPos)` degrades gracefully on -1, but
      // there'd never be a way back to a positive position without a fresh
      // jump being recorded first).
      nextPos = Math.max(0, nextJumps.length - 1);
      if (nextPos > 0 && nextJumps[nextPos]?.id === cur) nextPos--;
    } else if (jumpPos > 0) {
      nextPos = jumpPos - 1;
    } else {
      return { jumps: nextJumps, jumpPos, target: undefined };
    }
  } else {
    if (jumpPos >= jumps.length - 1) return { jumps: nextJumps, jumpPos, target: undefined };
    nextPos = jumpPos + 1;
  }
  const target = nextJumps[nextPos];
  return {
    jumps: nextJumps,
    jumpPos: nextPos,
    target: target && target.id !== cur ? target : undefined,
  };
}

/**
 * Is `remId` among a document's descendant ids? `descendantIds` is
 * `undefined` when the document Rem itself couldn't be resolved (vanished
 * mid-check) — treated as "yes, don't block the walk", the same
 * fail-open default `isInFocusedDocument` uses for every inconclusive case,
 * since the cost of a wrong "yes" here is just falling through to the
 * (already correct, just slower) `walkCaretTo` attempt.
 */
export function isDescendantAmong(remId: string, descendantIds: string[] | undefined): boolean {
  return descendantIds === undefined || descendantIds.includes(remId);
}

/**
 * Should Escape currently be stolen? Idle normal mode (no operator/pending/
 * count in flight) releases it so RemNote's own Ctrl-P/Ctrl-K palette can see
 * the Escape a user presses to close it; any other state needs Escape
 * captured (to leave insert mode, cancel a pending operator, etc).
 */
export function isEscapeWanted(state: Pick<VimState, 'mode' | 'op' | 'pending' | 'count' | 'opCount'>): boolean {
  const idle =
    state.mode === 'normal' &&
    state.op === null &&
    state.pending.p === 'none' &&
    state.count === '' &&
    state.opCount === '';
  return !idle;
}

export type StrayEditFallout = 'ignore' | 'markInsertEdit' | 'resetPending';

/**
 * Classify an `EditorTextEdited` event that WE didn't cause (`processing` is
 * false): a key normal mode doesn't steal (keymap.ts) reached the document
 * as literal text while the engine still believes nothing changed.
 *   - insert mode: the typed text is normal — no engine state to fix, just
 *     remember an edit happened (reconcileAfterInsert skips a redundant read
 *     when nothing was typed).
 *   - command mode: the command-line isn't Rem text; irrelevant here.
 *   - anything else: a stray edit landed while the engine thought it owned
 *     every keystroke — the model and any in-flight pending command (e.g. `r`
 *     waiting for its replacement char) are now stale.
 */
export function classifyStrayEdit(mode: Mode, processing: boolean): StrayEditFallout {
  if (processing) return 'ignore';
  if (mode === 'insert') return 'markInsertEdit';
  if (mode === 'command') return 'ignore';
  return 'resetPending';
}

export type UndoDecision = 'structuralRevert' | 'nativeUndo';
export type RedoDecision = 'structuralReapply' | 'nativeRedo';

/**
 * `u` after a grouped structural op (paste-subtree / mass indent-outdent):
 * revert it in one step via `structuralOp` rather than counting native
 * undo-history entries (RemNote's real granularity turned out finer than
 * "one native undo per Rem touched" — the counted approach this replaced
 * never fully reversed the operation; see DEVELOPMENT.md round 1→2).
 */
export function decideUndo(hasStructuralOp: boolean, structuralApplied: boolean): UndoDecision {
  return hasStructuralOp && structuralApplied ? 'structuralRevert' : 'nativeUndo';
}

/** The `redo` twin of `decideUndo` — reapply only undoes-the-undo once. */
export function decideRedo(hasStructuralOp: boolean, structuralApplied: boolean): RedoDecision {
  return hasStructuralOp && !structuralApplied ? 'structuralReapply' : 'nativeRedo';
}

export interface RetryOpts {
  /** Total attempts, including the first (default 5). */
  attempts?: number;
  /** Pause between a failed attempt and the next (default 80 ms). */
  delayMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Retry an async boolean-returning operation until it succeeds or the
 * attempt budget is exhausted, pausing between failures. Right after a pane
 * navigates to a brand-new document (`window.openRem`), `moveCaretVertical`
 * silently no-ops for the first several calls — the editor hasn't finished
 * mounting yet — so a single `walkCaretTo` attempt right after `openRem`
 * reads as "hit a boundary instantly" and strands the caret on the document
 * title (see `walkToTarget`'s doc comment and DEVELOPMENT.md round 5d).
 */
export async function retryUntilTrue(op: () => Promise<boolean>, opts: RetryOpts = {}): Promise<boolean> {
  const { attempts = 5, delayMs = 80, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = opts;
  for (let i = 0; i < attempts; i++) {
    if (await op()) return true;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}

/**
 * Walk `getParentId` up from `startId` to the top-level id with no parent
 * (capped). Used as a last-resort fallback when a jumplist/mark entry has no
 * recorded `docId` (e.g. set before that tracking existed) — walking all the
 * way to the true tree root is a worse answer than the recorded `docId`
 * would have been (it can overshoot past a document nested inside a
 * folder-like parent, landing on the workspace root instead — round 5b/5c),
 * but it degrades gracefully rather than failing outright.
 */
export async function walkToRoot(
  startId: string,
  getParentId: (id: string) => Promise<string | undefined>,
  maxHops = 100
): Promise<string> {
  let cur = startId;
  for (let hop = 0; hop < maxHops; hop++) {
    const parent = await getParentId(cur);
    if (!parent) return cur;
    cur = parent;
  }
  return cur;
}

/** Moving the caret one screen row at a time and seeing where it landed. */
export interface RowWalkIO {
  /** Move the caret one screen row (a no-op at the document boundary). */
  step(dir: -1 | 1): Promise<void>;
  /** The focused bullet's id. */
  rowId(): Promise<string | undefined>;
  /** The caret's screen y, when RemNote reports it. */
  caretTop?(): Promise<number | undefined>;
}

/**
 * Consecutive steps that change neither the bullet nor the caret's screen
 * position before `stepBullet` calls it the document boundary. More than one,
 * because a view scrolling along inside a wrapped bullet looks the same.
 */
const STUCK_LIMIT = 4;

/**
 * Move the caret to the next BULLET in `dir`. moveCaretVertical moves by
 * screen row, so a bullet that wraps over N rows takes up to N steps to leave;
 * "same bullet as before" alone does not mean the document ended.
 *
 * Returns the new bullet's id, `from` when there is no further bullet, or
 * undefined when no editor is focused. A bullet that takes one step — the
 * common case — costs no extra round trips.
 */
export async function stepBullet(
  io: RowWalkIO,
  dir: -1 | 1,
  from: string | undefined,
  stuckLimit = STUCK_LIMIT
): Promise<string | undefined> {
  let top: number | undefined;
  let stuck = 0;
  for (let rows = 0; rows < 500; rows++) {
    await io.step(dir);
    const id = await io.rowId();
    if (!id || id !== from) return id;
    const now = await io.caretTop?.();
    if (now !== undefined && top !== undefined && now !== top) stuck = 0;
    else if (++stuck >= stuckLimit) return from;
    top = now;
  }
  return from;
}

/**
 * Walk the live caret toward `targetId`, trying `firstDir` then the other
 * way, stopping the moment the target is focused or a direction runs out of
 * bullets (the document boundary, or the post-`openRem` mount race described
 * on `retryUntilTrue`). Every hop needs an exact-match check here — unlike
 * `walkToBoundary`, this can't batch steps between checks without risking
 * silently walking straight past the target.
 */
export async function walkToTarget(
  targetId: string,
  firstDir: -1 | 1,
  io: RowWalkIO,
  maxHopsPerDir = 60
): Promise<boolean> {
  let cur = await io.rowId();
  if (cur === targetId) return true;
  for (const dir of [firstDir, -firstDir] as (-1 | 1)[]) {
    for (let i = 0; i < maxHopsPerDir; i++) {
      const id = await stepBullet(io, dir, cur);
      if (id === targetId) return true;
      if (!id || id === cur) break;
      cur = id;
    }
  }
  return false;
}

export interface BoundaryWalkOpts {
  /** Blind steps taken between boundary checks (default 20). */
  batch?: number;
  /** Total step budget (default 2000). */
  maxHops?: number;
}

/**
 * Walk to a BOUNDARY (document start/end), not a specific target — so unlike
 * `walkToTarget`, batching steps between checks is safe: overshooting a
 * boundary is a no-op (there's nothing past it to skip over), whereas
 * checking after every single step (the original `gg`/`G` implementation)
 * cost 2 round trips per hop and was visibly slow on long documents
 * (DEVELOPMENT.md round 4).
 */
export async function walkToBoundary(
  step: () => Promise<void>,
  check: () => Promise<string | undefined>,
  opts: BoundaryWalkOpts = {}
): Promise<void> {
  const { batch = 20, maxHops = 2000 } = opts;
  let prevId: string | undefined;
  for (let i = 0; i < maxHops; i += batch) {
    for (let k = 0; k < batch; k++) await step();
    const id = await check();
    if (!id || id === prevId) return;
    prevId = id;
  }
}

/** The focused row as `walkParagraph` sees it. */
export interface ParagraphRow {
  id: string;
  empty: boolean;
}

/**
 * `{`/`}`: step the caret one row at a time until it reaches the `count`-th
 * paragraph boundary — an empty bullet that follows at least one non-empty
 * row (vim skips a run of blank lines before it starts counting). Stops at
 * the document boundary when there is no such bullet.
 *
 * `step` must not move past a boundary (moveCaretVertical is a no-op
 * there). A wrapped bullet takes several steps to leave: see `stepBullet`,
 * whose boundary rule this shares.
 */
export async function walkParagraph(
  step: () => Promise<void>,
  read: () => Promise<ParagraphRow | undefined>,
  count: number,
  opts: {
    stuckLimit?: number;
    maxHops?: number;
    caretTop?: () => Promise<number | undefined>;
  } = {}
): Promise<void> {
  const { stuckLimit = STUCK_LIMIT, maxHops = 2000, caretTop } = opts;
  let row = await read();
  if (!row) return;
  let hops = 0;
  for (let c = 0; c < count; c++) {
    let seenText = !row.empty;
    for (;;) {
      if (hops++ >= maxHops) return;
      let next: ParagraphRow | undefined;
      await stepBullet(
        { step, rowId: async () => (next = await read())?.id, caretTop },
        1, // `step` is already directional
        row.id,
        stuckLimit
      );
      if (!next || next.id === row.id) return; // document boundary
      row = next;
      if (row.empty && seenText) break;
      if (!row.empty) seenText = true;
    }
  }
}

// ------------------------------------------------------------ zt / zz / zb

/** The caret line's vertical extent in viewport px. */
export interface LineRect {
  top: number;
  bottom: number;
}

/** What `alignCaretRow` can do: move the caret a line and look at it. */
export interface ScrollIO {
  step(dir: -1 | 1): Promise<void>;
  /** The caret line's rect, or undefined if unknown. */
  caretRect(): Promise<LineRect | undefined>;
  /** The focused bullet's id. */
  rowId(): Promise<string | undefined>;
}

/** What `alignCaretRow` has learned about the view, kept between calls. */
export interface ViewGeometry {
  /** Where RemNote parks a line it scrolls into view: top edge / bottom edge. */
  topPin?: number;
  bottomPin?: number;
}

export const newViewGeometry = (): ViewGeometry => ({});

export type AlignResult = 'ok' | 'partial' | 'unavailable';

/** px of slack when comparing edges. */
const EPS = 2;

/**
 * The edge that leads when walking `dir`: the bottom going down, the top
 * going up. When the view scrolls, RemNote parks that edge just inside the
 * screen.
 */
const lead = (r: LineRect, dir: -1 | 1) => (dir > 0 ? r.bottom : r.top);
const height = (r: LineRect) => r.bottom - r.top;

/**
 * How far the view scrolled during one step from `r` to `r2`. Without a
 * scroll the leading edge advances by the new line's height; whatever it
 * fell short by, the view scrolled. (Gaps between bullets make this an
 * underestimate, which only means walking a little further.)
 */
const scrolledBy = (r: LineRect, r2: LineRect, dir: -1 | 1) =>
  Math.max(0, height(r2) - (lead(r2, dir) - lead(r, dir)) * dir);

interface WalkOut {
  /** Steps taken (some may have moved nothing, at a document boundary). */
  steps: number;
  /** Steps taken before the caret left its starting bullet (wrapped lines). */
  prefix: number;
  /** A long run of steps moved nothing: the document start/end. */
  boundary: boolean;
  /** The leading edge of a line the view scrolled to (exactly at the edge). */
  pinned?: number;
  /** px the view scrolled, over this many steps. */
  scrolled: number;
  scrollSteps: number;
}

/**
 * A step that changes neither the bullet nor the caret's screen position is
 * either the document boundary or a scroll inside a wrapped bullet — they
 * look the same. This many in a row means the boundary.
 */
const BOUNDARY_RUN = 12;

/** Step `dir` until the view has scrolled `need` px or the document ends. */
async function walkScrolling(io: ScrollIO, dir: -1 | 1, need: number, maxSteps: number): Promise<WalkOut> {
  let r = await io.caretRect();
  const startId = await io.rowId();
  let id = startId;
  let steps = 0;
  let prefix: number | undefined;
  let scrolled = 0;
  let scrollSteps = 0;
  let run = 0;
  let pinned: number | undefined;
  while (steps < maxSteps && scrolled < need) {
    await io.step(dir);
    steps++;
    const r2 = await io.caretRect();
    if (!r || !r2) break;
    // The bullet id only matters for a step that looked like a no-op, and
    // for counting the starting bullet's own wrapped lines.
    const flat = Math.abs(lead(r2, dir) - lead(r, dir)) <= EPS;
    const id2 = flat || prefix === undefined ? await io.rowId() : undefined;
    if (flat && id2 === id) {
      // boundary or a scroll inside a wrapped bullet: credit it once something moves
      if (++run >= BOUNDARY_RUN) {
        return { steps, prefix: prefix ?? steps - run, boundary: true, pinned, scrolled, scrollSteps };
      }
      continue;
    }
    if (run) {
      scrolled += run * height(r);
      scrollSteps += run;
      pinned = lead(r, dir);
      run = 0;
    }
    if (prefix === undefined && id2 !== startId) prefix = steps - 1;
    if (id2 !== undefined) id = id2;
    const sc = scrolledBy(r, r2, dir);
    if (sc > EPS) {
      scrolled += sc;
      scrollSteps++;
      pinned = lead(r2, dir);
    }
    r = r2;
  }
  // stopped mid-run (step limit): those steps may have moved nothing
  return { steps, prefix: prefix ?? steps - run, boundary: run > 0, pinned, scrolled, scrollSteps };
}

/**
 * Walk back to where `out` started. Without a boundary every step moved, so
 * retrace them blind; otherwise go by the starting bullet's id, then `prefix`
 * more steps for its wrapped lines. `aligned` = the last step scrolled the
 * view, i.e. the line is parked at the edge.
 */
async function walkBack(
  io: ScrollIO,
  dir: -1 | 1,
  startId: string | undefined,
  out: WalkOut
): Promise<{ aligned: boolean; rect: LineRect | undefined }> {
  let r: LineRect | undefined;
  let aligned = false;
  const stepOnce = async () => {
    r ??= await io.caretRect();
    await io.step(dir);
    const r2 = await io.caretRect();
    aligned = !!r && !!r2 && scrolledBy(r, r2, dir) > EPS;
    r = r2;
  };
  if (!out.boundary) {
    for (let i = 0; i < out.steps - 1; i++) await io.step(dir);
    if (out.steps > 0) await stepOnce();
  } else {
    for (let i = 0; i < out.steps + 2 && (await io.rowId()) !== startId; i++) await stepOnce();
    for (let i = 0; i < out.prefix; i++) await stepOnce();
  }
  return { aligned, rect: r ?? (await io.caretRect()) };
}

/**
 * vim's zt / zz / zb without a scroll API. RemNote scrolls the caret into
 * view minimally (just inside the edge it crossed), so:
 * - top: walk down until the caret's line has scrolled off the top, then
 *   walk back — arriving from below parks it exactly at the top edge;
 * - bottom: the mirror image;
 * - center: walk off and back by the measured distance to the middle,
 *   re-measuring after each round trip.
 * The caret always ends on the line it started on. `geo` caches where the
 * edges are between calls.
 */
export async function alignCaretRow(
  io: ScrollIO,
  where: 'top' | 'center' | 'bottom',
  geo: ViewGeometry,
  opts: { screenHeight?: number; maxSteps?: number } = {}
): Promise<AlignResult> {
  const maxSteps = opts.maxSteps ?? 300;
  const screen = opts.screenHeight ?? 2000;
  if (where === 'center') return alignCenter(io, geo, opts);
  const r0 = await io.caretRect();
  if (!r0) return 'unavailable';
  let r: LineRect = r0;
  const away: -1 | 1 = where === 'top' ? 1 : -1;
  for (let round = 0; round < 3; round++) {
    // scroll needed for the line to pass the edge it should end at
    const need: number =
      where === 'top'
        ? r.bottom - (geo.topPin ?? 0) + EPS
        : (geo.bottomPin ?? screen) - r.top + EPS;
    const startId = await io.rowId();
    const out: WalkOut = await walkScrolling(io, away, need, maxSteps);
    if (out.pinned !== undefined) {
      if (where === 'top') geo.bottomPin = out.pinned;
      else geo.topPin = out.pinned;
    }
    const back: { aligned: boolean; rect: LineRect | undefined } = await walkBack(io, (-away) as -1 | 1, startId, out);
    if (back.aligned && back.rect) {
      if (where === 'top') geo.topPin = back.rect.top;
      else geo.bottomPin = back.rect.bottom;
      return 'ok';
    }
    if (out.boundary || out.steps === 0 || !back.rect) return 'partial';
    // under-scrolled — maybe the remembered edge is stale (window resized):
    // forget it and try again from where the line is now
    if (where === 'top') geo.topPin = undefined;
    else geo.bottomPin = undefined;
    r = back.rect;
  }
  return 'partial';
}

async function alignCenter(
  io: ScrollIO,
  geo: ViewGeometry,
  opts: { screenHeight?: number; maxSteps?: number }
): Promise<AlignResult> {
  const maxSteps = opts.maxSteps ?? 300;
  // Both edges are needed; a zt (or zb) round trip learns them.
  for (let i = 0; i < 2 && (geo.topPin === undefined || geo.bottomPin === undefined); i++) {
    const res = await alignCaretRow(io, geo.topPin === undefined ? 'top' : 'bottom', geo, opts);
    if (res === 'unavailable') return res;
  }
  if (geo.topPin === undefined || geo.bottomPin === undefined) return 'partial';
  const target = (geo.topPin + geo.bottomPin) / 2;
  // actual scroll / measured scroll (bullet gaps make the measure low)
  let ratio = 1;
  // the view scrolls a line per step, so "centered" means within half of that
  let quantum = 0;
  let prevAbs = Infinity;
  for (let round = 0; ; round++) {
    const r = await io.caretRect();
    if (!r) return 'unavailable';
    const d = (r.top + r.bottom) / 2 - target;
    if (Math.abs(d) <= Math.max(height(r), quantum) / 2 + EPS) return 'ok';
    // no closer than last round: as centered as whole-line scrolling allows
    if (Math.abs(d) >= prevAbs - EPS) return 'ok';
    if (round === 5) return 'partial';
    prevAbs = Math.abs(d);
    // below the middle: scroll the content up (walk down and back)
    const away: -1 | 1 = d > 0 ? 1 : -1;
    const startId = await io.rowId();
    const out = await walkScrolling(io, away, (Math.abs(d) - height(r) / 2) / ratio, maxSteps);
    if (out.pinned !== undefined) {
      if (away > 0) geo.bottomPin = out.pinned;
      else geo.topPin = out.pinned;
    }
    const back = await walkBack(io, (-away) as -1 | 1, startId, out);
    if (out.scrolled <= EPS || !back.rect) return 'partial'; // nothing scrolled: document edge
    const moved = Math.abs((back.rect.top + back.rect.bottom) / 2 - target - d);
    if (moved > EPS) ratio = Math.min(4, Math.max(0.5, moved / out.scrolled));
    if (out.scrollSteps > 0) quantum = moved / out.scrollSteps;
  }
}

// ------------------------------------------------------------ search

/** One document unit to search: a Rem id and its flattened line text. */
export interface SearchUnit {
  id: string;
  text: string;
}

/** A single match's location: which Rem, and the char range within it. */
export interface SearchMatch {
  id: string;
  start: number;
  end: number;
}

export type SearchOutcome =
  | { ok: true; match: SearchMatch; wrapped: boolean }
  | { ok: false; reason: 'empty' | 'badPattern' | 'noMatch' };

/**
 * Find the next (`dir: 1`) or previous (`dir: -1`) match of `pattern` — a
 * plain JS regex source, case-sensitive, consistent with `:g`/`:s`'s own
 * `new RegExp(pat)` convention — across a whole document's flattened Rem
 * texts, scanning forward/backward from just after/before
 * `(fromId, fromOffset)` and wrapping around the document boundary like
 * vim's `wrapscan`. Always progresses to the NEXT hit, never re-reports the
 * position already standing on — matching real vim, where searching for the
 * word under the cursor moves you off it (`n`/the prev-match key rely on
 * this to actually advance on repeat, and the initial `space<pattern><CR>`
 * submit reuses the exact same call for consistency).
 *
 * `units` must already be in TOP-TO-BOTTOM document order (what the
 * adapter's whole-document Rem enumeration produces); this function does no
 * Rem/SDK work itself, so every branch is exhaustively unit-testable against
 * a synthetic unit list. `fromId` not found among `units` (e.g. the focused
 * Rem is the document root itself, not one of its own descendants) is
 * treated as "positioned before the very first unit" — a forward search
 * then starts from the top, a backward one wraps immediately to the bottom.
 */
export function findSearchMatch(
  units: readonly SearchUnit[],
  fromId: string | undefined,
  fromOffset: number,
  pattern: string,
  dir: 1 | -1
): SearchOutcome {
  if (!pattern) return { ok: false, reason: 'empty' };
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'g');
  } catch {
    return { ok: false, reason: 'badPattern' };
  }
  if (units.length === 0) return { ok: false, reason: 'noMatch' };

  interface Hit {
    unitIdx: number;
    start: number;
    end: number;
  }
  const hits: Hit[] = [];
  units.forEach((u, unitIdx) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(u.text))) {
      hits.push({ unitIdx, start: m.index, end: m.index + m[0].length });
      // Zero-width matches (e.g. `x*`) would otherwise loop forever at the
      // same lastIndex.
      if (m[0].length === 0) re.lastIndex++;
    }
  });
  if (hits.length === 0) return { ok: false, reason: 'noMatch' };

  // -1 (not -Infinity clamped to 0!) when fromId isn't among units at all —
  // "positioned before the very first unit": every hit counts as forward of
  // it (so a forward search never reports a spurious wrap), and none counts
  // as behind it (so a backward search wraps straight to the last hit).
  // Clamping to 0 instead would wrongly compare a match AT unit 0 against
  // `fromOffset` as if we were really standing inside unit 0.
  const startIdx = units.findIndex((u) => u.id === fromId);
  const toMatch = (h: Hit): SearchMatch => ({ id: units[h.unitIdx].id, start: h.start, end: h.end });

  if (dir === 1) {
    const isAfter = (h: Hit) =>
      startIdx === -1 || h.unitIdx > startIdx || (h.unitIdx === startIdx && h.start > fromOffset);
    const forward = hits.find(isAfter);
    return { ok: true, match: toMatch(forward ?? hits[0]), wrapped: !forward };
  }
  const isBefore = (h: Hit) =>
    startIdx !== -1 && (h.unitIdx < startIdx || (h.unitIdx === startIdx && h.start < fromOffset));
  let backward: Hit | undefined;
  for (let i = hits.length - 1; i >= 0; i--) {
    if (isBefore(hits[i])) {
      backward = hits[i];
      break;
    }
  }
  return { ok: true, match: toMatch(backward ?? hits[hits.length - 1]), wrapped: !backward };
}

/** Thrown (as a rejection) when an SDK call got no answer in time. */
export class SdkTimeoutError extends Error {}

/**
 * Wrap a plugin SDK object so every namespace method (`plugin.editor.cut()`…)
 * rejects after `ms` instead of staying pending forever. Keys are handled one
 * at a time, so a single unanswered call would otherwise stop vim until the
 * plugin is reloaded. Methods on returned Rem objects are not covered.
 */
export function withCallTimeouts<T extends object>(plugin: T, ms: number): T {
  const guard = (name: string, p: PromiseLike<unknown>) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new SdkTimeoutError(`plugin.${name} did not answer in ${ms} ms`)),
        ms
      );
      p.then(
        (v) => (clearTimeout(timer), resolve(v)),
        (e) => (clearTimeout(timer), reject(e))
      );
    });
  const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null;
  // The proxies stand in front of empty objects, so `get` is free to return
  // wrapped values whatever the real properties' descriptors say.
  const wrapNamespace = (name: string, ns: object) =>
    new Proxy({} as object, {
      get: (_, prop) => {
        const v = (ns as Record<PropertyKey, unknown>)[prop];
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          const out = v.apply(ns, args);
          return isObject(out) && typeof (out as { then?: unknown }).then === 'function'
            ? guard(`${name}.${String(prop)}`, out as PromiseLike<unknown>)
            : out;
        };
      },
    });
  const namespaces = new Map<PropertyKey, { raw: object; wrapped: object }>();
  return new Proxy({} as T, {
    get: (_, prop) => {
      const v = (plugin as Record<PropertyKey, unknown>)[prop];
      if (!isObject(v)) return v;
      let ns = namespaces.get(prop);
      if (ns?.raw !== v) namespaces.set(prop, (ns = { raw: v, wrapped: wrapNamespace(String(prop), v) }));
      return ns.wrapped;
    },
  });
}
