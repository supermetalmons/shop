import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MI_NOTE_OPEN_TAPS,
  MI_NOTE_INVENTORY_OPEN_TAPS,
  MI_NOTE_PACK_VARIANTS,
  createMiNoteRevealState,
  reduceMiNoteReveal,
  reduceMiNoteInventoryReveal,
  miNoteRevealCardIds,
  sampleMiNotePack,
  type MiNoteRevealEvent,
  type MiNoteRevealState,
} from '../../../src/lib/miNoteCardReveal.ts';
import { MI_NOTE_CARD_COUNT } from '../../../src/lib/miNoteCards.ts';

function runEvents(events: readonly MiNoteRevealEvent[]): MiNoteRevealState {
  return events.reduce(reduceMiNoteReveal, createMiNoteRevealState());
}

test('mi note packs have only the three requested source colors', () => {
  assert.deepEqual(MI_NOTE_PACK_VARIANTS, [
    { id: 'cobalt-blue', name: 'Cobalt Blue', color: '#3559B7' },
    { id: 'marigold', name: 'Marigold', color: '#E7A62C' },
    { id: 'emerald', name: 'Emerald', color: '#20866C' },
  ]);
  for (const [index, value] of [0, 0.5, 0.999999].entries()) {
    assert.equal(sampleMiNotePack(() => value).variant, MI_NOTE_PACK_VARIANTS[index]);
  }
});

test('mi note sampling always produces two distinct cards with exactly three draws', () => {
  assert.equal(MI_NOTE_CARD_COUNT, 1430);
  for (const value of [0, 0.1, 0.5, 0.999999, 1, -1, NaN, Infinity, -Infinity]) {
    let calls = 0;
    const pack = sampleMiNotePack(() => {
      calls += 1;
      return value;
    });
    assert.equal(calls, 3);
    assert.notEqual(pack.cardIds[0], pack.cardIds[1]);
    for (const cardId of pack.cardIds) {
      assert.ok(Number.isInteger(cardId) && cardId >= 1 && cardId <= MI_NOTE_CARD_COUNT);
    }
  }
});

test('mi note sampling reaches both boundaries and skips the first card in either direction', () => {
  for (const [values, expected] of [
    [[0, 0, 0], [1, 2]],
    [[0, 0, 0.999999], [1, 1430]],
    [[0, 0.5, 0], [716, 1]],
    [[0, 0.5, 0.5], [716, 715]],
    [[0, 0.5, 0.501], [716, 717]],
    [[0, 0.5, 0.999999], [716, 1430]],
    [[0, 0.999999, 0], [1430, 1]],
    [[0, 0.999999, 0.999999], [1430, 1429]],
  ] as const) {
    let index = 0;
    assert.deepEqual(sampleMiNotePack(() => values[index++]).cardIds, expected);
  }
});

test('mi note sampling reaches every card in both positions', () => {
  const firstIds = new Set<number>();
  const secondIds = new Set<number>();
  for (let index = 0; index < MI_NOTE_CARD_COUNT; index += 1) {
    const values = [0, (index + 0.5) / MI_NOTE_CARD_COUNT, 0];
    const pack = sampleMiNotePack(() => values.shift()!);
    firstIds.add(pack.cardIds[0]);
  }
  for (const firstValue of [0, 0.999999]) {
    for (let index = 0; index < MI_NOTE_CARD_COUNT - 1; index += 1) {
      const values = [0, firstValue, (index + 0.5) / (MI_NOTE_CARD_COUNT - 1)];
      const pack = sampleMiNotePack(() => values.shift()!);
      assert.notEqual(pack.cardIds[0], pack.cardIds[1]);
      secondIds.add(pack.cardIds[1]);
    }
  }
  assert.equal(firstIds.size, MI_NOTE_CARD_COUNT);
  assert.deepEqual(firstIds, secondIds);
});

const openingTaps: readonly MiNoteRevealEvent[] = Array.from({ length: 4 }, () => ({ type: 'activate' }));

test('inventory packs require three taps plus ready cards and never peel automatically when readiness arrives', () => {
  assert.equal(MI_NOTE_INVENTORY_OPEN_TAPS, 3);
  let state = createMiNoteRevealState();
  for (let tap = 0; tap < 100; tap += 1) {
    state = reduceMiNoteInventoryReveal(state, { type: 'activate' });
    assert.equal(state.stage, 'sealed');
    assert.equal(state.folderPose, 0);
  }
  assert.equal(state.taps, 100);
  state = reduceMiNoteInventoryReveal(state, { type: 'ready', ready: true });
  assert.equal(state.stage, 'sealed');
  assert.equal(reduceMiNoteInventoryReveal(state, { type: 'folder-pose', pose: 1 }), state);
  state = reduceMiNoteInventoryReveal(state, { type: 'activate' });
  assert.equal(state.stage, 'seal-peeling');
  assert.equal(state.folderPose, 0);
  assert.equal(reduceMiNoteInventoryReveal(state, { type: 'activate' }).folderPose, 1);
  state = reduceMiNoteInventoryReveal(state, { type: 'seal-finished' });
  assert.equal(state.stage, 'interactive');
  assert.equal(state.folderPose, 0);
  assert.equal(reduceMiNoteInventoryReveal(state, { type: 'activate' }).folderPose, 1);
});

