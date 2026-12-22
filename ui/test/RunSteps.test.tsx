import { describe, expect, it } from 'vitest';
import { collapse } from '../src/views/Runs';
import type { RunStep } from '../src/api';

const step = (id: string, name: string, at: string): RunStep => ({ id, step: name, status: 'ReviewRequired', observedAt: at, summary: {} });

describe('run steps', () => {
  it('shows inspections repeated in a row as the latest one, and keeps separate ones apart', () => {
    const shown = collapse([step('1', 'deploy', 't1'), step('2', 'inspect', 't2'), step('3', 'cleanup', 't3'), step('4', 'inspect', 't4'), step('5', 'inspect', 't5'), step('6', 'inspect', 't6')]);
    expect(shown.map(s => `${s.step.id}x${s.repeats}`)).toEqual(['1x1', '2x1', '3x1', '6x3']);
    expect(shown[3]?.since).toBe('t4');
  });
});
