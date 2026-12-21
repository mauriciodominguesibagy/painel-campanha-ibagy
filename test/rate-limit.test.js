import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimitMiddleware } from '../src/infrastructure/http/rate-limit.js';

test('enforces the shared fixed-window rate limit using a hashed client address', async () => {
  let requestCount = 0;
  let nextCalls = 0;
  let storedClientKey = '';
  const database = {
    async query(sql, values) {
      assert.match(sql, /ON CONFLICT \(client_key\) DO UPDATE/);
      storedClientKey = values[0];
      requestCount += 1;
      return {
        rows: [{
          request_count: requestCount,
          retry_after_seconds: 17
        }]
      };
    }
  };
  const middleware = createRateLimitMiddleware(database, {
    rateLimitMax: 1,
    rateLimitWindowSeconds: 60
  });
  const createResponse = () => ({
    headers: {},
    statusCode: 200,
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  });

  const allowedResponse = createResponse();
  await middleware(
    { ip: '203.0.113.10' },
    allowedResponse,
    () => { nextCalls += 1; }
  );
  const limitedResponse = createResponse();
  await middleware(
    { ip: '203.0.113.10' },
    limitedResponse,
    () => { nextCalls += 1; }
  );

  assert.equal(storedClientKey.includes('203.0.113.10'), false);
  assert.equal(storedClientKey.length, 64);
  assert.equal(nextCalls, 1);
  assert.equal(limitedResponse.statusCode, 429);
  assert.equal(limitedResponse.headers['Retry-After'], '17');
});
// Testa o rate limit HTTP compartilhado e a privacidade do identificador do cliente.