test('already prepared inventory cards still require three taps and a lost readiness gate keeps the seal intact', () => {
  let state = reduceMiNoteInventoryReveal(createMiNoteRevealState(), { type: 'ready', ready: true });
  for (let tap = 1; tap < 3; tap += 1) {
    state = reduceMiNoteInventoryReveal(state, { type: 'activate' });
    assert.equal(state.stage, 'sealed');
  }
  const waiting = reduceMiNoteInventoryReveal(state, { type: 'ready', ready: false });
  assert.equal(reduceMiNoteInventoryReveal(waiting, { type: 'activate' }).stage, 'sealed');
  assert.equal(reduceMiNoteInventoryReveal(state, { type: 'activate' }).stage, 'seal-peeling');
});

test('Mi Note live reveals accept only the complete pair of assigned card IDs', () => {
  assert.deepEqual(miNoteRevealCardIds([1430, 1]), [1430, 1]);
  for (const ids of [undefined, [], [1], [1, 2, 3], [1, 1], [0, 1], [1431, 1], [1.5, 2], [NaN, 2]]) {
    assert.equal(miNoteRevealCardIds(ids), undefined);
  }
});
const openEvents: readonly MiNoteRevealEvent[] = [
  ...openingTaps,
  { type: 'seal-finished' },
  { type: 'ready', ready: true },
  { type: 'activate' },
];

test('four taps peel the seal and a separate activation opens the folder', () => {
  assert.equal(MI_NOTE_OPEN_TAPS, 4);
  let state = reduceMiNoteReveal(createMiNoteRevealState(), { type: 'ready', ready: true });
  for (let tap = 1; tap <= 3; tap += 1) {
    state = reduceMiNoteReveal(state, { type: 'activate' });
    assert.equal(state.stage, 'sealed');
    assert.equal(state.taps, tap);
    assert.equal(state.folderPose, 0);
  }
  state = reduceMiNoteReveal(state, { type: 'activate' });
  assert.equal(state.stage, 'seal-peeling');
  assert.equal(state.taps, 4);
  assert.equal(reduceMiNoteReveal(state, { type: 'activate' }).folderPose, 1);
  state = reduceMiNoteReveal(state, { type: 'seal-finished' });
  assert.equal(state.stage, 'interactive');
  assert.equal(state.folderPose, 0);
  assert.equal(reduceMiNoteReveal(state, { type: 'seal-finished' }), state);
  state = reduceMiNoteReveal(state, { type: 'activate' });
  assert.equal(state.folderPose, 1);
  assert.equal(state.taps, 4);
});

test('readiness unlocks either closed cover during or after peeling without opening it automatically', () => {
  const completions: MiNoteRevealEvent[] = [{ type: 'seal-finished' }, { type: 'ready', ready: true }];
  for (const pose of [0, 2] as const) {
    for (const order of [completions, [...completions].reverse()]) {
      let state = runEvents([{ type: 'folder-pose', pose }, ...openingTaps]);
      state = reduceMiNoteReveal(state, order[0]);
      assert.notEqual(state.stage, 'interactive');
      assert.equal(state.folderPose, pose);
      if (state.ready) {
        assert.equal(reduceMiNoteReveal(state, { type: 'activate' }).folderPose, 1);
        assert.equal(reduceMiNoteReveal(state, { type: 'folder-pose', pose: 1 }).folderPose, 1);
      } else {
        assert.equal(reduceMiNoteReveal(state, { type: 'activate' }), state);
        assert.equal(reduceMiNoteReveal(state, { type: 'folder-pose', pose: 1 }), state);
      }
      state = reduceMiNoteReveal(state, order[1]);
      assert.equal(state.stage, 'interactive');
      assert.equal(state.folderPose, pose);
      state = reduceMiNoteReveal(state, { type: 'activate' });
      assert.equal(state.folderPose, 1);
    }
  }
});

