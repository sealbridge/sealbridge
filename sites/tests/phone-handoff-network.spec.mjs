import { test, expect } from '@playwright/test';
import { generateKeyPair } from '../../packages/core/dist/crypto.js';
import { createInviteToken, createSignedAgentCard } from '../../packages/core/dist/discovery.js';
import { mockPhoneHandoff } from './phone-handoff.mjs';

const origin = 'http://127.0.0.1:4174';
const probe = `${origin}/__phone_handoff_network_probe__`;

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  serviceWorkers: 'block',
  // Let any attempted request reach the test's interceptor, even if production CSP would block it.
  bypassCSP: true,
});

function stringValues(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringValues) : [];
}

function invitation(path) {
  if (path === '/j') {
    const params = new URLSearchParams({
      v: 'synthetic-invite-version',
      k: 'synthetic-key+/=',
      r: 'https://synthetic-relay.example.invalid/',
    });
    const fragment = params.toString();
    return {
      fragment,
      values: [...params.values(), ...fragment.split('&').map((pair) => pair.split('=')[1])],
    };
  }

  const owner = generateKeyPair();
  const name = 'Synthetic phone handoff + invite';
  const relayEndpoint = 'https://synthetic-relay.example.invalid/';
  const agentCard = createSignedAgentCard(
    {
      name,
      agentDid: owner.did,
      relayEndpoint,
      skills: [{ id: 'synthetic-handoff-skill', name: 'Synthetic handoff skill' }],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
    owner,
  );
  const fragment = createInviteToken({ agentCard, expiresInSeconds: 3600 }, owner);
  const payload = fragment.slice('acp-invite:'.length);
  return {
    fragment,
    values: [payload, ...stringValues(JSON.parse(Buffer.from(payload, 'base64url').toString()))],
  };
}

const cases = [
  { name: 'share success', shareMode: 'success' },
  { name: 'share cancellation', shareMode: 'AbortError' },
  { name: 'share failure', shareMode: 'NotAllowedError', copies: true },
  { name: 'copy success', copies: true },
  { name: 'copy failure', copies: true, denyCopy: true },
];

const normalizeEscapes = (value) =>
  value.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());

for (const path of ['/', '/i', '/j']) {
  for (const { name, shareMode, copies, denyCopy } of cases) {
    test(`phone handoff network ${path} ${name}`, async ({ page, context }) => {
      const { fragment, values } = invitation(path);
      const link = `https://sealbridge.app${path === '/j' ? '/j' : '/i'}#${fragment}`;
      const forbidden = [fragment, decodeURIComponent(fragment), ...values].flatMap((value) => [
        normalizeEscapes(value),
        normalizeEscapes(encodeURIComponent(value)),
        normalizeEscapes(new URLSearchParams([['', value]]).toString().slice(1)),
      ]);

      const beforeClick = [];
      const afterClick = [];
      let requests = beforeClick;
      await mockPhoneHandoff(page, origin, async (route, sameOrigin) => {
        const request = route.request();
        const url = request.url();
        requests.push({
          url,
          sameOrigin,
          headers: request.allHeaders(),
          body: request.postDataBuffer()?.toString('utf8') ?? '',
        });
        if (url === probe && requests === afterClick) return route.fulfill({ body: 'observed' });
        return sameOrigin && requests === beforeClick ? route.continue() : route.abort();
      });
      const sockets = [];
      await context.routeWebSocket('**/*', (socket) => {
        sockets.push(socket.url());
        return socket.close();
      });

      await page.addInitScript(() => {
        const attempts = (window.workerAttempts = []);
        for (const name of ['Worker', 'SharedWorker']) {
          window[name] = new Proxy(window[name], {
            construct() {
              attempts.push(name);
              throw new DOMException('Worker blocked by test', 'SecurityError');
            },
          });
        }
      });
      await page.goto('data:text/html,Worker%20recorder%20probe');
      expect(
        await page.evaluate(() => {
          for (const Constructor of [Worker, SharedWorker]) {
            try {
              new Constructor('unused.js');
            } catch (error) {
              if (error.name !== 'SecurityError') throw error;
            }
          }
          return window.workerAttempts;
        }),
      ).toEqual(['Worker', 'SharedWorker']);

      await page.goto(`${origin}${path}#${fragment}`);
      await page.evaluate((modes) => Object.assign(window.phoneActions, modes), {
        shareMode,
        denyCopy,
      });
      requests = afterClick;
      await page.locator('#phone-share').click();
      await expect
        .poll(() => page.evaluate(() => window.phoneActions))
        .toMatchObject({
          shares: shareMode ? [{ url: link }] : [],
          copies: copies ? [link] : [],
        });
      if (copies || (path === '/j' && shareMode === 'AbortError')) {
        await expect(
          page.locator(path === '/j' ? '#action-status' : '#phone-status'),
        ).not.toBeEmpty();
      }

      // A real request after each action proves interception and provides an event-driven barrier.
      expect(await page.evaluate(async (url) => (await fetch(url)).text(), probe)).toBe('observed');
      expect.soft(afterClick.filter(({ url }) => url === probe)).toHaveLength(1);
      expect.soft(afterClick.length, 'requests after phone handoff').toBe(1);
      expect
        .soft(await page.evaluate(() => window.workerAttempts), 'worker creation attempts')
        .toEqual([]);
      const allRequests = [...beforeClick, ...afterClick];
      expect
        .soft(allRequests.filter(({ sameOrigin }) => !sameOrigin).length, 'cross-origin requests')
        .toBe(0);
      expect.soft(sockets.length, 'WebSocket connection attempts').toBe(0);
      for (const { url, headers, body } of allRequests) {
        for (const [field, value] of Object.entries({
          url,
          headers: JSON.stringify(await headers),
          body,
        })) {
          expect(
            forbidden.some((part) => normalizeEscapes(value).includes(part)),
            `invitation data in request ${field}`,
          ).toBe(false);
        }
      }
    });
  }
}
