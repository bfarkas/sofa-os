import WebSocket from 'ws';
import { INPUT_SCRIPT, REMOTE_KEYS } from '@sofa/shared';
import type { HaConfig } from './config.ts';
import { log } from './log.ts';

// Home Assistant client. Every service call passes the write guard, which allows exactly the
// spec's writes (Home Assistant and household information) and refuses everything else.
// A new write needs a spec decision first, then a rule here and a test.
// Two calls go to the TV itself, not to Home Assistant: launchSofaHome and sofaHomeVisible, one fixed URL with no data (see there).

export interface ServiceCall {
  domain: string;
  service: string;
  data: Record<string, unknown>;
}

export class WriteRefused extends Error {}
/** A Home Assistant answer that was not OK; the status lets a reader tell a missing entity (404) from an outage. */
export class HaHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const KEYS: string[] = Object.values(REMOTE_KEYS); // only the Phone Remote's keys, not any KEY_*
export const FRONTDOOR_SNAPSHOT = 'image.outside_bosch_frontdoor_last_snapshot';
export const FRONTDOOR_REFRESH = 'button.outside_bosch_frontdoor_refresh_snapshot';
export const FRONTDOOR_CAMERA = 'camera.outside_bosch_frontdoor';
export const FRONTDOOR_LIVE = 'switch.outside_bosch_frontdoor_live_stream'; // the Bosch integration opens a stream only while this is on
export const SOFA_HOME_APP_ID = 'sofahome01.SofaHome'; // tv/app/config.xml
const ENTITY = /^[a-z_]+\.[a-z0-9_]+$/;

function onlyKeys(data: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(data).every((k) => allowed.includes(k));
}

/** Throws WriteRefused unless the call is one of the six allowed writes, aimed at this TV or the adults' phones. */
export function checkWrite(call: ServiceCall, ha: HaConfig): void {
  const { domain, service, data } = call;
  const name = `${domain}.${service}`;
  // 1. Turn this TV off when the Watch Allowance reaches zero.
  if (name === 'media_player.turn_off' && onlyKeys(data, ['entity_id']) && data.entity_id === ha.tvEntity) return;
  // 2. Send the Watch Allowance notification to the adults' phones.
  if (domain === 'notify' && ha.notifyServices.includes(service) && onlyKeys(data, ['message', 'title', 'data']) && typeof data.message === 'string') return;
  // 3. Forward Phone Remote keys to this TV.
  if (name === 'remote.send_command' && onlyKeys(data, ['entity_id', 'command']) && data.entity_id === ha.remoteEntity) {
    const cmd = data.command;
    if ((typeof cmd === 'string' && KEYS.includes(cmd)) || (Array.isArray(cmd) && cmd.length > 0 && cmd.every((c) => typeof c === 'string' && KEYS.includes(c)))) return;
  }
  // 4. Ask the front door camera for a new snapshot (Session 41): the one button, nothing else.
  if (name === 'button.press' && onlyKeys(data, ['entity_id']) && data.entity_id === FRONTDOOR_REFRESH) return;
  // 5. Switch the front door camera's live stream on and off (Session 42): exactly that switch, nothing else.
  if ((name === 'switch.turn_on' || name === 'switch.turn_off') && onlyKeys(data, ['entity_id']) && data.entity_id === FRONTDOOR_LIVE) return;
  // 6. Start a console (Session 43): turn on one script.sofa_start_* (Denon source and wake), never anything that turns a console off.
  if (name === 'script.turn_on' && onlyKeys(data, ['entity_id']) && typeof data.entity_id === 'string' && INPUT_SCRIPT.test(data.entity_id)) return;
  throw new WriteRefused(`Home Assistant write refused: ${name} ${JSON.stringify(data)}`);
}