test('ready peeling accepts folder and card actions without skipping or resetting the seal lifecycle', () => {
  for (const [reduce, taps] of [[reduceMiNoteReveal, MI_NOTE_OPEN_TAPS], [reduceMiNoteInventoryReveal, MI_NOTE_INVENTORY_OPEN_TAPS]] as const) {
    for (const pose of [0, 2] as const) {
      let state = reduce(createMiNoteRevealState(), { type: 'ready', ready: true });
      state = reduce(state, { type: 'folder-pose', pose });
      for (let tap = 0; tap < taps; tap += 1) state = reduce(state, { type: 'activate' });
      for (const event of [{ type: 'activate' }, { type: 'folder-pose', pose: 1 }] as const) {
        const opened = reduce(state, event);
        assert.equal(opened.stage, 'seal-peeling');
        assert.equal(opened.folderPose, 1);
        assert.equal(opened.taps, taps);
        const closed = reduce(opened, { type: 'activate', leaf: pose });
        assert.equal(closed.folderPose, pose);
        assert.equal(closed.stage, 'seal-peeling');
        const selected = reduce(opened, { type: 'select-card', index: 1 });
        assert.equal(selected.cardStage, 'lifting');
        assert.equal(selected.selectedCard, 1);
        assert.equal(reduce(selected, { type: 'activate' }), selected);
        assert.equal(reduce(selected, { type: 'folder-pose', pose }), selected);
        const finished = reduce(selected, { type: 'seal-finished' });
        assert.deepEqual(finished, { ...selected, stage: 'interactive' });
        assert.equal(reduce(finished, { type: 'seal-finished' }), finished);
      }
      state = reduce(state, { type: 'ready', ready: false });
      for (const event of [{ type: 'activate' }, { type: 'folder-pose', pose: 1 }, { type: 'select-card', index: 0 }] as const) {
        assert.equal(reduce(state, event), state);
      }
      state = reduce(state, { type: 'ready', ready: true });
      assert.equal(state.stage, 'seal-peeling');
      assert.equal(reduce(state, { type: 'activate' }).folderPose, 1);
    }
  }
});

test('recovering readiness after peeling still requires a separate activation to open', () => {
  let state = runEvents([
    { type: 'ready', ready: true },
    ...openingTaps,
    { type: 'ready', ready: false },
    { type: 'seal-finished' },
  ]);
  assert.equal(state.stage, 'unsealed');
  assert.equal(state.taps, 4);
  assert.equal(reduceMiNoteReveal(state, { type: 'activate' }), state);
  state = reduceMiNoteReveal(state, { type: 'ready', ready: true });
  assert.equal(state.stage, 'interactive');
  assert.equal(state.folderPose, 0);
  state = reduceMiNoteReveal(state, { type: 'activate' });
  assert.equal(state.folderPose, 1);
});

test('mi note sealed rotation changes only closed poses and preserves tap progress', () => {
  let state = runEvents([{ type: 'activate' }, { type: 'activate' }]);
  assert.equal(reduceMiNoteReveal(state, { type: 'folder-pose', pose: 1 }), state);
  for (const pose of [2, 0] as const) {
    state = reduceMiNoteReveal(state, { type: 'folder-pose', pose });
    assert.equal(state.stage, 'sealed');
    assert.equal(state.folderPose, pose);
    assert.equal(state.taps, 2);
  }
});

test('mi note folder can close toward either leaf and reopen without restoring the seal', () => {
  let state = runEvents(openEvents);
  for (const leaf of [0, 2, 0, 2] as const) {
    state = reduceMiNoteReveal(state, { type: 'activate', leaf });
    assert.equal(state.folderPose, leaf);
    assert.equal(state.stage, 'interactive');
    assert.equal(state.taps, 4);
    state = reduceMiNoteReveal(state, { type: 'activate' });
    assert.equal(state.folderPose, 1);
    assert.equal(state.stage, 'interactive');
  }
  state = reduceMiNoteReveal(state, { type: 'activate' });
  assert.equal(state.folderPose, 0);
  state = reduceMiNoteReveal(state, { type: 'folder-pose', pose: 2 });
  assert.equal(state.folderPose, 2);
  state = reduceMiNoteReveal(state, { type: 'folder-pose', pose: 1 });
  assert.equal(state.folderPose, 1);
});

