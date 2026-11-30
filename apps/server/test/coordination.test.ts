// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { database } from '../src/db.js';
import { providers } from '../src/providers.js';
const destination = { latitude: 41.9, longitude: 12.49, label: 'School' };
const raw = { latitude: 41.91234567, longitude: 12.49876543, accuracy: 8 };
async function fixture(file?: string) {
  let clock = Date.now();
  const db = await database(file || process.env.TEST_DATABASE_URL || ':memory:');
  const route = {
    distanceMeters: 1200,
    durationSeconds: 600,
    geometry: [raw, destination],
    instructions: ['Walk to the destination'],
    provider: 'TEST FIXTURE — not a real route',
    mode: 'walking' as const,
    calculatedAt: new Date(clock).toISOString(),
    limitations: [],
  };
  let routeHandler = async () => route;
  const appState = await createApp({
    allowFixturePasswords: true,
    db,
    now: () => clock,
    providers: { route: async () => routeHandler(), search: async () => [destination] },
  });
  const { app } = appState;
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const suffix = randomUUID().slice(0, 8);
  async function call(
    path: string,
    token?: string,
    body?: unknown,
    method = body ? 'POST' : 'GET',
  ) {
    const res = await fetch(address + '/api/v1' + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  }
  async function account(name: string) {
    const result = await call('/auth/register', undefined, {
      email: `${name}-${suffix}@example.test`,
      username: name + '_' + suffix,
      name,
      password: 'test-only-password-123',
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  const alice = await account('alice'),
    bob = await account('bob'),
    eve = await account('eve');
  const created = await call('/journeys', alice.token, {
    title: 'School together',
    destination,
    mode: 'walking',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.id;
  async function invite(target = bob) {
    const i = await call('/journeys/' + id + '/invite', alice.token, {
      username: target.profile.username,
    });
    assert.equal(i.status, 200);
    return i.data.token;
  }
  async function joinBob() {
    const accepted = await call('/invitations/accept', bob.token, { token: await invite() });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  }
  async function share(mode: string = 'precise', expiresAt = clock + 60000, allowMeeting = false) {
    const result = await call('/journeys/' + id + '/sharing', alice.token, {
      mode,
      expiresAt,
      viewers: [bob.profile.id],
      allowMeeting,
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  async function publish(timestamp = clock) {
    return call('/journeys/' + id + '/location', alice.token, { ...raw, timestamp });
  }
  async function view(token = bob.token) {
    return call('/journeys/' + id, token);
  }
  return {
    ...appState,
    overrideRoute: (fn: () => Promise<typeof route>) => {
      routeHandler = fn;
    },
    routeFixture: route,
    db,
    address,
    call,
    alice,
    bob,
    eve,
    id,
    invite,
    joinBob,
    share,
    publish,
    view,
    clock: () => clock,
    advance: (ms: number) => (clock += ms),
    close: () => app.close(),
  };
}
async function socketClient(f: Awaited<ReturnType<typeof fixture>>, token: string) {
  const ticket = await f.call('/journeys/' + f.id + '/ws-ticket', token, {});
  assert.equal(ticket.status, 200);
  const socket = new WebSocket(f.address.replace('http:', 'ws:') + '/api/v1/live');
  const events: any[] = [];
  socket.on('message', (m) => events.push(JSON.parse(m.toString())));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => {
      socket.send(JSON.stringify({ ticket: ticket.data.ticket }));
      resolve();
    });
    socket.once('error', reject);
  });
  await until(() => events.length > 0);
  return { socket, events };
}
async function until(condition: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw Error('Timed out waiting for real-time event');
}
await test('two-user HTTP/WebSocket consent and revocation', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.view(f.eve.token)).status, 404);
    assert.equal((await f.publish()).status, 403);
    await f.joinBob();
    assert.equal(
      (await f.view()).data.participants.find((p: any) => p.id === f.alice.profile.id).sharing,
      'off',
    );
    const a = await socketClient(f, f.alice.token),
      b = await socketClient(f, f.bob.token);
    try {
      await f.share();
      assert.equal((await f.publish()).status, 200);
      await until(() => b.events.some((e) => e.data?.participants.some((p: any) => p.location)));
      const last = b.events.at(-1);
      assert.equal(
        last.data.participants.find((p: any) => p.id === f.alice.profile.id).location.latitude,
        raw.latitude,
      );
      assert.equal(
        (await f.call('/journeys/' + f.id + '/sharing', f.alice.token, undefined, 'DELETE')).status,
        200,
      );
      await until(() => b.events.at(-1).data?.participants.every((p: any) => !p.location));
      assert.equal((await f.publish()).status, 403);
      assert.equal((await f.db.all('SELECT * FROM live_locations')).length, 0);
      assert.ok(a.events.length > 1);
      assert.equal((await f.call('/journeys/' + f.id + '/ws-ticket', f.eve.token, {})).status, 404);
    } finally {
      a.socket.close();
      b.socket.close();
    }
  } finally {
    await f.close();
  }
});
await test('approximate locations are coarse in storage, REST and WebSocket', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('approximate');
    const client = await socketClient(f, f.bob.token);
    try {
      await f.publish();
      await until(() =>
        client.events.some((e) => e.data?.participants.some((p: any) => p.location)),
      );
      const snapshot = (await f.view()).data;
      const fix = snapshot.participants.find((p: any) => p.id === f.alice.profile.id).location;
      assert.notEqual(fix.latitude, raw.latitude);
      assert.notEqual(fix.longitude, raw.longitude);
      assert.ok(fix.accuracy >= 1600);
      const dbFix = (await f.db.all('SELECT * FROM live_locations WHERE journey_id=?', [f.id]))[0];
      assert.equal(dbFix.latitude, fix.latitude);
      assert.ok(!JSON.stringify(client.events).includes(String(raw.latitude)));
      assert.ok(!JSON.stringify(snapshot).includes(String(raw.longitude)));
    } finally {
      client.socket.close();
    }
  } finally {
    await f.close();
  }
});
await test('ETA-only rejects coordinates, never exposes origin or route geometry', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('eta');
    assert.equal((await f.publish()).status, 403);
    const eta = await f.call('/journeys/' + f.id + '/eta', f.alice.token, {
      origin: { latitude: raw.latitude, longitude: raw.longitude },
    });
    assert.equal(eta.status, 200);
    const snapshot = (await f.view()).data;
    assert.ok(snapshot.participants.find((p: any) => p.id === f.alice.profile.id).eta);
    assert.ok(!JSON.stringify(snapshot).includes(String(raw.latitude)));
    assert.ok(!JSON.stringify(snapshot).includes('geometry'));
    assert.equal(
      (await f.db.all('SELECT * FROM live_locations WHERE journey_id=?', [f.id])).length,
      0,
    );
  } finally {
    await f.close();
  }
});
await test('expiry, staleness and retention fail closed', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('precise', f.clock() + 3600000);
    await f.publish();
    f.advance(61000);
    let fix = (await f.view()).data.participants.find(
      (p: any) => p.id === f.alice.profile.id,
    ).location;
    assert.equal(fix.stale, true);
    f.advance(300000);
    assert.equal(
      (await f.view()).data.participants.find((p: any) => p.id === f.alice.profile.id).location,
      undefined,
    );
    await f.share('precise', f.clock() + 5000);
    await f.publish();
    f.advance(6000);
    await f.maintenance();
    assert.equal(
      (await f.view()).data.participants.find((p: any) => p.id === f.alice.profile.id).sharing,
      'off',
    );
    assert.equal((await f.publish()).status, 403);
  } finally {
    await f.close();
  }
});
await test('participant removal and blocking revoke live access and prevent rejoining', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share();
    await f.publish();
    const oldInvite = await f.invite(f.eve);
    await f.call('/blocks', f.alice.token, { userId: f.bob.profile.id });
    const view = (await f.view()).data;
    assert.equal(
      view.participants.some((p: any) => p.id === f.alice.profile.id),
      false,
    );
    assert.equal(
      (
        await f.call('/journeys/' + f.id + '/invite', f.alice.token, {
          username: f.bob.profile.username,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await f.call(
          '/journeys/' + f.id + '/participants/' + f.bob.profile.id,
          f.alice.token,
          undefined,
          'DELETE',
        )
      ).status,
      200,
    );
    assert.equal((await f.view()).status, 404);
    assert.equal(
      (await f.call('/invitations/accept', f.bob.token, { token: oldInvite })).status,
      404,
    );
  } finally {
    await f.close();
  }
});
await test('invitations are single use, targeted, revocable and explicitly declined', async () => {
  const f = await fixture();
  try {
    const invitation = await f.invite();
    assert.equal(
      (await f.call('/invitations/accept', f.eve.token, { token: invitation })).status,
      404,
    );
    assert.equal(
      (await f.call('/invitations/accept', f.bob.token, { token: invitation })).status,
      200,
    );
    assert.equal(
      (await f.call('/invitations/accept', f.bob.token, { token: invitation })).status,
      404,
    );
    await f.invite(f.eve);
    const pending = (await f.call('/invitations', f.eve.token)).data;
    assert.equal(pending.length, 1);
    await f.call('/invitations/' + pending[0].id + '/decline', f.eve.token, {});
    assert.equal((await f.call('/invitations', f.eve.token)).data.length, 0);
  } finally {
    await f.close();
  }
});
await test('organizers cannot set another member’s sharing and completion clears grants', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    assert.equal(
      (
        await f.call('/journeys/' + f.id + '/sharing', f.alice.token, {
          mode: 'precise',
          userId: f.bob.profile.id,
          viewers: [f.bob.profile.id],
          expiresAt: f.clock() + 60000,
        })
      ).status,
      400,
    );
    assert.equal((await f.call('/journeys/' + f.id + '/complete', f.bob.token, {})).status, 403);
    await f.share();
    await f.publish();
    assert.equal((await f.call('/journeys/' + f.id + '/complete', f.alice.token, {})).status, 200);
    assert.equal((await f.publish()).status, 409);
    assert.equal((await f.db.all('SELECT * FROM grants WHERE journey_id=?', [f.id])).length, 0);
  } finally {
    await f.close();
  }
});
await test('invalid, stale and out-of-order fixes rejected', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share();
    assert.equal(
      (
        await f.call('/journeys/' + f.id + '/location', f.alice.token, {
          ...raw,
          latitude: 91,
          timestamp: f.clock(),
        })
      ).status,
      400,
    );
    assert.equal((await f.publish(f.clock() - 130000)).status, 400);
    assert.equal((await f.publish()).status, 200);
    assert.equal((await f.publish()).status, 409);
    f.advance(5000);
    assert.equal((await f.publish()).status, 200);
  } finally {
    await f.close();
  }
});
await test('meeting proposals require membership and comparison requires separate consent', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    const proposed = await f.call('/journeys/' + f.id + '/meeting-points', f.bob.token, {
      place: destination,
    });
    assert.equal(proposed.status, 200);
    const proposal = proposed.data.proposals[0].id;
    assert.equal(
      (
        await f.call(
          '/journeys/' + f.id + '/meeting-points/' + proposal + '/confirm',
          f.bob.token,
          {},
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.call(
          '/journeys/' + f.id + '/meeting-points/' + proposal + '/confirm',
          f.alice.token,
          {},
        )
      ).status,
      200,
    );
    await f.share();
    await f.publish();
    const suggest = await f.call('/journeys/' + f.id + '/meeting-points/suggest', f.alice.token, {
      candidates: [destination],
    });
    assert.equal(suggest.status, 409);
  } finally {
    await f.close();
  }
});
await test('chat, manual delays, arrival and friend request lifecycle', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    assert.equal(
      (await f.call('/friends/requests', f.alice.token, { username: f.bob.profile.username }))
        .status,
      200,
    );
    const request = (await f.call('/friends', f.bob.token)).data[0];
    assert.equal(
      (await f.call('/friends/requests/' + request.id + '/accept', f.bob.token, {})).status,
      200,
    );
    await f.call('/journeys/' + f.id + '/messages', f.bob.token, { body: 'At the entrance' });
    const delayed = await f.call(
      '/journeys/' + f.id + '/status',
      f.bob.token,
      { status: 'delayed', delayMinutes: 5 },
      'PATCH',
    );
    assert.equal(
      delayed.data.participants.find((p: any) => p.id === f.bob.profile.id).delayMinutes,
      5,
    );
    await f.share();
    await f.publish();
    await f.call('/journeys/' + f.id + '/status', f.alice.token, { status: 'arrived' }, 'PATCH');
    assert.equal(
      (
        await f.db.all('SELECT * FROM grants WHERE journey_id=? AND user_id=?', [
          f.id,
          f.alice.profile.id,
        ])
      ).length,
      0,
    );
    assert.equal((await f.view()).data.messages[0].body, 'At the entrance');
  } finally {
    await f.close();
  }
});
await test('refresh rotates sessions and logout revokes WebSocket access', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    const client = await socketClient(f, f.bob.token);
    try {
      const refreshed = await f.call('/auth/refresh', f.bob.token, {});
      assert.equal(refreshed.status, 200);
      assert.equal((await f.view()).status, 401);
      assert.equal((await f.view(refreshed.data.token)).status, 200);
      await until(() => client.events.some((e) => e.type === 'access.revoked'));
    } finally {
      client.socket.close();
    }
  } finally {
    await f.close();
  }
});
await test('SQL persistence survives reopening and never restores collection consent on a client', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pathway-test-'));
  const path = join(dir, 'test.sqlite');
  let token: string, id: string;
  const f = await fixture(path);
  try {
    token = f.alice.token;
    id = f.id;
  } finally {
    await f.close();
  }
  const state = await createApp({ allowFixturePasswords: true, db: await database(path) });
  try {
    const response = await state.app.inject({
      url: '/api/v1/journeys/' + id!,
      headers: { authorization: 'Bearer ' + token! },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().title, 'School together');
    assert.equal(response.json().myGrant, undefined);
  } finally {
    await state.app.close();
    await rm(dir, { recursive: true });
  }
});
await test('unconfigured providers return explicit failures, never fictional routes', async () => {
  const p = providers({});
  await assert.rejects(() => p.route(raw, destination, 'walking'), /not configured/);
  await assert.rejects(() => p.search('station'), /not configured/);
});

