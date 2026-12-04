import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { csrfProtection, generateCsrfToken } from './csrf.js';

// The wider API suite runs in test mode, which skips CSRF. Exercise the actual
// production middleware separately so that a missing browser token is visible.
beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));
afterEach(() => vi.unstubAllEnvs());
function fixture() {
  const app = express();
  app.use(cookieParser());
  app.use(csrfProtection);
  app.get('/api/auth/csrf-token', (req, res) => res.json({ token: generateCsrfToken(req, res) }));
  app.post('/api/auth/setup', (_req, res) => res.status(201).json({ success: true }));
  return app;
}

it('rejects a production onboarding mutation without a token', async () => {
  const result = await request(fixture()).post('/api/auth/setup').send({});
  expect(result.status).toBe(403);
  expect(result.body.error.code).toBe('CSRF_ERROR');
});

it('accepts a matching real token and cookie, and rejects a mismatched token', async () => {
  const agent = request.agent(fixture());
  const issued = await agent.get('/api/auth/csrf-token');
  expect(issued.status).toBe(200);
  expect(typeof issued.body.token).toBe('string');
  const token: unknown = issued.body.token;
  if (typeof token !== 'string') throw new Error('Token endpoint did not return a string.');
  const valid = await agent.post('/api/auth/setup').set('x-csrf-token', token).send({});
  expect(valid.status).toBe(201);
  const invalid = await agent.post('/api/auth/setup').set('x-csrf-token', 'invalid').send({});
  expect(invalid.status).toBe(403);
});
