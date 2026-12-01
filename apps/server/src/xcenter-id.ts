// SPDX-License-Identifier: AGPL-3.0-only
import * as oidc from 'openid-client';

const issuer = new URL('https://id.xcenter.it');
export type Identity = {
  subject: string;
  name: string;
  username: string;
  authenticatedAt?: number;
  staySignedIn?: boolean;
};
export type Login = { state: string; nonce: string; verifier: string };
export interface AccountProvider {
  redirect: URL;
  authorize(login: Login): Promise<URL>;
  complete(query: string, login: Login): Promise<Identity>;
}

export function xcenterAccount(
  clientId: string,
  secret: string,
  callback: string,
): AccountProvider {
  const redirect = new URL(callback);
  if (
    redirect.protocol !== 'https:' ||
    redirect.pathname !== '/api/account/callback' ||
    redirect.href !== redirect.origin + redirect.pathname
  )
    throw Error('X-Center ID requires an exact HTTPS callback at /api/account/callback');

  let discovered: Promise<oidc.Configuration> | undefined;
  function configuration() {
    discovered ??= oidc
      .discovery(
        issuer,
        clientId,
        { id_token_signed_response_alg: 'RS256' },
        oidc.ClientSecretBasic(secret),
        {
          [oidc.customFetch]: (url, { body, ...options }) =>
            fetch(url, {
              ...options,
              body: body instanceof Uint8Array ? new Uint8Array(body) : body,
              redirect: 'error',
            }),
        },
      )
      .then((config) => {
        const metadata = config.serverMetadata();
        for (const endpoint of [
          metadata.authorization_endpoint,
          metadata.token_endpoint,
          metadata.jwks_uri,
          metadata.userinfo_endpoint,
        ]) {
          if (!endpoint || new URL(endpoint).origin !== issuer.origin)
            throw Error('Invalid X-Center ID discovery endpoint');
        }
        oidc.enableNonRepudiationChecks(config);
        return config;
      })
      .catch((error) => {
        discovered = undefined;
        throw error;
      });
    return discovered;
  }
  return {
    redirect,
    async authorize(login) {
      return oidc.buildAuthorizationUrl(await configuration(), {
        redirect_uri: redirect.href,
        scope: 'openid offline_access',
        max_age: '300',
        state: login.state,
        nonce: login.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(login.verifier),
        code_challenge_method: 'S256',
      });
    },
    async complete(query, login) {
      const callbackUrl = new URL(redirect);
      callbackUrl.search = query;
      const config = await configuration();
      const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: login.verifier,
        expectedState: login.state,
        expectedNonce: login.nonce,
        idTokenExpected: true,
        maxAge: 300,
      });
      const claims = tokens.claims();
      const subject = claims?.sub;
      if (!subject || subject.length > 255) throw Error('Missing X-Center ID subject');
      const profile = await oidc.fetchUserInfo(config, tokens.access_token, subject);
      return {
        subject,
        staySignedIn: !!tokens.refresh_token,
        authenticatedAt: claims?.auth_time === undefined ? undefined : claims.auth_time * 1000,
        name: typeof profile.name === 'string' ? profile.name.trim().slice(0, 80) : '',
        username:
          typeof profile.preferred_username === 'string'
            ? profile.preferred_username.toLowerCase()
            : typeof profile.username === 'string'
              ? profile.username.toLowerCase()
              : '',
      };
    },
  };
}
