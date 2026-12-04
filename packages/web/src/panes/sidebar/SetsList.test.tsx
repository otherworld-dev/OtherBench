import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOtherBenchStore } from '../../state/store.js';
import { SET_DRAG_MIME, SetsList } from './SetsList.js';

const s = () => useOtherBenchStore.getState();
const order = (): string[] => s().tabSets.map((t) => t.name);

beforeEach(() => {
  window.localStorage.clear();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ tabSets: ['A', 'B', 'C'].map((name) => ({ id: name.toLowerCase(), name })), mode: 'set:a' });
  render(<SetsList activity={{ waiting: new Map(), working: new Set(), background: new Set() }} now={0} needsYouIds={new Set()} />);
});
afterEach(cleanup);

/** Fires a drag event over the top or bottom half of a set (jsdom lays nothing out and drops clientY from drag events). */
function drag(type: 'dragOver' | 'drop', setId: string, dragged: string | null, half: 'top' | 'bottom'): void {
  const el = screen.getByTestId(`set-${setId}`);
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 20, bottom: 20, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) });
  const dataTransfer = { types: dragged === null ? ['text/plain'] : [SET_DRAG_MIME], getData: (mime: string) => (mime === SET_DRAG_MIME ? (dragged ?? '') : ''), dropEffect: '' };
  const event = createEvent[type](el, { dataTransfer });
  Object.defineProperty(event, 'clientY', { value: half === 'top' ? 2 : 18 });
  fireEvent(el, event);
}

describe('dragging a set', () => {
  it('drops before or after the set under the pointer, marking where', () => {
    drag('dragOver', 'a', 'c', 'top');
    expect(screen.getByTestId('set-a').dataset.dropPosition).toBe('before');
    drag('drop', 'a', 'c', 'top');
    expect(order()).toEqual(['C', 'A', 'B']);
    expect(screen.getByTestId('set-a').dataset.dropPosition).toBeUndefined();
    drag('drop', 'b', 'c', 'bottom');
    expect(order()).toEqual(['A', 'B', 'C']);
  });

  it('ignores anything else dragged over, and a set dropped on itself', () => {
    drag('dragOver', 'b', null, 'top');
    expect(screen.getByTestId('set-b').dataset.dropPosition).toBeUndefined();
    drag('drop', 'b', null, 'top');
    drag('drop', 'b', 'b', 'bottom');
    act(() => s().dropTabSet('gone', 'a', 'before'));
    expect(order()).toEqual(['A', 'B', 'C']);
  });
});
