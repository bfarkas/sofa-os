// The front door's full-screen live view (Session 42), without the DOM. OK on the camera widget opens it and only Back (or another
// app taking the screen) closes it. While open it asks the Server again every KEEPALIVE_MS, which restarts the Server's own 2 minute
// timeout, so the stream still stops if the TV goes away without saying so. It tells the Server on open (which switches the stream on and answers with Home Assistant's HLS
// URL) and on close; the Server has its own timeout too. The TV holds no Home Assistant token: the URL carries a short-lived one.
// To play the stream through the Server instead (if the TV cannot play Home Assistant's HLS itself), change only what `open` returns.
import type { RemoteEvent } from './keys.ts';
import type { CardView } from './widgets.ts';

export const KEEPALIVE_MS = 60_000; // well inside the Server's 2 minute timeout (server/src/adapters/camera.ts LIVE_MS)
export const STARTING = 'Starting the camera…'; // shown with a spinner until the picture plays, which takes a while

/** A camera card: a photo the Server proxies from the front door (server/src/adapters/camera.ts). */
export const isCameraCard = (v: CardView): boolean => v.state === 'ok' && v.card.template === 'photo' && v.card.image.indexOf('/api/camera/') === 0;

export interface LiveDeps {
  open(): Promise<string>; // POST /api/camera/live/open: the HLS URL
  close(): void; // POST /api/camera/live/close, fire and forget
  show(view: { url: string | null; message: string }): void; // draw the view (message while there is no url)
  hide(): void;
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export function createLive(d: LiveDeps) {
  const setT = d.setTimer || ((f, ms) => setTimeout(f, ms));
  const clearT = d.clearTimer || ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let active = false;
  let ticket = 0; // an answer for a view that has been closed is ignored
  let timer: unknown;

  function end(): void {
    active = false;
    ticket++;
    clearT(timer);
    d.hide();
    d.close();
  }

  return {
    isOpen: () => active,
    open(): void {
      if (active) return;
      active = true;
      const mine = ++ticket;
      d.show({ url: null, message: STARTING });
      const keepAlive = () => {
        timer = setT(() => {
          if (mine !== ticket) return;
          d.open().then(() => {}, () => {}); // the answer is the same stream; a failure shows nowhere, the next one tries again
          keepAlive();
        }, KEEPALIVE_MS);
      };
      keepAlive();
      d.open().then(
        (url) => mine === ticket && d.show({ url, message: STARTING }), // the caller clears it once the video plays
        () => mine === ticket && d.show({ url: null, message: 'The camera is not available right now.' }),
      );
    },
    close(): void {
      if (active) end();
    },
    /** A key while the view is open: Back closes it (true), the rest does nothing. */
    key(e: RemoteEvent): boolean {
      if (e.key !== 'back' || !active) return false;
      end();
      return true;
    },
  };
}
export type Live = ReturnType<typeof createLive>;
