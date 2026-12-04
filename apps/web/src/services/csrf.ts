import axios from 'axios';

// Share both the cached token and in-flight request across the two API clients.
// A shared promise rejects every waiter on failure instead of leaving queued
// mutations unresolved; the next attempt is then allowed to fetch again.
const tokens = new Map<string, Promise<string>>();
const keyFor = (baseURL: string) => baseURL.replace(/\/+$/, '');

export function clearCsrfToken(baseURL: string): void {
  tokens.delete(keyFor(baseURL));
}

export function getCsrfToken(baseURL: string): Promise<string> {
  const key = keyFor(baseURL);
  const cached = tokens.get(key);
  if (cached) return cached;
  const pending: Promise<string> = axios.get<{ success: boolean; data?: { token?: string } }>(`${key}/auth/csrf-token`, {
    withCredentials: true,
    timeout: 10000,
  }).then((response) => {
    const token = response.data.data?.token;
    if (!response.data.success || typeof token !== 'string' || !token) throw new Error('Invalid CSRF token response');
    return token;
  }).catch((error: unknown) => {
    // Do not erase a newer request if this one was explicitly invalidated.
    if (tokens.get(key) === pending) tokens.delete(key);
    throw error;
  });
  tokens.set(key, pending);
  return pending;
}
