// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { fail } from './context.js';
import { transport } from '../../../packages/shared/src/index.js';

export const preferences = z
  .object({
    appearance: z.enum(['system', 'dark', 'light']),
    transport,
  })
  .strict();
export const preferenceRecord = z.object({
  data: preferences,
  revision: z.number().int().positive(),
});
const issuer = 'https://id.xcenter.it';

export type AccountOverview = {
  givenName: string;
  familyName: string;
  name: string;
  username: string;
  picture?: string;
};
export type ProviderGrant = {
  subject: string;
  access: string;
  refresh?: string;
  accessExpiresAt: number;
};

export async function pictureData(url: unknown, access: string) {
  if (typeof url !== 'string') return;
  const target = new URL(url, issuer);
  if (target.origin !== issuer || target.username || target.password) return;
  try {
    const response = await fetch(target, {
      headers: { authorization: 'Bearer ' + access },
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    if (
      !response.ok ||
      response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg' ||
      !response.body
    )
      return;
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) {
        await reader.cancel();
        return;
      }
      chunks.push(Buffer.from(value));
    }
    return size ? 'data:image/jpeg;base64,' + Buffer.concat(chunks).toString('base64') : undefined;
  } catch {
    return;
  }
}

export async function accountPreferences(
  clientId: string,
  access: string,
  method: 'GET' | 'PUT' | 'DELETE',
  revision?: number,
  data?: z.infer<typeof preferences>,
) {
  const endpoint =
    issuer + '/v1/apps/' + encodeURIComponent(clientId) + '/data/preferences/pathway';
  const response = await fetch(endpoint, {
    method,
    headers: {
      authorization: 'Bearer ' + access,
      ...(revision === undefined ? {} : { 'If-Match': '"' + revision + '"' }),
      ...(data ? { 'content-type': 'application/json' } : {}),
    },
    body: data ? JSON.stringify({ data, public: false }) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  if (method === 'GET' && response.status === 404) return null;
  if (response.status === 401 || response.status === 403)
    return fail(403, 'Reconnect X-Center ID and grant access to private app data.');
  if (response.status === 409 || response.status === 412)
    return fail(409, 'Preferences changed on another device. Reload before saving.');
  if (!response.ok) return fail(503, 'X-Center ID preferences are temporarily unavailable.');
  if (method === 'DELETE') return null;
  return preferenceRecord.parse(await response.json());
}
