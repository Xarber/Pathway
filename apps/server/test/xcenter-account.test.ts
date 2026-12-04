// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { hash } from '../src/auth.js';
import { database } from '../src/db.js';

test('X-Center ID handoff is one-time and a subject keeps one Pathway identity', async (t) => {
  let now = Date.now();
  let exchanges = 0;
  let stored: {
    data: {
      appearance: 'light' | 'dark' | 'system';
      transport: 'cycling' | 'walking' | 'driving' | 'scooter' | 'transit';
    };
    revision: number;
  } | null = null;
  const db = await database(':memory:');
  const { app } = await createApp({
    db,
    now: () => now,
    account: {
      redirect: new URL('https://pathway.xcenter.it/api/account/callback'),
      clientId: 'pathway-fixture',
      async overview(grant) {
        assert.equal(grant.subject, 'synthetic-subject');
        return { givenName: 'QA', familyName: 'Person', name: 'QA Person', username: 'qa_person' };
      },
      async preferences(access, method, revision, data) {
        assert.equal(access, 'fixture-access');
        if (method === 'PUT') stored = { data: data!, revision: (revision ?? 0) + 1 };
        if (method === 'DELETE') stored = null;
        return stored;
      },
      async authorize(login) {
        const url = new URL('https://id.xcenter.it/auth');
        url.searchParams.set('state', login.state);
        return url;
      },
      async complete(query, login) {
        exchanges++;
        assert.equal(new URLSearchParams(query).get('state'), login.state);
        assert.equal(login.verifier.length, 43);
        assert.equal(login.nonce.length, 43);
        if (new URLSearchParams(query).has('error')) throw Error('Declined');
        return {
          subject: 'synthetic-subject',
          grant: {
            subject: 'synthetic-subject',
            access: 'fixture-access',
            accessExpiresAt: Date.now() + 600000,
          },
          name: 'QA Person',
          username: 'qa_person',
          authenticatedAt: now,
          staySignedIn: new URLSearchParams(query).get('code') === 'remember',
        };
      },
    },
  });
  t.after(() => app.close());
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1' + url, payload });
  const verifier = 'ab'.repeat(32);
  async function begin(browser: 'web' | 'native' = 'web') {
    const response = await post('/account/start', { challenge: hash(verifier), browser });
    assert.equal(response.statusCode, 200, response.body);
    const { handle, url } = response.json();
    const state = new URL(url).searchParams.get('state');
    return { handle, callback: '/api/account/callback?state=' + state };
  }
  const first = await begin();
  assert.equal((await post('/auth/register', {})).statusCode, 404);
  assert.equal((await post('/auth/login', {})).statusCode, 404);
  assert.equal(
    (await post('/account/pickup', { handle: first.handle, verifier })).json().status,
    'pending',
  );
  assert.equal(
    (await post('/account/pickup', { handle: first.handle, verifier: 'ff'.repeat(32) })).statusCode,
    401,
  );
  const callbacks = await Promise.all([
    app.inject(first.callback + '&code=synthetic'),
    app.inject(first.callback + '&code=synthetic'),
  ]);
  assert.deepEqual(callbacks.map((result) => result.statusCode).sort(), [303, 400]);
  assert.equal(
    callbacks.find((result) => result.statusCode === 303)?.headers.location,
    '/?account=return',
  );
  const pick = (handle: string) => post('/account/pickup', { handle, verifier });
  const picked = await Promise.all([pick(first.handle), pick(first.handle)]);
  assert.deepEqual(picked.map((result) => result.statusCode).sort(), [200, 401]);
  const firstSession = picked.find((result) => result.statusCode === 200)!.json().session;
  assert.equal(firstSession.staySignedIn, false);
  assert.equal(firstSession.expiresAt, now + 10 * 60000);
  const authorization = 'Bearer ' + firstSession.token;
  assert.equal(
    (await app.inject({ url: '/api/v1/me', headers: { authorization } })).json().id,
    firstSession.profile.id,
  );

  const overviewUrl = '/api/v1/account/overview';
  const preferenceUrl = '/api/v1/account/preferences';
  assert.equal((await app.inject(overviewUrl)).statusCode, 401);
  assert.equal((await app.inject(preferenceUrl)).statusCode, 401);
  const overview = await app.inject({ url: overviewUrl, headers: { authorization } });
  assert.equal(overview.json().familyName, 'Person');
  assert.equal(overview.json().access, undefined);
  const saved = await app.inject({
    method: 'PATCH',
    url: preferenceUrl,
    headers: { authorization },
    payload: { revision: 0, data: { appearance: 'dark', transport: 'cycling' } },
  });
  assert.deepEqual(saved.json().record, {
    revision: 1,
    data: { appearance: 'dark', transport: 'cycling' },
  });
  assert.deepEqual(
    (await app.inject({ url: preferenceUrl, headers: { authorization } })).json(),
    saved.json(),
  );
  const removed = await app.inject({
    method: 'DELETE',
    url: preferenceUrl,
    headers: { authorization },
    payload: { revision: 1 },
  });
  assert.equal(removed.json().record, null);

  const second = await begin('native');
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: { authorization },
  });
  assert.equal(refreshed.json().expiresAt, firstSession.expiresAt);
  assert.equal((await app.inject(second.callback + '&code=remember')).statusCode, 200);
  const remembered = (await pick(second.handle)).json().session;
  assert.equal(remembered.profile.id, firstSession.profile.id);
  assert.equal(remembered.staySignedIn, true);
  assert.equal(remembered.expiresAt, now + 7 * 86400000);
  assert.equal((await db.all('SELECT id FROM users')).length, 1);
  assert.equal((await db.all('SELECT subject FROM account_identities')).length, 1);

  const denied = await begin('native');
  assert.equal((await app.inject(denied.callback + '&error=access_denied')).statusCode, 200);
  assert.equal((await pick(denied.handle)).statusCode, 401);
  const expired = await begin();
  now += 5 * 60000 + 1;
  assert.equal((await app.inject(expired.callback + '&code=synthetic')).statusCode, 400);
  assert.equal((await pick(expired.handle)).statusCode, 401);
  assert.equal(exchanges, 3);

  const deleteAccount = (token: string) =>
    app.inject({
      method: 'DELETE',
      url: '/api/v1/account',
      headers: { authorization: 'Bearer ' + token },
      payload: { confirm: true },
    });
  assert.equal((await deleteAccount(refreshed.json().token)).statusCode, 403);
  const recent = await begin();
  assert.equal((await app.inject(recent.callback + '&code=synthetic')).statusCode, 303);
  const { session } = (await pick(recent.handle)).json();
  assert.equal((await deleteAccount(session.token)).statusCode, 200);
  assert.equal((await db.all('SELECT id FROM users')).length, 0);
});

test('X-Center ID refuses an unmapped legacy account and preserves its row', async () => {
  const db = await database(':memory:');
  const { migrate } = await import('../src/db.js');
  await migrate(db);
  await db.run(
    'INSERT INTO users(id,email,username,name,password,created_at) VALUES(?,?,?,?,?,?)',
    ['legacy', 'qa@example.test', 'qa_person', 'QA Person', 'old-hash', Date.now()],
  );
  await assert.rejects(
    createApp({
      db,
      account: {
        redirect: new URL('https://pathway.xcenter.it/api/account/callback'),
        async authorize() {
          throw Error('not called');
        },
        async complete() {
          throw Error('not called');
        },
      },
    }),
    /Reconcile existing Pathway users/,
  );
  assert.equal((await db.all('SELECT id FROM users')).length, 1);
  await db.close();
});
