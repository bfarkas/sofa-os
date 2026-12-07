import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HaConfig } from './config.ts';
import { WebSocketServer } from 'ws';
import { checkWrite, createHaClient, haCommand, WriteRefused, type ServiceCall } from './ha.ts';

const ha: HaConfig = {
  url: 'http://ha.test:8123',
  token: 'test-token',
  tvEntity: 'media_player.samung_tv',
  remoteEntity: 'remote.samung_tv',
  tvHost: '192.168.42.54',
  notifyServices: ['mobile_app_hidekis_iphone', 'mobile_app_ioannas_iphone'],
};

function fakeHa(config = ha) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('[]', { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, client: createHaClient(config, fetchFn) };
}

test('allowed: turn this TV off', async () => {
  const { calls, client } = fakeHa();
  await client.turnOffTv();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://ha.test:8123/api/services/media_player/turn_off');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { entity_id: 'media_player.samung_tv' });
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer test-token');
});

test("Sofa Home is brought to the front through the TV's own REST API, a fixed URL with no data", async () => {
  const { calls, client } = fakeHa();
  await client.launchSofaHome();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://192.168.42.54:8001/api/v2/applications/sofahome01.SofaHome');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.headers, undefined, 'the Home Assistant token never goes to the TV');
  await assert.rejects(fakeHa({ ...ha, tvHost: undefined }).client.launchSofaHome(), /no TV host/);
});

test("whether Sofa Home is in front is read from the TV's REST API with a GET on the same URL; no answer means no", async () => {
  const seen: RequestInit[] = [];
  const tv = (answer: () => Response) => createHaClient(ha, (async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://192.168.42.54:8001/api/v2/applications/sofahome01.SofaHome');
    seen.push(init);
    return answer();
  }) as unknown as typeof fetch);
  assert.equal(await tv(() => Response.json({ running: true, visible: true })).sofaHomeVisible(), true);
  assert.equal(await tv(() => Response.json({ running: true, visible: false })).sofaHomeVisible(), false, 'standby: running hidden');
  assert.equal(await tv(() => { throw new TypeError('fetch failed'); }).sofaHomeVisible(), false, 'standby: the network is down');
  assert.ok(seen.every((i) => i.method === undefined && i.body === undefined && i.headers === undefined), 'a plain GET, no token');
  assert.equal(await createHaClient({ ...ha, tvHost: undefined }).sofaHomeVisible(), false);
});

test("allowed: notify the adults' phones", async () => {
  const { calls, client } = fakeHa();
  await client.notifyAdults('5 minutes left', { title: 'Kids Mode', data: { actions: [{ action: 'SOFA_TOPUP_5', title: '+5 min' }] } });
  assert.deepEqual(calls.map((c) => c.url), [
    'http://ha.test:8123/api/services/notify/mobile_app_hidekis_iphone',
    'http://ha.test:8123/api/services/notify/mobile_app_ioannas_iphone',
  ]);
});

test('allowed: forward a Phone Remote key to this TV', async () => {
  const { calls, client } = fakeHa();
  await client.sendKey('KEY_ENTER');
  assert.equal(calls[0].url, 'http://ha.test:8123/api/services/remote/send_command');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { entity_id: 'remote.samung_tv', command: 'KEY_ENTER' });
});

test('allowed: refresh the front door snapshot, and only that button', async () => {
  const { calls, client } = fakeHa();
  await client.pressFrontdoorRefresh();
  assert.equal(calls[0].url, 'http://ha.test:8123/api/services/button/press');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { entity_id: 'button.outside_bosch_frontdoor_refresh_snapshot' });
});

