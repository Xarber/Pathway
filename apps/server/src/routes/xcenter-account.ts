// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { token, hash } from '../auth.js';
import { deferred, fail, type RouteContext } from '../context.js';
import { Serial } from '../db.js';
import type { AccountProvider } from '../xcenter-id.js';
import { preferences, type ProviderGrant } from '../xcenter-data.js';
import { newSession } from './accounts.js';

const issuer = 'https://id.xcenter.it';
const proof = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const start = z.object({ challenge: proof, browser: z.enum(['web', 'native']) }).strict();
const pickup = z.object({ handle: opaque, verifier: proof }).strict();

export function registerXCenterAccount(
  app: FastifyInstance,
  ctx: RouteContext,
  serial: Serial,
  provider?: AccountProvider,
) {
  const { db, now, one, endpoint } = ctx;
  const pendingGrants = new Map<string, { grant: ProviderGrant; expiresAt: number }>();
  const sessionGrants = new Map<
    string,
    { grant: ProviderGrant; expiresAt: number; serial: Serial }
  >();
  function revokeGrant(key: string) {
    sessionGrants.delete(key);
  }
  const sweep = setInterval(() => {
    for (const [key, entry] of pendingGrants)
      if (entry.expiresAt <= now()) pendingGrants.delete(key);
    for (const [key, entry] of sessionGrants)
      if (entry.expiresAt <= now()) sessionGrants.delete(key);
  }, 30000);
  sweep.unref();
  app.addHook('onClose', async () => {
    clearInterval(sweep);
    pendingGrants.clear();
    sessionGrants.clear();
  });

  async function activeGrant(sessionHash: string) {
    const entry = sessionGrants.get(sessionHash);
    if (!entry || entry.expiresAt <= now())
      return fail(403, 'Reconnect X-Center ID to load your profile and sync settings.');
    return entry.serial.use(async () => {
      if (entry.grant.accessExpiresAt <= Date.now() + 15000) {
        try {
          if (!provider?.renew) throw Error();
          entry.grant = await provider.renew(entry.grant);
        } catch {
          sessionGrants.delete(sessionHash);
          return fail(403, 'Reconnect X-Center ID to load your profile and sync settings.');
        }
      }
      return entry.grant;
    });
  }

  endpoint('GET', '/account/overview', async (_, _body, _params, req) => {
    const key = hash(req.headers.authorization!.slice(7));
    return deferred(
      async () => {
        if (!provider?.overview) return { clientId: provider?.clientId };
        const grant = await activeGrant(key);
        try {
          return { ...(await provider.overview(grant)), clientId: provider.clientId };
        } catch {
          return fail(503, 'X-Center ID profile is temporarily unavailable.');
        }
      },
      async (value) => value,
    );
  });

  const mutation = z
    .object({ data: preferences, revision: z.number().int().nonnegative() })
    .strict();
  const removal = z.object({ revision: z.number().int().positive() }).strict();
  for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
    endpoint(method, '/account/preferences', async (_, body, _params, req) => {
      const key = hash(req.headers.authorization!.slice(7));
      const change = method === 'PATCH' ? mutation.parse(body) : undefined;
      const revision = method === 'DELETE' ? removal.parse(body).revision : change?.revision;
      return deferred(
        async () => {
          if (!provider?.preferences) return fail(503, 'X-Center ID sync is unavailable.');
          const grant = await activeGrant(key);
          const record = await provider.preferences(
            grant.access,
            method === 'PATCH' ? 'PUT' : method,
            revision,
            change?.data,
          );
          return { record };
        },
        async (value) => value,
      );
    });
  }

  endpoint(
    'POST',
    '/account/start',
    async (_, body) => {
      if (!provider) return fail(503, 'X-Center ID sign-in is unavailable');
      const { challenge, browser } = start.parse(body);
      const login = { state: token(), nonce: token(), verifier: token() };
      const handle = token();
      return deferred(
        async () => {
          try {
            return await provider.authorize(login);
          } catch {
            return fail(503, 'X-Center ID sign-in is unavailable');
          }
        },
        async (url) => {
          const expiresAt = now() + 5 * 60000;
          await db.run(
            "INSERT INTO account_logins(handle_hash,state_hash,pickup_hash,nonce,verifier,expires_at,browser,status) VALUES(?,?,?,?,?,?,?,'pending')",
            [
              hash(handle),
              hash(login.state),
              challenge,
              login.nonce,
              login.verifier,
              expiresAt,
              browser,
            ],
          );
          return { handle, url: url.href, expiresAt };
        },
      );
    },
    false,
  );

  app.get(
    '/api/account/callback',
    { config: { rateLimit: { max: 30, timeWindow: 60000 } } },
    async (req, reply) => {
      reply.header('Referrer-Policy', 'no-referrer');
      if (!provider)
        return reply.code(503).type('text/plain').send('Pathway sign-in is unavailable.');
      const query = new URL(req.url, provider.redirect.origin).searchParams;
      const parsed = opaque.safeParse(query.get('state'));
      if (!parsed.success || query.getAll('state').length !== 1)
        return reply
          .code(400)
          .type('text/plain')
          .send('This sign-in request is invalid or expired.');
      const state = parsed.data;
      const row = await serial.use(
        async () =>
          (
            await db.all<{
              nonce: string;
              verifier: string;
              browser: string;
              expires_at: number | string;
            }>(
              "UPDATE account_logins SET status='exchanging' WHERE state_hash=? AND status='pending' AND expires_at>? RETURNING nonce,verifier,browser,expires_at",
              [hash(state), now()],
            )
          )[0],
      );
      if (!row)
        return reply
          .code(400)
          .type('text/plain')
          .send('This sign-in request is invalid or expired.');
      const identity = await provider
        .complete(query.toString(), { state, nonce: row.nonce, verifier: row.verifier })
        .catch(() => null);
      await serial.use(async () => {
        await db.run(
          "UPDATE account_logins SET status=?,subject=?,name=?,username=?,authenticated_at=?,stay_signed_in=?,nonce=NULL,verifier=NULL WHERE state_hash=? AND status='exchanging' AND expires_at>?",
          [
            identity ? 'complete' : 'failed',
            identity?.subject ?? null,
            identity?.name ?? null,
            identity?.username ?? null,
            identity?.authenticatedAt ?? null,
            identity?.staySignedIn ? 1 : 0,
            hash(state),
            now(),
          ],
        );
        if (identity?.grant && Number(row.expires_at) > now())
          pendingGrants.set(hash(state), {
            grant: identity.grant,
            expiresAt: Number(row.expires_at),
          });
      });
      if (row.browser === 'web') return reply.redirect('/?account=return', 303);
      return reply
        .type('text/plain')
        .send(
          identity
            ? 'Signed in with X-Center ID. Return to Pathway to finish.'
            : 'Sign-in did not complete. Return to Pathway and try again.',
        );
    },
  );

  endpoint(
    'POST',
    '/account/pickup',
    async (_, body) => {
      const { handle, verifier } = pickup.parse(body);
      const row = await one(
        'SELECT status,subject,name,username,authenticated_at,stay_signed_in,state_hash FROM account_logins WHERE handle_hash=? AND pickup_hash=? AND expires_at>?',
        [hash(handle), hash(verifier), now()],
      );
      if (!row) return fail(401, 'This sign-in request is invalid or expired');
      if (row.status === 'pending' || row.status === 'exchanging') return { status: 'pending' };
      if (row.status === 'failed') return fail(401, 'X-Center ID sign-in did not complete');
      const existing = await one(
        'SELECT user_id FROM account_identities WHERE issuer=? AND subject=?',
        [issuer, row.subject],
      );
      let uid = existing?.user_id;
      if (!uid) {
        uid = randomUUID();
        const suggested = row.username?.slice(0, 30) ?? '';
        const username =
          /^[a-z0-9_]{3,30}$/.test(suggested) &&
          !(await one('SELECT id FROM users WHERE username=?', [suggested]))
            ? suggested
            : 'xid_' + uid.replaceAll('-', '').slice(0, 24);
        await db.run(
          'INSERT INTO users(id,email,username,name,password,created_at) VALUES(?,?,?,?,?,?)',
          [uid, uid + '@xcenter.invalid', username, row.name || username, 'disabled', now()],
        );
        await db.run('INSERT INTO account_identities(issuer,subject,user_id) VALUES(?,?,?)', [
          issuer,
          row.subject,
          uid,
        ]);
      }
      const staySignedIn = row.stay_signed_in === 1;
      const session = await newSession(
        ctx,
        uid,
        now() + (staySignedIn ? 7 * 86400000 : 10 * 60000),
      );
      if (row.authenticated_at != null) {
        await db.run(
          'INSERT INTO account_session_proofs(session_hash,authenticated_at) VALUES(?,?)',
          [hash(session.token), row.authenticated_at],
        );
      }
      await db.run('DELETE FROM account_logins WHERE handle_hash=?', [hash(handle)]);
      const grant = pendingGrants.get(row.state_hash)?.grant;
      if (grant) {
        pendingGrants.delete(row.state_hash);
        sessionGrants.set(hash(session.token), {
          grant,
          expiresAt: session.expiresAt,
          serial: new Serial(),
        });
      }
      return { status: 'complete', session: { ...session, staySignedIn } };
    },
    false,
  );
  return revokeGrant;
}