test('mi note selection requires visible ready cards and locks the folder until return finishes', () => {
  for (const state of [
    createMiNoteRevealState(),
    runEvents(openingTaps),
    runEvents([...openingTaps, { type: 'seal-finished' }]),
    runEvents([...openEvents, { type: 'folder-pose', pose: 0 }]),
    runEvents([...openEvents, { type: 'folder-pose', pose: 2 }]),
    runEvents([...openEvents, { type: 'ready', ready: false }]),
  ]) {
    assert.equal(reduceMiNoteReveal(state, { type: 'select-card', index: 0 }), state);
  }
  for (const index of [0, 1] as const) {
    let state = reduceMiNoteReveal(runEvents(openEvents), { type: 'select-card', index });
    assert.equal(state.selectedCard, index);
    assert.equal(state.cardStage, 'lifting');
    assert.equal(reduceMiNoteReveal(state, { type: 'card-returned' }), state);
    for (const transition of [null, 'card-lifted', 'return-card'] as const) {
      if (transition) state = reduceMiNoteReveal(state, { type: transition });
      for (const event of [
        { type: 'activate' },
        { type: 'folder-pose', pose: 0 },
        { type: 'select-card', index: index === 0 ? 1 : 0 },
      ] as const) {
        assert.equal(reduceMiNoteReveal(state, event), state);
      }
      assert.equal(state.folderPose, 1);
      assert.equal(state.selectedCard, index);
      if (state.cardStage !== 'returning') {
        assert.equal(reduceMiNoteReveal(state, { type: 'select-card', index }), state);
      }
    }
    assert.equal(state.cardStage, 'returning');
    state = reduceMiNoteReveal(state, { type: 'card-returned' });
    assert.equal(state.selectedCard, null);
    assert.equal(state.cardStage, 'pocket');
    state = reduceMiNoteReveal(state, { type: 'select-card', index: index === 0 ? 1 : 0 });
    assert.equal(state.cardStage, 'lifting');
    assert.notEqual(state.selectedCard, index);
  }
});

test('mi note card motion reverses repeatedly without releasing its pocket or accepting stale completions', () => {
  for (const index of [0, 1] as const) {
    let state = reduceMiNoteReveal(runEvents(openEvents), { type: 'select-card', index });
    state = reduceMiNoteReveal(state, { type: 'ready', ready: false });
    for (let reversal = 0; reversal < 3; reversal += 1) {
      state = reduceMiNoteReveal(state, { type: 'return-card' });
      assert.equal(state.cardStage, 'returning');
      assert.equal(reduceMiNoteReveal(state, { type: 'return-card' }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'card-lifted' }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'select-card', index: index === 0 ? 1 : 0 }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'activate' }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'folder-pose', pose: 0 }), state);
      state = reduceMiNoteReveal(state, { type: 'select-card', index });
      assert.equal(state.cardStage, 'lifting');
      assert.equal(state.selectedCard, index);
      assert.equal(state.folderPose, 1);
      assert.equal(state.ready, false);
      assert.equal(reduceMiNoteReveal(state, { type: 'card-returned' }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'activate' }), state);
      assert.equal(reduceMiNoteReveal(state, { type: 'folder-pose', pose: 2 }), state);
    }
    state = reduceMiNoteReveal(state, { type: 'card-lifted' });
    assert.equal(state.cardStage, 'inspecting');
    state = reduceMiNoteReveal(state, { type: 'return-card' });
    state = reduceMiNoteReveal(state, { type: 'card-returned' });
    assert.equal(state.cardStage, 'pocket');
    assert.equal(state.selectedCard, null);
  }
});

test('mi note stale completion events do not skip card transitions', () => {
  let state = runEvents(openEvents);
  for (const event of [{ type: 'card-lifted' }, { type: 'return-card' }, { type: 'card-returned' }] as const) {
    assert.equal(reduceMiNoteReveal(state, event), state);
  }
  state = reduceMiNoteReveal(state, { type: 'select-card', index: 0 });
  state = reduceMiNoteReveal(state, { type: 'card-lifted' });
  assert.equal(state.cardStage, 'inspecting');
  assert.equal(reduceMiNoteReveal(state, { type: 'card-lifted' }), state);
  assert.equal(reduceMiNoteReveal(state, { type: 'card-returned' }), state);
  state = reduceMiNoteReveal(state, { type: 'return-card' });
  assert.equal(reduceMiNoteReveal(state, { type: 'card-lifted' }), state);
  assert.equal(reduceMiNoteReveal(state, { type: 'return-card' }), state);
});

test('mi note transitions do not mutate state and reset starts fresh during every transition', () => {
  const initial = Object.freeze(createMiNoteRevealState());
  const tapped = reduceMiNoteReveal(initial, { type: 'activate' });
  assert.notEqual(tapped, initial);
  assert.equal(initial.taps, 0);
  const transitions: readonly MiNoteRevealEvent[] = [
    ...openEvents,
    { type: 'select-card', index: 1 },
    { type: 'card-lifted' },
    { type: 'return-card' },
    { type: 'card-returned' },
  ];
  let previous = initial;
  for (const event of transitions) {
    previous = reduceMiNoteReveal(previous, event);
    const reset = createMiNoteRevealState();
    assert.notEqual(reset, previous);
    assert.deepEqual(reset, {
      stage: 'sealed', ready: false, taps: 0, folderPose: 0, selectedCard: null, cardStage: 'pocket',
    });
    for (const completion of [{ type: 'seal-finished' }, { type: 'card-lifted' }, { type: 'card-returned' }] as const) {
      assert.equal(reduceMiNoteReveal(reset, completion), reset);
    }
  }
});
