// SPDX-License-Identifier: AGPL-3.0-only
// Two isolated browser sessions; synthetic geolocation and test accounts, real HTTP/WS API.
import { chromium, expect } from '@playwright/test';
import { createWebServer } from './serve-web.mjs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../apps/server/src/app.js';
import { database } from '../apps/server/src/db.js';
const root = resolve('apps/mobile/dist');
const deployedOrigin = process.env.PATHWAY_BROWSER_ORIGIN;
if (deployedOrigin) {
  throw Error('The synthetic two-user browser test requires an isolated local API and database.');
}
const webOrigin = deployedOrigin || 'http://localhost:4173';
const configuredOrigin = process.env.PATHWAY_BROWSER_API_ORIGIN;
const productionUi = !!deployedOrigin || process.env.PATHWAY_BROWSER_PRODUCTION === '1';
const folder = deployedOrigin ? undefined : await mkdtemp(join(tmpdir(), 'pathway-browser-'));
const app = folder
  ? (
      await createApp({
        db: await database(join(folder, 'test.sqlite')),
        account: {
          redirect: new URL('https://pathway.xcenter.it/api/account/callback'),
          async authorize({ state }) {
            return new URL('https://id.xcenter.it/auth?state=' + state);
          },
          async complete(query) {
            const code = new URLSearchParams(query).get('code');
            if (code !== 'Alice' && code !== 'Bob') throw Error('Invalid test account');
            return {
              subject: 'qa-' + code,
              name: 'QA ' + code,
              username: code.toLowerCase(),
              staySignedIn: true,
            };
          },
        },
      })
    ).app
  : undefined;
const apiOrigin = app
  ? (
      await app.listen({
        host: '127.0.0.1',
        port: configuredOrigin ? Number(new URL(configuredOrigin).port) : 0,
      })
    ).replace('127.0.0.1', 'localhost')
  : deployedOrigin!;
const staticServer = deployedOrigin ? undefined : createWebServer(root);
if (staticServer) await new Promise<void>((r) => staticServer.listen(4173, '127.0.0.1', r));
const browser = await chromium.launch({
  headless: true,
  channel: process.env.CI ? undefined : 'chrome',
});
const errors: string[] = [];
const a = await browser.newContext({
  viewport: { width: 1440, height: 1050 },
  geolocation: { latitude: 41.89021, longitude: 12.49223 },
  permissions: ['geolocation'],
});
const b = await browser.newContext({
  viewport: { width: 393, height: 852 },
  geolocation: { latitude: 41.8929, longitude: 12.4833 },
  permissions: ['geolocation'],
});
for (const context of [a, b])
  await context.addInitScript(
    (origin) => localStorage.setItem('pathway:instance', origin),
    productionUi ? 'https://stale-instance.invalid' : apiOrigin,
  );
const alice = await a.newPage(),
  bob = await b.newPage();
