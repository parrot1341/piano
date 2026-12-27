import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTapTurnDirection } from '../src/core/pageTurner';

test('single and spread modes turn prev/next by top/bottom half in portrait', () => {
  for (const turnMode of ['single', 'spread'] as const) {
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 100, y: 120, width: 768, height: 1024 }),
      'prev'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 700, y: 400, width: 768, height: 1024 }),
      'prev'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 100, y: 600, width: 768, height: 1024 }),
      'next'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 600, y: 980, width: 768, height: 1024 }),
      'next'
    );
  }
});

test('single and spread modes turn prev/next by left/right half in landscape', () => {
  for (const turnMode of ['single', 'spread'] as const) {
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 200, y: 100, width: 1024, height: 768 }),
      'prev'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 450, y: 700, width: 1024, height: 768 }),
      'prev'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 520, y: 100, width: 1024, height: 768 }),
      'next'
    );
    assert.equal(
      resolveTapTurnDirection({ turnMode, x: 900, y: 700, width: 1024, height: 768 }),
      'next'
    );
  }
});

test('half mode preserves left/right edge tap zones', () => {
  assert.equal(
    resolveTapTurnDirection({ turnMode: 'half', x: 30, y: 400, width: 1024, height: 768 }),
    'prev'
  );
  assert.equal(
    resolveTapTurnDirection({ turnMode: 'half', x: 990, y: 400, width: 1024, height: 768 }),
    'next'
  );
  assert.equal(
    resolveTapTurnDirection({ turnMode: 'half', x: 512, y: 400, width: 1024, height: 768 }),
    null
  );
});

test('invalid viewport dimensions return null safely', () => {
  assert.equal(
    resolveTapTurnDirection({ turnMode: 'single', x: 10, y: 10, width: 0, height: 100 }),
    null
  );
  assert.equal(
    resolveTapTurnDirection({ turnMode: 'spread', x: 10, y: 10, width: 100, height: 0 }),
    null
  );
});
