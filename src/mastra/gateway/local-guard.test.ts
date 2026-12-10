import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { hostsFor, localGuard, localOrigins } from './local-guard';

describe('local guard (Mastra server)', () => {
  const app = new Hono();
  app.use('*', localGuard({ allowedHosts: hostsFor(localOrigins(4111)), allowedOrigins: localOrigins(4111) }));
  app.all('*', c => c.text('ok'));

  it('serves the gateway (no Origin) and Studio (its own origin)', async () => {
    expect((await app.request('http://localhost:4111/api/agents')).status).toBe(200);
    expect((await app.request('http://127.0.0.1:4111/api/agents', { method: 'POST', headers: { origin: 'http://127.0.0.1:4111' } })).status).toBe(200);
    expect((await app.request('http://localhost:4111/api/agents', { headers: { origin: 'http://localhost:4111' } })).status).toBe(200);
  });

  it('refuses requests from other web pages, even ones CORS would only hide the answer from', async () => {
    for (const origin of ['https://evil.example', 'http://localhost:4000', 'null']) {
      const response = await app.request('http://localhost:4111/api/workflows/createSite/start-async', {
        method: 'POST',
        headers: { origin, 'content-type': 'text/plain' },
        body: '{}',
      });
      expect(response.status, origin).toBe(403);
    }
  });

  it('refuses unknown Host names (DNS rebinding)', async () => {
    expect((await app.request('http://evil.example:4111/api/memory/threads')).status).toBe(421);
    expect((await app.request('http://localhost:4111/api/memory/threads', { headers: { host: 'evil.example:4111' } })).status).toBe(421);
  });
});