for (const page of [alice, bob]) {
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack ?? e.message);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('CONSOLE', m.text());
  });
}
await mkdir('artifacts', { recursive: true });
async function register(page: typeof alice, name: string) {
  await page.goto(webOrigin);
  const entry = page.getByRole('link', { name: 'Open the web app', exact: true });
  const signIn = page.getByRole('button', { name: 'Continue with X-Center ID', exact: true });
  await expect(entry.or(signIn)).toBeVisible();
  if (!(await signIn.isVisible())) {
    await entry.click({ timeout: 2000 }).catch(async (error) => {
      if (!(await signIn.isVisible())) throw error;
    });
  }
  if (productionUi)
    await expect(page.getByRole('button', { name: 'Connect to your own instance' })).toHaveCount(0);
  await page.route('https://id.xcenter.it/auth?*', async (route) => {
    const state = new URL(route.request().url()).searchParams.get('state')!;
    const callback = await app!.inject(
      '/api/account/callback?' + new URLSearchParams({ state, code: name }),
    );
    expect(callback.statusCode).toBe(303);
    await route.fulfill({
      status: 303,
      headers: { location: webOrigin + callback.headers.location },
    });
  });
  await signIn.click();
  await expect(page.getByText('Hey QA, let’s meet.', { exact: true })).toBeInViewport();
}
try {
  await alice.goto(webOrigin);
  await expect(alice.getByRole('link', { name: 'Open the web app', exact: true })).toBeVisible();
  await expect(
    alice.getByText('Actual web interface · QA profile', { exact: false }),
  ).toBeVisible();
  await expect(alice.getByText('Meet up.', { exact: false }).first()).toHaveCSS(
    'font-size',
    '62px',
  );
  await alice.screenshot({ path: 'artifacts/uads36-landing-desktop.png', fullPage: true });
  await bob.goto(webOrigin);
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await bob.screenshot({ path: 'artifacts/uads36-landing-mobile.png', fullPage: true });
  await bob.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await bob.reload();
  await expect(bob.getByRole('link', { name: 'Open the web app', exact: true })).toBeVisible();
  await expect(bob.getByText('Meet up.', { exact: false }).first()).toHaveCSS(
    'color',
    'rgb(242, 243, 253)',
  );
  await bob.screenshot({ path: 'artifacts/uads36-landing-dark.png', fullPage: true });
  await bob.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await alice.getByRole('link', { name: 'Guide', exact: true }).click();
  await expect(alice.getByText('Your Pathway guide', { exact: true })).toBeVisible();
  await expect(alice.getByText('Understand what you share', { exact: true })).toBeVisible();
  await alice.getByRole('link', { name: 'Open the web app', exact: true }).click();
  const signIn = alice.getByRole('button', { name: 'Continue with X-Center ID', exact: true });
  await expect(signIn).toBeVisible();
  await alice.getByRole('button', { name: 'Pathway introduction', exact: true }).click();
  await expect(alice.getByRole('link', { name: 'Open the web app', exact: true })).toBeVisible();
  await alice.goBack();
  await expect(signIn).toBeVisible();
  await alice.goForward();
  await alice.getByRole('link', { name: 'Open the web app', exact: true }).click();
  await expect(signIn).toBeVisible();
  await alice.emulateMedia({ reducedMotion: 'reduce' });
  await alice.getByRole('button', { name: 'How this works', exact: true }).press('Enter');
  await expect(alice.getByRole('button', { name: 'Hide details', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await alice.getByRole('button', { name: 'Hide details', exact: true }).press('Enter');
  await alice.emulateMedia({ reducedMotion: 'no-preference' });
  const deepLink = await browser.newPage();
  await deepLink.goto(webOrigin + '/join?token=browser-probe');
  await expect(
    deepLink.getByRole('button', { name: 'Continue with X-Center ID', exact: true }),
  ).toBeVisible();
  expect(new URL(deepLink.url()).searchParams.get('token')).toBe('browser-probe');
  await deepLink.close();
  await alice.goto(webOrigin);
  await expect(
    alice.getByRole('button', { name: 'Continue with X-Center ID', exact: true }),
  ).toBeVisible();
  await alice.screenshot({ path: 'artifacts/welcome-desktop.png', fullPage: true });
  await register(alice, 'Alice');
  await register(bob, 'Bob');
  await bob.screenshot({ path: 'artifacts/home-mobile.png', fullPage: true });
  await alice.getByRole('button', { name: 'Plan a journey', exact: true }).click();
  await alice
    .getByRole('textbox', { name: 'Destination label', exact: true })
    .fill('QA School meetup');
  await alice.getByRole('textbox', { name: 'Latitude', exact: true }).fill('41.8929');
  await alice.getByRole('textbox', { name: 'Longitude', exact: true }).fill('12.4833');
  await alice.getByRole('button', { name: 'Use these coordinates', exact: true }).click();
  if (process.env.ROUTING_URL || process.env.PATHWAY_BROWSER_TEST_ROUTING === '1') {
    await alice.getByRole('button', { name: 'Preview real route', exact: true }).click();
    await expect(alice.getByText('Valhalla · OpenStreetMap', { exact: false })).toBeVisible({
      timeout: 20000,
    });
  }
  await alice
    .getByRole('textbox', { name: 'Journey title', exact: true })
    .fill('QA School together');
  await alice.getByRole('button', { name: 'Create Journey Room', exact: true }).click();
  await expect(alice.getByText('Your sharing, your choice', { exact: true })).toBeVisible();
  await alice
    .getByRole('textbox', { name: 'Friend’s username (optional)', exact: true })
    .fill('bob');
  await alice.getByRole('button', { name: 'Create invitation', exact: true }).click();
  await expect(
    alice.getByRole('textbox', { name: 'Invitation token · expires in 1 hour', exact: true }),
  ).toBeVisible();
  await bob.getByRole('tab', { name: 'Journeys', exact: true }).click();
  await expect(bob.getByRole('button', { name: 'Accept', exact: true })).toBeVisible({
    timeout: 30000,
  });
  await bob.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(bob.getByText('QA School together', { exact: true })).toBeVisible();
  await expect(alice.getByRole('button', { name: 'QA Bob', exact: true })).toBeVisible();
  await alice.getByRole('button', { name: 'Precise', exact: true }).click();
  await alice.getByRole('button', { name: 'QA Bob', exact: true }).click();
  await alice
    .getByRole('button', { name: 'Enable for selected people · 1 hour', exact: true })
    .click();
  await expect(alice.getByText('Delivering foreground updates', { exact: false })).toBeVisible({
    timeout: 15000,
  });
  await expect(bob.getByText('precise sharing', { exact: false })).toBeVisible({ timeout: 15000 });
  await alice.screenshot({ path: 'artifacts/room-desktop.png', fullPage: true });
  await bob.screenshot({ path: 'artifacts/room-mobile.png', fullPage: true });
  await alice.getByRole('button', { name: 'Stop sharing now', exact: true }).click();
  await expect(alice.getByText('Location sharing is off', { exact: true })).toBeVisible();
  await expect(bob.getByText('precise sharing', { exact: false })).toHaveCount(0);
  const manifest = await alice.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement;
    return fetch(link.href).then((r) => r.json());
  });
  expect(manifest.display).toBe('standalone');
  await alice.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await alice.reload();
  await expect(alice.getByRole('button', { name: 'QA Alice', exact: true })).toBeVisible();
  await a.setOffline(true);
  await alice.reload();
  await expect(alice.getByRole('button', { name: 'QA Alice', exact: true })).toBeVisible();
  await a.setOffline(false);
  await bob.getByRole('button', { name: 'QA Bob', exact: true }).click();
  await bob.getByRole('button', { name: /Manage account & data/ }).click();
  await expect(bob.getByText('Sync settings', { exact: true })).toBeVisible();
  await bob.getByRole('button', { name: 'Back to settings', exact: true }).click();
  await expect(bob.getByText('Privacy dashboard', { exact: true })).toBeVisible();
  if (productionUi) {
    await expect(bob.getByText('Your instance', { exact: true })).toHaveCount(0);
    await expect(bob.getByRole('button', { name: 'Pathway 0.1.0', exact: true })).toHaveCount(0);
    await expect(bob.getByRole('button', { name: 'Developer Ideas', exact: true })).toHaveCount(0);
  } else {
    const version = bob.getByRole('button', { name: 'Pathway 0.1.0', exact: true });
    await version.click();
    await version.click();
    await version.click();
    await expect(bob.getByRole('button', { name: 'Developer Ideas', exact: true })).toBeVisible();
    await bob.getByRole('button', { name: 'Developer Ideas', exact: true }).click();
    await bob.getByRole('textbox', { name: 'Idea title', exact: true }).fill('QA idea persistence');
    await bob.getByRole('button', { name: 'Save idea', exact: true }).click();
    await expect(bob.getByText('QA idea persistence', { exact: true })).toBeVisible();
    await bob.getByRole('button', { name: 'Back to Settings', exact: true }).click();
    await bob.getByRole('tab', { name: 'Home', exact: true }).click();
    await bob.getByRole('button', { name: 'QA Bob', exact: true }).click();
    await expect(bob.getByRole('button', { name: 'Developer Ideas', exact: true })).toHaveCount(0);
    await bob.reload();
    await bob.getByRole('button', { name: 'QA Bob', exact: true }).click();
    const reopened = bob.getByRole('button', { name: 'Pathway 0.1.0', exact: true });
    await reopened.click();
    await reopened.click();
    await reopened.click();
    await bob.getByRole('button', { name: 'Developer Ideas', exact: true }).click();
    await expect(bob.getByText('QA idea persistence', { exact: true })).toBeVisible();
    await bob.screenshot({ path: 'artifacts/ideas-mobile.png', fullPage: true });
  }
  expect(errors).toEqual([]);
  console.log(
    'PASS: two browser accounts → route/room → targeted invitation → acceptance → precise foreground collection → second-client delivery → revoke → position removed; PWA offline reload; build-specific settings; landing/guide light-dark layouts and keyboard disclosure in Reduced Motion. Synthetic browser GPS, no native device claim.',
  );
} catch (error) {
  await alice.screenshot({ path: 'artifacts/browser-failure.png', fullPage: true });
  console.error('BODY', await alice.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
  if (staticServer) await new Promise<void>((r) => staticServer.close(() => r()));
  await app?.close();
  if (folder) await rm(folder, { recursive: true });
}
