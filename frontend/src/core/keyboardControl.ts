/**
 * Pure TypeScript keyboard / Bluetooth HID pedal action resolver.
 * Zero DOM or React imports so it can be unit-tested directly in Node.
 */

export type KeyboardAction = 'prev_page' | 'next_page' | 'toggle_follow' | 'toggle_metronome' | null;

export interface KeyboardEventSnapshot {
  key: string;
  code?: string;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  targetTagName?: string;
  targetIsContentEditable?: boolean;
  modalOrDrawerOpen?: boolean;
  hasActiveScore?: boolean;
  spaceMode?: 'toggle_follow' | 'next_page';
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function resolveKeyboardAction(ev: KeyboardEventSnapshot): KeyboardAction {
  if (ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) {
    return null;
  }
  if (ev.modalOrDrawerOpen) {
    return null;
  }
  const tag = (ev.targetTagName || '').toUpperCase();
  if (EDITABLE_TAGS.has(tag) || ev.targetIsContentEditable) {
    return null;
  }
  if (!ev.hasActiveScore) {
    return null;
  }

  const key = ev.key;
  const code = ev.code || '';

  if (key === 'ArrowRight' || key === 'PageDown' || key === 'ArrowDown') {
    return 'next_page';
  }
  if (key === 'ArrowLeft' || key === 'PageUp' || key === 'ArrowUp') {
    return 'prev_page';
  }
  if (key === ' ' || key === 'Spacebar' || code === 'Space') {
    return ev.spaceMode === 'next_page' ? 'next_page' : 'toggle_follow';
  }
  if (key === 'm' || key === 'M') {
    return 'toggle_metronome';
  }
  return null;
}

export function shouldAcceptPedalTurn(
  lastAcceptedMs: number,
  nowMs: number,
  minGapMs = 180
): boolean {
  if (!Number.isFinite(nowMs)) return false;
  if (!Number.isFinite(lastAcceptedMs) || lastAcceptedMs <= 0) return true;
  return nowMs - lastAcceptedMs >= minGapMs;
}