/** One Home Assistant WebSocket command (auth, then `msg` with id 1) and its result. For reads that REST does not offer (camera/stream). */
export function haCommand(ha: HaConfig, msg: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(ha.url.replace(/^http/, 'ws') + '/api/websocket', { handshakeTimeout: timeoutMs });
    const timer = setTimeout(() => fail(new Error('Home Assistant WebSocket: timeout')), timeoutMs);
    const done = (f: () => void) => (clearTimeout(timer), ws.removeAllListeners(), ws.on('error', () => {}), ws.close(), f());
    const fail = (e: Error) => done(() => reject(e));
    ws.on('error', fail);
    ws.on('close', () => fail(new Error('Home Assistant WebSocket closed')));
    ws.on('message', (raw) => {
      let m: { type?: string; success?: boolean; result?: unknown; error?: { message?: string } };
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: ha.token }));
      else if (m.type === 'auth_ok') ws.send(JSON.stringify({ ...msg, id: 1 }));
      else if (m.type === 'auth_invalid') fail(new Error('Home Assistant refused the token'));
      else if (m.type === 'result') (m.success ? done(() => resolve(m.result)) : fail(new Error('Home Assistant ' + String(msg.type) + ': ' + (m.error?.message ?? 'failed'))));
    });
  });
}

export type HaClient = ReturnType<typeof createHaClient>;

