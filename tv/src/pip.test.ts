import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cameraImage, createPip, REFRESH_MS } from './pip.ts';
import { emptyState, type WidgetsState } from './widgets.ts';

const withCards = (cards: Record<string, unknown>): WidgetsState => {
  const s = emptyState();
  for (const id in cards) s.byId[id] = { card: cards[id] } as WidgetsState['byId'][string];
  return s;
};

test('cameraImage finds the camera widget and drops its cache-buster', () => {
  assert.equal(cameraImage(withCards({ a: { template: 'photo', image: '/api/photos/1.jpg' }, b: { template: 'photo', image: '/api/camera/ab12.jpg?v=9' } })), '/api/camera/ab12.jpg');
  assert.equal(cameraImage(withCards({ a: { template: 'photo', image: '/api/photos/1.jpg' } })), null);
  assert.equal(cameraImage(emptyState()), null);
});

test('open shows, draws and refreshes; Back closes and stops the refresh', () => {
  const log: string[] = [];
  let timer: { f: () => void; ms: number } | null = null;
  let img: string | null = '/api/camera/x.jpg';
  const pip = createPip({
    image: () => img,
    show: () => log.push('show'),
    hide: () => log.push('hide'),
    draw: (src) => log.push('draw ' + (src ? src.split('?')[0] : 'none')),
    setTimer: (f, ms) => (timer = { f, ms }),
    clearTimer: () => (timer = null),
  });
  pip.open();
  pip.open();
  assert.deepEqual(log, ['show', 'draw /api/camera/x.jpg'], 'a second open does nothing');
  assert.equal(timer!.ms, REFRESH_MS);
  img = null;
  timer!.f();
  assert.equal(log[2], 'draw none');
  assert.equal(pip.key({ key: 'ok', long: false }), false);
  assert.equal(pip.key({ key: 'back', long: false }), true);
  assert.deepEqual(log.slice(3), ['hide']);
  assert.equal(timer, null);
  assert.equal(pip.isOpen(), false);
  assert.equal(pip.key({ key: 'back', long: false }), false, 'Back when closed is not ours');
});