await test('slow routing cannot delay revocation or resurrect an ETA', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('eta');
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((r) => (started = r));
    const hold = new Promise<void>((r) => (release = r));
    f.overrideRoute(async () => {
      started();
      await hold;
      return f.routeFixture;
    });
    const calculation = f.call('/journeys/' + f.id + '/eta', f.alice.token, {
      origin: { latitude: raw.latitude, longitude: raw.longitude },
    });
    await began;
    const stopped = await Promise.race([
      f.call('/journeys/' + f.id + '/sharing', f.alice.token, undefined, 'DELETE'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error('Revocation blocked by provider')), 1000),
      ),
    ]);
    assert.equal(stopped.status, 200);
    release();
    assert.equal((await calculation).status, 409);
    assert.equal((await f.db.all('SELECT * FROM etas WHERE journey_id=?', [f.id])).length, 0);
  } finally {
    await f.close();
  }
});

await test('browser preflight permits revocation and participant status updates', async () => {
  const f = await fixture();
  try {
    const result = await f.app.inject({
      method: 'OPTIONS',
      url: '/api/v1/journeys/' + f.id + '/sharing',
      headers: {
        origin: 'http://localhost:4173',
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': 'authorization',
      },
    });
    assert.equal(result.statusCode, 204);
    assert.ok(String(result.headers['access-control-allow-methods']).includes('DELETE'));
    assert.ok(String(result.headers['access-control-allow-methods']).includes('PATCH'));
  } finally {
    await f.close();
  }
});

