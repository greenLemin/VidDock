import { describe, expect, it } from 'vitest';
import { canTransition, isActive, isTerminal } from '../src/state.ts';

describe('task state machine', () => {
  it('lets a paused verification resume without stranding the task', () => {
    expect(canTransition('verifying', 'paused')).toBe(true);
    expect(canTransition('paused', 'queued')).toBe(true);
  });

  it('keeps terminal states terminal', () => {
    for (const terminal of ['completed', 'failed', 'cancelled'] as const) {
      expect(isTerminal(terminal)).toBe(true);
      expect(canTransition(terminal, 'downloading')).toBe(false);
    }
  });

  it('counts only in-flight states as active', () => {
    expect(isActive('downloading')).toBe(true);
    expect(isActive('processing')).toBe(true);
    expect(isActive('verifying')).toBe(true);
    expect(isActive('paused')).toBe(false);
    expect(isActive('queued')).toBe(false);
  });
});
