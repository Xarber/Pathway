// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from '../../../../packages/api-client/src/index';
import * as WebBrowser from 'expo-web-browser';
import { startAccount, pickupAccount, type AccountSession } from './account-proof';
export type { AccountSession } from './account-proof';

export async function signInAccount(api: ApiClient): Promise<AccountSession | undefined> {
  const login = await startAccount(api, 'native');
  let closed = false;
  const browser = WebBrowser.openAuthSessionAsync(login.url).finally(() => {
    closed = true;
  });
  try {
    while (Date.now() < login.expiresAt) {
      await Promise.race([browser, new Promise((resolve) => setTimeout(resolve, 2500))]);
      const result = await pickupAccount(api, login.handle, login.verifier);
      if (result.status === 'complete') return result.session;
      if (closed) return;
    }
    throw Error('Sign-in expired. Try again.');
  } finally {
    if (!closed) {
      try {
        WebBrowser.dismissAuthSession();
      } catch {
        // Some Android browsers keep their tab open until the user returns.
      }
    }
  }
}

export async function resumeAccount(_api: ApiClient): Promise<AccountSession | undefined> {
  return undefined;
}
