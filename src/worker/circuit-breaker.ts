import { redis } from '../lib/redis';
import { env } from '../config/env';

/**
 * Per-endpoint circuit breaker: closed -> open -> half-open -> closed.
 *
 *  - closed: deliveries flow normally. CB_FAILURE_THRESHOLD consecutive failures
 *    trip it OPEN.
 *  - open: for CB_OPEN_MS we skip the actual POST and fast-fail (which still
 *    consumes a retry attempt, so a truly-dead endpoint still reaches the DLQ —
 *    the breaker just saves the network call and the full timeout wait).
 *  - half-open: after the cooldown, a limited number of trial deliveries are
 *    allowed. A success or a permanent 4xx closes the breaker (either way the
 *    endpoint is reachable); a retryable failure re-opens it. A trial that never
 *    sends its POST (throttled) must hand its slot back via releaseTrial().
 *
 * Every key has a TTL, so state left by a crashed worker cannot block an endpoint
 * forever. An expired key reads as closed.
 *
 * State lives in a Redis hash so it is shared across worker instances. This is a
 * pragmatic implementation — good enough for per-endpoint gating. Only the slot
 * release uses Lua; strict atomicity of every transition across racing workers
 * would need Lua throughout.
 */
export type Gate = 'closed' | 'half-open' | 'open';

// Long enough for a trial to finish (cooldown + POST timeout, doubled for slack),
// short enough that a trial lost to a worker crash unblocks the endpoint soon.
const HALF_OPEN_TTL_MS = 2 * (env.CB_OPEN_MS + env.DELIVERY_TIMEOUT_MS);
// Closed (failure count) and open states. Must outlive the open cooldown.
const DEFAULT_TTL_MS = Math.max(10 * 60 * 1000, 2 * env.CB_OPEN_MS);

// Check and decrement atomically: never goes below 0, and never recreates a key
// that was closed or expired in the meantime.
const RELEASE_TRIAL_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'halfOpenInFlight') or '0') > 0 then
  redis.call('HINCRBY', KEYS[1], 'halfOpenInFlight', -1)
end`;

function key(endpointId: string): string {
  return `cb:${endpointId}`;
}

/** Decide whether a delivery may proceed, performing the open->half transition. */
export async function checkGate(endpointId: string): Promise<Gate> {
  const k = key(endpointId);
  const state = (await redis.hget(k, 'state')) ?? 'closed';

  if (state === 'open') {
    const openedAt = Number((await redis.hget(k, 'openedAt')) ?? 0);
    if (Date.now() - openedAt < env.CB_OPEN_MS) {
      return 'open'; // still cooling down
    }
    // Cooldown elapsed: move to half-open and allow a limited number of trials.
    // The TTL is set here, on entry, and not extended by later checks: otherwise
    // steady traffic would keep a crashed trial's state alive forever.
    await redis.multi().hset(k, 'state', 'half-open').pexpire(k, HALF_OPEN_TTL_MS).exec();
    return takeTrial(endpointId);
  }

  if (state === 'half-open') {
    return takeTrial(endpointId);
  }

  return 'closed';
}

/** Claim a half-open trial slot, or report 'open' if they are all taken. */
async function takeTrial(endpointId: string): Promise<Gate> {
  const k = key(endpointId);
  const trials = await redis.hincrby(k, 'halfOpenInFlight', 1);
  // NX = only if the key has no TTL. Covers the key expiring between our read and
  // the increment (which recreates it) without extending a live TTL.
  await redis.pexpire(k, HALF_OPEN_TTL_MS, 'NX');
  if (trials <= env.CB_HALF_OPEN_MAX) return 'half-open';
  // Blocked: undo our increment, so the counter only holds real trials and
  // releasing one actually frees a slot.
  await releaseTrial(endpointId);
  return 'open';
}

/** Give back a half-open trial slot whose delivery never sent its POST. */
export async function releaseTrial(endpointId: string): Promise<void> {
  await redis.eval(RELEASE_TRIAL_LUA, 1, key(endpointId));
}

/** Forget all state, i.e. fully closed. Also used by replay (operator override). */
export async function resetBreaker(endpointId: string): Promise<void> {
  await redis.del(key(endpointId));
}

/** The endpoint answered (2xx or permanent 4xx): reset to fully closed. */
export async function onSuccess(endpointId: string): Promise<void> {
  await resetBreaker(endpointId);
}

/** Record a failure: count consecutive failures and trip open at the threshold. */
export async function onFailure(endpointId: string): Promise<void> {
  const k = key(endpointId);
  const state = (await redis.hget(k, 'state')) ?? 'closed';

  // A failed half-open trial immediately re-opens the breaker.
  if (state === 'half-open') {
    await tripOpen(k);
    return;
  }

  const failures = await redis.hincrby(k, 'failures', 1);
  await redis.pexpire(k, DEFAULT_TTL_MS);
  if (failures >= env.CB_FAILURE_THRESHOLD) {
    await tripOpen(k);
  }
}

async function tripOpen(k: string): Promise<void> {
  await redis
    .multi()
    .hset(k, 'state', 'open', 'openedAt', String(Date.now()), 'halfOpenInFlight', '0')
    .pexpire(k, DEFAULT_TTL_MS)
    .exec();
}