const refused: [string, ServiceCall][] = [
  ['another button', { domain: 'button', service: 'press', data: { entity_id: 'button.garage_door' } }],
  ['the snapshot button with a second target', { domain: 'button', service: 'press', data: { entity_id: 'button.outside_bosch_frontdoor_refresh_snapshot', area_id: 'hall' } }],
  ['toggling the live stream switch', { domain: 'switch', service: 'toggle', data: { entity_id: 'switch.outside_bosch_frontdoor_live_stream' } }],
  ['another domain', { domain: 'light', service: 'turn_on', data: { entity_id: 'light.living_room' } }],
  ['a Home Assistant restart', { domain: 'homeassistant', service: 'restart', data: {} }],
  ['turning on the TV', { domain: 'media_player', service: 'turn_on', data: { entity_id: 'media_player.samung_tv' } }],
  ['turning off another player', { domain: 'media_player', service: 'turn_off', data: { entity_id: 'media_player.kitchen' } }],
  ['turn-off with an entity list', { domain: 'media_player', service: 'turn_off', data: { entity_id: ['media_player.samung_tv', 'media_player.kitchen'] } }],
  ['turn-off widened by area', { domain: 'media_player', service: 'turn_off', data: { entity_id: 'media_player.samung_tv', area_id: 'living_room' } }],
  ['turn-off with no target', { domain: 'media_player', service: 'turn_off', data: {} }],
  ['notify to an unknown phone', { domain: 'notify', service: 'mobile_app_guest', data: { message: 'hi' } }],
  ['notify to every device', { domain: 'notify', service: 'notify', data: { message: 'hi' } }],
  ['notify without a message', { domain: 'notify', service: 'mobile_app_hidekis_iphone', data: { title: 'x' } }],
  ['a key to another remote', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.bedroom', command: 'KEY_ENTER' } }],
  ['a non-key command', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.samung_tv', command: 'power_on' } }],
  ['power', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.samung_tv', command: 'KEY_POWER' } }],
  ['source', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.samung_tv', command: 'KEY_SOURCE' } }],
  ['a list with one key outside the Phone Remote set', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.samung_tv', command: ['KEY_UP', 'KEY_CHUP'] } }],
  ['a key held down', { domain: 'remote', service: 'send_command', data: { entity_id: 'remote.samung_tv', command: 'KEY_POWER', hold_secs: 5 } }],
  ['remote.turn_off', { domain: 'remote', service: 'turn_off', data: { entity_id: 'remote.samung_tv' } }],
  ['turn-off of every player', { domain: 'media_player', service: 'turn_off', data: { entity_id: 'all' } }],
  ['pausing the TV', { domain: 'media_player', service: 'media_pause', data: { entity_id: 'media_player.samung_tv' } }],
  ['notify with an added target', { domain: 'notify', service: 'mobile_app_hidekis_iphone', data: { message: 'hi', target: ['mobile_app_guest'] } }],
  ['launching an app through Home Assistant', { domain: 'media_player', service: 'play_media', data: { entity_id: 'media_player.samung_tv', media_content_type: 'app', media_content_id: 'sofahome01.SofaHome' } }],
  ['selecting a source', { domain: 'media_player', service: 'select_source', data: { entity_id: 'media_player.samung_tv', source: 'KiKA' } }],
  ['a persistent notification', { domain: 'persistent_notification', service: 'create', data: { message: 'hi' } }],
];

for (const [label, call] of refused) {
  test(`refused: ${label}`, async () => {
    assert.throws(() => checkWrite(call, ha), WriteRefused);
    const { calls, client } = fakeHa();
    await assert.rejects(client.callService(call), WriteRefused);
    assert.equal(calls.length, 0, 'nothing reaches Home Assistant');
  });
}

test('getState rejects anything but an entity id', () => {
  const { client } = fakeHa();
  assert.throws(() => client.getState('../config'), /not an entity id/);
});

test('dry run: allowed writes pass the guard and are logged, not sent; everything else is still refused', async () => {
  const { calls, client } = fakeHa({ ...ha, dryRun: true });
  await client.turnOffTv();
  await client.launchSofaHome();
  await client.notifyAdults('5 minutes left');
  await client.sendKey('KEY_ENTER');
  assert.equal(calls.length, 0);
  for (const [, call] of refused) await assert.rejects(client.callService(call), WriteRefused);
});

test('allowed: the front door live stream switch on and off, and only that switch', async () => {
  const { calls, client } = fakeHa();
  await client.setFrontdoorLive(true);
  await client.setFrontdoorLive(false);
  assert.deepEqual(calls.map((c) => c.url), ['http://ha.test:8123/api/services/switch/turn_on', 'http://ha.test:8123/api/services/switch/turn_off']);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { entity_id: 'switch.outside_bosch_frontdoor_live_stream' });
  for (const call of [
    { domain: 'switch', service: 'turn_on', data: { entity_id: 'switch.outside_bosch_frontdoor_live_stream', extra: 1 } },
    { domain: 'switch', service: 'turn_on', data: { entity_id: 'switch.bosch_backdoor_live_stream' } },
    { domain: 'switch', service: 'toggle', data: { entity_id: 'switch.outside_bosch_frontdoor_live_stream' } },
    { domain: 'switch', service: 'turn_off', data: { entity_id: ['switch.outside_bosch_frontdoor_live_stream', 'switch.other'] } },
    { domain: 'switch', service: 'turn_off', data: {} },
  ] as ServiceCall[]) assert.throws(() => checkWrite(call, ha), WriteRefused);
});

test('allowed: turn on a sofa_start script (Session 43), and nothing else in the script domain', async () => {
  const { calls, client } = fakeHa();
  await client.startInput('script.sofa_start_ps5');
  assert.equal(calls[0].url, 'http://ha.test:8123/api/services/script/turn_on');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { entity_id: 'script.sofa_start_ps5' });
  for (const call of [
    { domain: 'script', service: 'turn_on', data: { entity_id: 'script.wake_pc' } },
    { domain: 'script', service: 'turn_on', data: { entity_id: 'script.sofa_start_ps5', variables: {} } },
    { domain: 'script', service: 'turn_on', data: { entity_id: ['script.sofa_start_ps5'] } },
    { domain: 'script', service: 'turn_off', data: { entity_id: 'script.sofa_start_ps5' } },
    { domain: 'script', service: 'sofa_start_ps5', data: {} },
    { domain: 'script', service: 'turn_on', data: { entity_id: 'script.sofa_start_PS5' } },
  ] as ServiceCall[]) assert.throws(() => checkWrite(call, ha), WriteRefused);
});

test('camera/stream over the WebSocket: auth, one command, an absolute URL back', async () => {
  const wss = new WebSocketServer({ port: 0 });
  const seen: unknown[] = [];
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      seen.push(m);
      if (m.type === 'auth') ws.send(JSON.stringify({ type: 'auth_ok' }));
      else ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: { url: '/api/hls/TOKEN/master_playlist.m3u8' } }));
    });
  });
  const port = (wss.address() as { port: number }).port;
  try {
    const url = `http://127.0.0.1:${port}`;
    const client = createHaClient({ ...ha, url });
    assert.equal(await client.frontdoorStreamUrl(), url + '/api/hls/TOKEN/master_playlist.m3u8');
    assert.deepEqual(seen, [{ type: 'auth', access_token: 'test-token' }, { type: 'camera/stream', entity_id: 'camera.outside_bosch_frontdoor', format: 'hls', id: 1 }]);
    await assert.rejects(haCommand({ ...ha, url: 'http://127.0.0.1:1' }, { type: 'x' }, 500));
  } finally {
    wss.close();
  }
});
