import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

/**
 * Super Admin brute-force protection, isolated in its own file: the lockout
 * state lives in the singleton registry Durable Object, and a locked Super
 * Admin cannot sign in again until the lock expires — so the test must not
 * share an environment with the main prod-sim suite.
 */
const BASE = 'https://ganttchart.sim.workers.dev';
const SUPER = 'boss@rakuten.com';
const SUPER_PASSWORD = 'super-initial-password-1234';

async function signInRaw(email: string, password: string, bodyOverride?: string): Promise<{ status: number }> {
  const res = await exports.default.fetch(
    new Request(BASE + '/signin', {
      method: 'POST',
      headers: { Origin: BASE, 'x-gc-intent': 'test', 'content-type': 'application/json' },
      body: bodyOverride ?? JSON.stringify({ email, password }),
      redirect: 'manual',
    }),
  );
  await res.text();
  return { status: res.status };
}

describe('SUPER ADMIN SIGN-IN HARDENING (isolated registry)', () => {
  it('locks the Super Admin after too many failures — the right password is refused too', async () => {
    // Fill the failure counter with wrong passwords.
    for (let i = 0; i < 10; i++) {
      const bad = await signInRaw(SUPER, 'not-the-password');
      // The 10th failure is the one that locks, so it may already report the lock.
      expect([401, 423]).toContain(bad.status);
    }
    // Even the CORRECT password is refused while locked.
    expect((await signInRaw(SUPER, SUPER_PASSWORD)).status).toBe(423);
  });

  it('refuses an oversized sign-in body before parsing (413)', async () => {
    const res = await exports.default.fetch(
      new Request(BASE + '/signin', {
        method: 'POST',
        headers: { Origin: BASE, 'x-gc-intent': 'test', 'content-type': 'application/json' },
        body: 'x'.repeat(70_000),
        redirect: 'manual',
      }),
    );
    await res.text();
    expect(res.status).toBe(413);
  });

  it('refuses an absurdly long password with the same answer as a wrong one (no slow-hash work)', async () => {
    expect((await signInRaw('nobody@rakuten.com', 'x'.repeat(2000))).status).toBe(401);
  });
});
