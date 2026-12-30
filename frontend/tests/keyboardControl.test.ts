import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveKeyboardAction,
  shouldAcceptPedalTurn,
} from '../src/core/keyboardControl';

test('Bluetooth pedal and arrow keys map cleanly to prev/next page', () => {
  const base = { hasActiveScore: true, modalOrDrawerOpen: false };
  assert.equal(resolveKeyboardAction({ ...base, key: 'ArrowRight' }), 'next_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'PageDown' }), 'next_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'ArrowDown' }), 'next_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'ArrowLeft' }), 'prev_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'PageUp' }), 'prev_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'ArrowUp' }), 'prev_page');
  assert.equal(resolveKeyboardAction({ ...base, key: 'm' }), 'toggle_metronome');
  assert.equal(resolveKeyboardAction({ ...base, key: 'M' }), 'toggle_metronome');
});

test('Space key respects spaceMode toggle_follow vs next_page', () => {
  const base = { hasActiveScore: true, modalOrDrawerOpen: false, key: ' ', code: 'Space' };
  assert.equal(resolveKeyboardAction({ ...base, spaceMode: 'toggle_follow' }), 'toggle_follow');
  assert.equal(resolveKeyboardAction({ ...base, spaceMode: 'next_page' }), 'next_page');
});

test('Keyboard handler ignores repeat, modifiers, editable inputs, modals, and empty score', () => {
  const base = { hasActiveScore: true, modalOrDrawerOpen: false, key: 'ArrowRight' };
  assert.equal(resolveKeyboardAction({ ...base, repeat: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, ctrlKey: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, metaKey: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, altKey: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, targetTagName: 'INPUT' }), null);
  assert.equal(resolveKeyboardAction({ ...base, targetTagName: 'textarea' }), null);
  assert.equal(resolveKeyboardAction({ ...base, targetTagName: 'SELECT' }), null);
  assert.equal(resolveKeyboardAction({ ...base, targetIsContentEditable: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, modalOrDrawerOpen: true }), null);
  assert.equal(resolveKeyboardAction({ ...base, hasActiveScore: false }), null);
});

test('shouldAcceptPedalTurn throttles double bounces cleanly', () => {
  assert.equal(shouldAcceptPedalTurn(0, 1000, 180), true);
  assert.equal(shouldAcceptPedalTurn(1000, 1100, 180), false);
  assert.equal(shouldAcceptPedalTurn(1000, 1180, 180), true);
  assert.equal(shouldAcceptPedalTurn(1000, 1500, 180), true);
});
