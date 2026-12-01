// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from '../../../../packages/api-client/src/index';
import * as Crypto from 'expo-crypto';
import type { Profile } from '../../../../packages/shared/src/index';

export type AccountSession = {
  token: string;
  profile: Profile;
  expiresAt: number;
  staySignedIn: boolean;
};
type Start = { handle: string; url: string; expiresAt: number };
type Pickup = { status: 'pending' } | { status: 'complete'; session: AccountSession };

export async function startAccount(api: ApiClient, browser: 'web' | 'native') {
  const bytes = await Crypto.getRandomBytesAsync(32);
  const verifier = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  const challenge = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier);
  const start = await api.request<Start>('/account/start', 'POST', { challenge, browser });
  const url = new URL(start.url);
  if (url.origin !== 'https://id.xcenter.it') throw Error('Unexpected sign-in provider');
  return { ...start, verifier };
}

export function pickupAccount(api: ApiClient, handle: string, verifier: string) {
  return api.request<Pickup>('/account/pickup', 'POST', { handle, verifier });
}
