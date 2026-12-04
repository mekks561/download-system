import axios from 'axios';
import type { InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearCsrfToken, getCsrfToken } from '../csrf';
import { api } from '../api';
import { OnboardingApiService } from '../OnboardingApiService';

const originalAdapter = api.defaults.adapter;
beforeEach(() => { clearCsrfToken('/api'); localStorage.clear(); });
afterEach(() => { api.defaults.adapter = originalAdapter; vi.restoreAllMocks(); });
const response = (token = 'acceptance-csrf-token') => ({ data: { success: true, data: { token } } });

it('coalesces concurrent token requests and normalizes a trailing slash', async () => {
  const get = vi.spyOn(axios, 'get').mockResolvedValue(response());
  await expect(Promise.all([getCsrfToken('/api'), getCsrfToken('/api/')])).resolves.toEqual(['acceptance-csrf-token', 'acceptance-csrf-token']);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/api/auth/csrf-token', expect.objectContaining({ withCredentials: true }));
});

it('rejects all concurrent waiters on failure and allows a later retry', async () => {
  const get = vi.spyOn(axios, 'get').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response('retry-token'));
  const attempts = await Promise.allSettled([getCsrfToken('/api'), getCsrfToken('/api')]);
  expect(attempts.map((item) => item.status)).toEqual(['rejected', 'rejected']);
  await expect(getCsrfToken('/api')).resolves.toBe('retry-token');
  expect(get).toHaveBeenCalledTimes(2);
});

it('does not cache a malformed token response', async () => {
  vi.spyOn(axios, 'get').mockResolvedValueOnce(response('')).mockResolvedValueOnce(response());
  await expect(getCsrfToken('/api')).rejects.toThrow('Invalid CSRF');
  await expect(getCsrfToken('/api')).resolves.toBe('acceptance-csrf-token');
});

it('injects CSRF and credentials into the actual onboarding mutation', async () => {
  vi.spyOn(axios, 'get').mockResolvedValue(response());
  localStorage.setItem('token', 'existing-session');
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: { accepted: true }, timestamp: new Date().toISOString() } }));
  api.defaults.adapter = adapter;
  await expect(OnboardingApiService.setup({ username: 'testadmin', email: 'admin@example.invalid', password: 'TestPassword42!' })).resolves.toEqual({ accepted: true });
  const config = adapter.mock.calls[0][0];
  expect(config.headers['x-csrf-token']).toBe('acceptance-csrf-token');
  expect(config.headers.Authorization).toBe('Bearer existing-session');
  expect(config.withCredentials).toBe(true);
});

it('keeps reads independent of CSRF token availability', async () => {
  const get = vi.spyOn(axios, 'get');
  api.defaults.adapter = async (config) => ({ config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: { needsSetup: true }, timestamp: new Date().toISOString() } });
  await expect(OnboardingApiService.getStatus()).resolves.toEqual({ needsSetup: true });
  expect(get).not.toHaveBeenCalled();
});

it('does not send a mutation when CSRF acquisition fails', async () => {
  vi.spyOn(axios, 'get').mockRejectedValue(new Error('CSRF unavailable'));
  const adapter = vi.fn();
  api.defaults.adapter = adapter;
  await expect(api.post('/auth/setup', {})).rejects.toThrow('CSRF unavailable');
  expect(adapter).not.toHaveBeenCalled();
});