export function createHaClient(ha: HaConfig, fetchFn: typeof fetch = fetch) {
  async function request(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetchFn(ha.url + path, {
      ...init,
      headers: { Authorization: `Bearer ${ha.token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new HaHttpError(`Home Assistant ${init?.method ?? 'GET'} ${path}: HTTP ${res.status}`, res.status);
    return res.json();
  }

  async function callService(call: ServiceCall): Promise<unknown> {
    checkWrite(call, ha);
    if (ha.dryRun) {
      log.info('home assistant dry run', { service: `${call.domain}.${call.service}`, data: call.data });
      return null;
    }
    return request(`/api/services/${call.domain}/${call.service}`, { method: 'POST', body: JSON.stringify(call.data) });
  }

  return {
    callService,
    getState(entityId: string): Promise<unknown> {
      if (!ENTITY.test(entityId)) throw new Error(`not an entity id: ${entityId}`);
      return request(`/api/states/${entityId}`);
    },
    /** The picture of an image entity, through Home Assistant's image proxy (a read). */
    async getImage(entityId: string): Promise<{ body: Buffer; type: string }> {
      if (!/^image\.[a-z0-9_]+$/.test(entityId)) throw new Error(`not an image entity: ${entityId}`);
      const res = await fetchFn(`${ha.url}/api/image_proxy/${entityId}`, { headers: { Authorization: `Bearer ${ha.token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new HaHttpError(`Home Assistant GET image_proxy/${entityId}: HTTP ${res.status}`, res.status);
      return { body: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') ?? 'image/jpeg' };
    },
    pressFrontdoorRefresh: () => callService({ domain: 'button', service: 'press', data: { entity_id: FRONTDOOR_REFRESH } }),
    setFrontdoorLive: (on: boolean) => callService({ domain: 'switch', service: on ? 'turn_on' : 'turn_off', data: { entity_id: FRONTDOOR_LIVE } }),
    /** The camera's HLS playlist as an absolute URL, with Home Assistant's short-lived token in the path (a read: `camera/stream`). */
    async frontdoorStreamUrl(): Promise<string> {
      const r = (await haCommand(ha, { type: 'camera/stream', entity_id: FRONTDOOR_CAMERA, format: 'hls' })) as { url?: unknown } | null;
      if (!r || typeof r.url !== 'string' || !r.url.startsWith('/')) throw new Error('Home Assistant gave no stream URL');
      return ha.url + r.url;
    },
    /** Runs a console's start script; script.turn_on returns at once while the script waits for the console. */
    startInput: (script: string) => callService({ domain: 'script', service: 'turn_on', data: { entity_id: script } }),
    turnOffTv: () => callService({ domain: 'media_player', service: 'turn_off', data: { entity_id: ha.tvEntity } }),
    /**
     * Brings Sofa Home to the front, so the TV's Start Last App powers on into it. Through the TV's own REST API (port
     * 8001, no pairing): Home Assistant's play_media (ed.apps.launch) is accepted but ignored for this sideloaded app
     * (tried live 2026-11-09). The URL is fixed, so it can launch nothing else.
     */
    async launchSofaHome(): Promise<void> {
      const url = `http://${ha.tvHost}:8001/api/v2/applications/${SOFA_HOME_APP_ID}`;
      if (!ha.tvHost) throw new Error('no TV host configured (SOFA_TV_HOST)');
      if (ha.dryRun) return void log.info('tv dry run', { launch: SOFA_HOME_APP_ID });
      const res = await fetchFn(url, { method: 'POST', signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`TV launch ${SOFA_HOME_APP_ID}: HTTP ${res.status}`);
    },
    /**
     * Whether the TV says Sofa Home is in front: a GET on the same fixed URL, which only reads. False when the TV does not
     * answer. Sofa Home's own page cannot tell: in standby the TV restarts it with document.hidden false (live 2026-11-09).
     */
    async sofaHomeVisible(): Promise<boolean> {
      if (!ha.tvHost) return false;
      try {
        const res = await fetchFn(`http://${ha.tvHost}:8001/api/v2/applications/${SOFA_HOME_APP_ID}`, { signal: AbortSignal.timeout(2_000) });
        return res.ok && ((await res.json()) as { visible?: unknown }).visible === true;
      } catch {
        return false; // in standby the TV's network is down
      }
    },
    notifyAdults: (message: string, extra: { title?: string; data?: Record<string, unknown> } = {}) =>
      Promise.all(ha.notifyServices.map((service) => callService({ domain: 'notify', service, data: { message, ...extra } }))),
    sendKey: (key: string) => callService({ domain: 'remote', service: 'send_command', data: { entity_id: ha.remoteEntity, command: key } }),
  };
}

/**
 * Listens for one Home Assistant event type over its WebSocket API and reconnects after a drop. Read-only: it sends
 * nothing but auth and subscribe_events, so no write can get past the guard this way. Events during a drop are lost.
 */
export function subscribeEvents(ha: HaConfig, eventType: string, onEvent: (data: Record<string, unknown>) => void, retryMs = 5000): () => void {
  let ws: WebSocket;
  let stopped = false;
  let down = false; // log a drop once, not on every retry
  let retry: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    ws = new WebSocket(ha.url.replace(/^http/, 'ws') + '/api/websocket', { handshakeTimeout: 10_000 });
    let alive = true;
    let beat: ReturnType<typeof setInterval> | undefined;
    ws.on('open', () => {
      // A connection that dies without a close (a host gone from the LAN) would otherwise wait forever.
      beat = setInterval(() => (alive ? ((alive = false), ws.ping()) : ws.terminate()), 30_000);
    });
    ws.on('pong', () => (alive = true));
    ws.on('message', (raw) => {
      let msg: { type?: string; success?: boolean; error?: unknown; event?: { event_type?: string; data?: Record<string, unknown> } };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: ha.token }));
      else if (msg.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: eventType }));
      else if (msg.type === 'auth_invalid') log.warn('home assistant refused the token', { eventType });
      else if (msg.type === 'result') {
        if (msg.success) log.info('home assistant events subscribed', { eventType });
        else log.warn('home assistant subscription failed', { eventType, error: msg.error });
        down = false;
      } else if (msg.type === 'event' && msg.event?.event_type === eventType) onEvent(msg.event.data ?? {});
    });
    ws.on('error', () => {}); // a close follows
    ws.on('close', () => {
      clearInterval(beat);
      if (stopped) return;
      if (!down) log.warn('home assistant events disconnected, retrying', { eventType });
      down = true;
      retry = setTimeout(connect, retryMs);
    });
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    ws.close();
  };
}
