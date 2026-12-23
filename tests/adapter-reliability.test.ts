/**
 * Timing and layout conditions the happy-path suites don't create: RemNote's
 * edit events arriving late, keys pressed while a mode switch is in flight,
 * SDK calls that never answer, focus moving during insert mode, and bullets
 * that wrap over several screen rows. The real VimAdapter on the fake plugin.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { VimAdapter } from '../src/adapter/adapter';
import { drain, FakeWorld, tick } from './fake-plugin';

let running: VimAdapter[] = [];
afterEach(async () => {
  for (const a of running) await a.stop();
  running = [];
});

const internals = (a: VimAdapter) =>
  a as unknown as {
    state: { mode: string; op: string | null };
    model: { text: string; caret: number } | null;
    vTrail: string[] | null;
  };

async function boot(lines: string[], opts: { callTimeoutMs?: number } = {}) {
  const world = new FakeWorld();
  const doc = world.seedDoc(lines);
  const adapter = new VimAdapter(world.plugin as never, opts);
  running.push(adapter);
  await adapter.start('normal');
  await settle(adapter);
  return { world, adapter, doc };
}

async function settle(adapter: VimAdapter) {
  await drain(adapter);
  await tick();
  await drain(adapter);
}

async function press(world: FakeWorld, adapter: VimAdapter, ...specs: string[]) {
  for (const s of specs) world.stealKey(s);
  await settle(adapter);
}

/** The live plugin namespace, for replacing one SDK method in a test. */
const sdk = (world: FakeWorld) => world.plugin as Record<string, Record<string, unknown>>;

describe("late EditorTextEdited events for the plugin's own edits", () => {
  it('do not cancel the operator typed next: x d <event> w', async () => {
    const { world, adapter } = await boot(['xalpha bravo']);
    await press(world, adapter, 'x', 'd');
    world.textEdited(); // the event for `x`, delivered late
    await press(world, adapter, 'w');
    expect(world.text).toBe('bravo');
  });

  it('do not cancel it while the read API still serves the old text', async () => {
    const { world, adapter } = await boot(['xalpha bravo']);
    await press(world, adapter, 'x', 'd');
    const read = sdk(world).editor.getFocusedEditorText;
    sdk(world).editor.getFocusedEditorText = async () => ['xalpha bravo'];
    world.textEdited();
    await settle(adapter);
    sdk(world).editor.getFocusedEditorText = read;
    await press(world, adapter, 'w');
    expect(world.text).toBe('bravo');
  });

  it('typing reported only after Escape still reaches the model', async () => {
    const { world, adapter } = await boot(['alpha']);
    await press(world, adapter, 'shift+a');
    world.text = 'alpha bravo';
    world.caret = 11;
    await press(world, adapter, 'escape');
    world.textEdited();
    await new Promise((r) => setTimeout(r, 600)); // past the read-lag grace
    await settle(adapter);
    expect(internals(adapter).model).toMatchObject({ text: 'alpha bravo', caret: 11 });
  });

  it('text that really leaked in resets the operator and moves the caret with it', async () => {
    const { world, adapter } = await boot(['alpha bravo']);
    await press(world, adapter, 'w', 'd');
    world.text = 'alpha Zbravo'; // typed natively at the caret
    world.caret = 7;
    world.textEdited();
    await settle(adapter);
    expect(internals(adapter).state.op).toBe(null);
    await press(world, adapter, 'x');
    expect(world.text).toBe('alpha Zravo');
  });
});

describe('typing before the insert-mode switch lands', () => {
  it('keeps the keys that were still being captured', async () => {
    const { world, adapter } = await boot(['world']);
    await press(world, adapter, 'i', 'h', 'shift+e', 'space');
    expect(world.text).toBe('hE world');
    await press(world, adapter, 'escape', 'x');
    expect(world.text).toBe('hE orld');
  });
});