await test('consented meeting ranking and group ETA are grounded in provider results', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('precise', f.clock() + 60000, true);
    await f.publish();
    const grant = await f.call('/journeys/' + f.id + '/sharing', f.bob.token, {
      mode: 'precise',
      viewers: [f.alice.profile.id],
      expiresAt: f.clock() + 60000,
      allowMeeting: true,
    });
    assert.equal(grant.status, 200);
    assert.equal(
      (
        await f.call('/journeys/' + f.id + '/location', f.bob.token, {
          ...destination,
          label: undefined,
          accuracy: 8,
          timestamp: f.clock(),
        })
      ).status,
      200,
    );
    for (const person of [f.alice, f.bob]) {
      assert.equal(
        (
          await f.call('/journeys/' + f.id + '/eta', person.token, {
            origin: { latitude: raw.latitude, longitude: raw.longitude },
          })
        ).status,
        200,
      );
    }
    const view = (await f.view()).data;
    assert.equal(view.groupEtaComplete, true);
    assert.ok(view.groupArrival >= f.clock() + 600000);
    const ranked = await f.call('/journeys/' + f.id + '/meeting-points/suggest', f.alice.token, {
      candidates: [destination],
      optimization: 'latest',
    });
    assert.equal(ranked.status, 200, JSON.stringify(ranked.data));
    assert.deepEqual(ranked.data[0].durations, [600, 600]);
    assert.ok(ranked.data[0].safety.includes('confirmation'));
  } finally {
    await f.close();
  }
});

await test('routing ETA timestamps remain integer milliseconds for PostgreSQL', async () => {
  const f = await fixture();
  try {
    await f.joinBob();
    await f.share('precise');
    f.routeFixture.durationSeconds = 600.1234;
    const result = await f.call('/journeys/' + f.id + '/eta', f.alice.token, {
      origin: { latitude: raw.latitude, longitude: raw.longitude },
    });
    assert.equal(result.status, 200);
    const eta = result.data.participants.find((p: any) => p.id === f.alice.profile.id).eta;
    assert.ok(Number.isInteger(eta.arrival));
    assert.equal(eta.arrival, f.clock() + 600123);
  } finally {
    await f.close();
  }
});
