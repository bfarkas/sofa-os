// Front door over the picture (OctoSprout OS-R-PR7B3), without the DOM. Sofa Home makes its page transparent, puts the TV's own
// source (HDMI, tuner) full screen behind it with tizen.tvwindow, and draws the front door snapshot in a corner tile. The tile is a
// picture, not video: the TV has one live video path, and showing the source pauses any app video (tested on the UE55NU8009).
// Back closes it. The snapshot comes through the Server's proxy (server/src/adapters/camera.ts), so the TV holds no HA token.
import type { RemoteEvent } from './keys.ts';
import type { WidgetsState } from './widgets.ts';

export const REFRESH_MS = 5_000;

/** The camera widget's picture path without its cache-buster, or null when the layout has no working camera widget. */
export function cameraImage(s: WidgetsState): string | null {
  for (const id in s.byId) {
    const c = s.byId[id].card;
    if (c && c.template === 'photo' && c.image.indexOf('/api/camera/') === 0) return c.image.split('?')[0];
  }
  return null;
}

export interface PipDeps {
  image(): string | null; // cameraImage of the current state
  show(): void; // transparent page + the TV source full screen behind it
  hide(): void; // the source window away, the page back
  draw(src: string | null): void; // the tile's picture; null: no camera
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export function createPip(d: PipDeps) {
  const setT = d.setTimer || ((f, ms) => setTimeout(f, ms));
  const clearT = d.clearTimer || ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let active = false;
  let timer: unknown;
  const tick = () => {
    const img = d.image();
    d.draw(img && img + '?t=' + Date.now());
    timer = setT(tick, REFRESH_MS);
  };
  const end = () => { active = false; clearT(timer); d.hide(); };
  return {
    isOpen: () => active,
    open(): void {
      if (active) return;
      active = true;
      d.show();
      tick();
    },
    close(): void { if (active) end(); },
    /** A key while open: Back closes it (true); the rest does nothing. */
    key(e: RemoteEvent): boolean {
      if (e.key !== 'back' || !active) return false;
      end();
      return true;
    },
  };
}
export type Pip = ReturnType<typeof createPip>;