describe('an SDK call that never answers', () => {
  it('does not wedge the key queue', async () => {
    const { world, adapter } = await boot(['alpha bravo'], { callTimeoutMs: 20 });
    const real = sdk(world).editor.moveCaret;
    sdk(world).editor.moveCaret = () => new Promise(() => {});
    world.stealKey('w');
    await settle(adapter);
    sdk(world).editor.moveCaret = real;
    await press(world, adapter, 'x');
    expect(world.text).toBe('lpha bravo');
  });

  it('while entering insert mode still releases the keys', async () => {
    const { world, adapter } = await boot(['alpha bravo'], { callTimeoutMs: 20 });
    const real = sdk(world).editor.moveCaret;
    sdk(world).editor.moveCaret = () => new Promise(() => {});
    world.stealKey('shift+a');
    await settle(adapter);
    sdk(world).editor.moveCaret = real;
    expect(internals(adapter).state.mode).toBe('insert');
    expect([...world.stolen]).toEqual(['escape']);
  });
});

describe('focus moving to another bullet during insert mode', () => {
  it('Escape reads the bullet the caret is in, not the one insert began in', async () => {
    const { world, adapter, doc } = await boot(['a much longer first line', 'two words']);
    await press(world, adapter, 'i');
    world.focusRow(doc.childIds[1]); // arrow down, nothing typed
    world.caret = 0;
    world.focusChanged();
    await settle(adapter);
    await press(world, adapter, 'escape', 'shift+4', 'x');
    expect(internals(adapter).model?.text).toBe(world.text);
    await press(world, adapter, '0', 'd', 'w');
    expect(world.text).toBe('words');
  });

  it('Enter, then typing: the caret ends up after the typed text', async () => {
    const { world, adapter, doc } = await boot(['first', '']);
    await press(world, adapter, 'shift+a');
    world.focusRow(doc.childIds[1]);
    world.focusChanged();
    await settle(adapter);
    world.text = 'second';
    world.caret = 6;
    world.textEdited();
    await press(world, adapter, 'escape');
    expect(internals(adapter).model).toMatchObject({ text: 'second', caret: 6 });
  });

  it('a late focus event after A does not lose the caret', async () => {
    const { world, adapter } = await boot(['alpha']);
    await press(world, adapter, 'shift+a');
    world.focusChanged();
    await settle(adapter);
    await press(world, adapter, 'escape');
    expect(internals(adapter).model?.caret ?? world.caret).toBe(5);
    await press(world, adapter, 'h', 'x');
    expect(world.text).toBe('alph');
  });
});

describe('bullets that wrap over several screen rows', () => {
  const wrapped = async (rows: number) => {
    const b = await boot(['one', 'long', 'three', 'four']);
    b.world.wrapRows.set(b.doc.childIds[1], rows);
    return b;
  };

  it('dd removes the wrapped bullet instead of only emptying it', async () => {
    const { world, adapter, doc } = await boot(['long', 'two']);
    const id = doc.childIds[0];
    world.wrapRows.set(id, 6);
    await press(world, adapter, 'd', 'd');
    expect(doc.childIds).not.toContain(id);
    expect(world.text).toBe('two');
  });

  it('visual-line j extends past it', async () => {
    const { world, adapter, doc } = await wrapped(6);
    await press(world, adapter, 'shift+v', 'j', 'j');
    expect(internals(adapter).vTrail).toEqual(doc.childIds.slice(0, 3));
  });

  it(':N counts bullets, not rows', async () => {
    const { world, adapter } = await wrapped(6);
    await press(world, adapter, 'shift+;', '4', 'enter');
    expect(world.text).toBe('four');
  });

  it('} walks past it', async () => {
    const { world, adapter } = await wrapped(8);
    await press(world, adapter, 'shift+]');
    expect(world.text).toBe('four');
  });

  it('o below reaches the new bullet', async () => {
    const { world, adapter, doc } = await boot(['long', 'two']);
    world.wrapRows.set(doc.childIds[0], 6);
    await press(world, adapter, 'o');
    expect(world.focusedRemId).toBe(doc.childIds[1]);
    expect(world.text).toBe('');
  });
});
