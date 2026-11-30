// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from '../../../../packages/api-client/src/index';
import { startAccount, pickupAccount, type AccountSession } from './account-proof';
export type { AccountSession } from './account-proof';

const key = 'pathway:account-pickup';
type Stored = { handle: string; verifier: string; origin: string; invite: string | null };

export async function signInAccount(api: ApiClient): Promise<AccountSession | undefined> {
  const login = await startAccount(api, 'web');
  const pending: Stored = {
    handle: login.handle,
    verifier: login.verifier,
    origin: api.baseUrl,
    invite: new URLSearchParams(location.search).get('token'),
  };
  sessionStorage.setItem(key, JSON.stringify(pending));
  location.assign(login.url);
  return undefined;
}

export async function resumeAccount(api: ApiClient): Promise<AccountSession | undefined> {
  const url = new URL(location.href);
  if (url.searchParams.get('account') !== 'return') return;
  const raw = sessionStorage.getItem(key);
  sessionStorage.removeItem(key);
  url.searchParams.delete('account');
  url.searchParams.set('view', 'app');
  try {
    const pending = raw ? (JSON.parse(raw) as Stored) : null;
    if (!pending || pending.origin !== api.baseUrl) throw Error('Sign-in expired. Try again.');
    if (pending.invite) url.searchParams.set('token', pending.invite);
    const result = await pickupAccount(api, pending.handle, pending.verifier);
    if (result.status !== 'complete') throw Error('Sign-in did not complete. Try again.');
    return result.session;
  } finally {
    history.replaceState(history.state, '', url);
    if (url.searchParams.has('token')) window.dispatchEvent(new PopStateEvent('popstate'));
  }
}
