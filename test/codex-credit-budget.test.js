import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { AUTO_CREDIT_PROBE_INTERVAL_MS, Prober } from '../src/prober.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { CODEX_CREDIT_MAX_AGE_MS } from '../src/codex-credits.js';
import { resolveUpstreamProxy, resetUpstreamProxy, setUpstreamProxy } from '../src/upstream-proxy.js';

const MODEL = 'gpt-5.6-sol';
const HOUR = 60 * 60_000;

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

function oauth(name, extra = {}) {
  return {
    name,
    type: 'oauth',
    provider: 'codex',
    accountId: `account-${name}`,
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresAt: Date.now() + HOUR,
    ...extra,
  };
}

function creditHeaders(balance) {
  return {
    'x-codex-credits-has-credits': 'True',
    'x-codex-credits-unlimited': 'False',
    'x-codex-credits-balance': String(balance),
  };
}

function setQuota(account, usage) {
  const now = Date.now();
  Object.assign(account.quota, {
    unified5h: usage,
    unified5hSeenAt: now,
    unified5hReset: now + HOUR,
    unified7d: usage,
    unified7dSeenAt: now,
    unified7dReset: now + 7 * 24 * HOUR,
    sessionWindowStated: true,
    weeklyWindowStated: true,
  });
}

function seedBalance(am, balance) {
  am.updateQuota(0, creditHeaders(balance), MODEL, 200);
  setQuota(am.accounts[0], 1);
}

async function startProxy({
  responseBalance = 1.25, maxUsage = 0.75,
  codexCredits = { enabled: true, maxUsage, budgetId: 'budget-1' },
  persistCreditState,
}) {
  let upstreamCalls = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamCalls++;
    res.writeHead(200, { 'content-type': 'application/json', ...creditHeaders(responseBalance) });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([oauth('codex', {
    upstream: `http://127.0.0.1:${upstreamPort}`,
    codexCredits,
  })], 0.98);
  seedBalance(am, 2);
  am.persistCreditState = persistCreditState;
  const proxy = createProxyServer(am, { proxy: { apiKey: 'test-key' } });
  const proxyPort = await listen(proxy);
  return {
    am,
    proxyPort,
    get upstreamCalls() { return upstreamCalls; },
    async close() {
      await close(proxy);
      await close(upstream);
    },
  };
}

async function post(proxyPort, path = '/backend-api/codex/responses') {
  const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: [], stream: false }),
  });
  await response.text();
  return response.status;
}

test('priority tiers exhaust included quota before spending credits in that tier', () => {
  const am = new AccountManager([
    oauth('p1-free', { priority: 1 }),
    oauth('p1-budget', { priority: 1, codexCredits: true }),
    oauth('p2-free', { priority: 2 }),
  ], 0.98);
  setQuota(am.accounts[0], 0.25);
  am.updateQuota(1, creditHeaders(20), MODEL, 200);
  setQuota(am.accounts[1], 1);
  setQuota(am.accounts[2], 0.1);
  am._nextProbeAt = 0;

  // Higher-priority (p1) normal account wins over p1 paid budget; lower-priority
  // (p10) paid budget would also lose to p1 normal quota.
  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 0);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p1-free');
  assert.equal(am.getStatus().accounts[1].onExtraUsage, false);

  // Even past switchThreshold (0.99), p1-free finishes included quota before p1-budget spends credits.
  setQuota(am.accounts[0], 0.99);
  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 0);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p1-free');
  assert.equal(am.getStatus().accounts[0].onExtraUsage, false);
  assert.equal(am.getStatus().accounts[1].onExtraUsage, false);

  // Once all p1 included quota is exhausted, p1-budget spends credits ahead of p2-free and the live probe.
  setQuota(am.accounts[0], 1);
  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p1-budget');
  assert.equal(am.getStatus().accounts[1].onExtraUsage, true);
  assert.equal(am.getStatus().currentAccounts.codex, 'p1-budget');
  assert.equal(am._nextProbeAt, 0);
  assert.equal(am.pickAlternate(new Set([0]), MODEL, null, 'codex').name, 'p1-budget');
  assert.equal(am.pickAlternate(new Set([1]), MODEL, null, 'codex').name, 'p2-free');

  // Also wins over p2-free when p2-free is past switchThreshold (0.99).
  setQuota(am.accounts[2], 0.99);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p1-budget');
  setQuota(am.accounts[2], 0.1);

  // Route pins still override; clearing the pin returns to p1-budget.
  am.setRoutes([{ name: 'codex', match: MODEL }]);
  assert.equal(am.setRoutePin('codex', 2).ok, true);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p2-free');
  am.clearRoutePin('codex');
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p1-budget');

  // Depleting p1-budget's credit falls through to p2-free and clears onExtraUsage.
  am.updateQuota(1, creditHeaders(0), MODEL, 200);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'p2-free');
  assert.equal(am.getStatus().accounts[1].onExtraUsage, false);
});

test('a credit-preferred account uses its included quota through the switch threshold before lower priority', async () => {
  const am = new AccountManager([
    oauth('p1-budget', { priority: 1, codexCredits: true }),
    oauth('p2-free', { priority: 2 }),
  ], 0.98);
  am.updateQuota(0, creditHeaders(20), MODEL, 200);
  setQuota(am.accounts[0], 0.99);
  setQuota(am.accounts[1], 0.25);

  const selected = am.getActiveAccount(null, MODEL, null, null, 'codex');
  assert.equal(selected.name, 'p1-budget');
  assert.equal(am.onExtraUsage(selected.index), false);
  am.persistCreditState = async () => assert.fail('included quota does not need credit persistence');
  assert.equal(await am.prepareCodexCreditRequest(selected, MODEL), true);

  // A higher-priority normal account still wins over a lower-priority credit account.
  am.accounts[0].priority = 10;
  am.accounts[1].priority = 0;
  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, null, 'codex').name, 'p2-free');

  am.accounts[0].priority = 1;
  am.accounts[1].priority = 2;
  am.setRoutes([{ name: 'free-only', match: MODEL, accounts: ['p2-free'] }]);
  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, null, 'codex').name, 'p2-free');
});

test('stale and unknown credit readings cannot authorize paid fallback', () => {
  for (const reading of ['stale', 'unknown']) {
    const am = new AccountManager([oauth('budget', {
      codexCredits: { enabled: true, maxUsage: 10, budgetId: 'budget-1' },
    })], 0.98);
    seedBalance(am, 20);
    if (reading === 'stale') {
      am.accounts[0].quota.codexCredits.seenAt = Date.now() - CODEX_CREDIT_MAX_AGE_MS - 1;
    } else {
      am.updateQuota(0, creditHeaders('not-a-number'), MODEL, 200);
    }
    am._nextProbeAt = 0;

    assert.equal(am._selectProbe(null, MODEL), null, reading);
    assert.equal(am.unavailableReason(am.accounts[0], MODEL), 'credit-capped', reading);
    assert.equal(am.fallbackTier(am.accounts[0], MODEL), null, reading);
    assert.equal(am.getActiveAccount(null, MODEL, null, null, 'codex'), null, reading);
  }
});

test('utilization under 1.0 is still a paid credit fallback when included quota is unproven', () => {
  const am = new AccountManager([oauth('budget', {
    codexCredits: { enabled: true, maxUsage: 10, budgetId: 'budget-1' },
  })], 0.98);
  am.updateQuota(0, creditHeaders(20), MODEL, 200);
  am._nextProbeAt = Date.now() + 60_000;

  assert.equal(am.unavailableReason(am.accounts[0], MODEL), 'quota');
  assert.equal(am.fallbackTier(am.accounts[0], MODEL), 'paid');
  assert.deepEqual(am._pickFallback(null, MODEL, 'codex'), { account: am.accounts[0], paid: true });
  assert.equal(am.getActiveAccount(null, MODEL, null, null, 'codex'), am.accounts[0]);
});

test('a disabled credit policy stays credit-capped and is not a paid fallback', () => {
  const am = new AccountManager([oauth('budget', {
    codexCredits: { enabled: false, maxUsage: 10, budgetId: 'budget-1' },
  })], 0.98);
  am.updateQuota(0, creditHeaders(20), MODEL, 200);
  am._nextProbeAt = Date.now() + 60_000;

  assert.equal(am.unavailableReason(am.accounts[0], MODEL), 'credit-capped');
  assert.equal(am.fallbackTier(am.accounts[0], MODEL), null);
  assert.equal(am.getActiveAccount(null, MODEL, null, null, 'codex'), null);
});

test('credit budget survives identity-matched restore and counts decreases after downtime', () => {
  const config = [oauth('before-restart', {
    accountId: 'chatgpt-account',
    codexCredits: { enabled: true, maxUsage: 20, budgetId: 'budget-1' },
  })];
  const before = new AccountManager(config, 0.98);
  before.updateQuota(0, creditHeaders(100), MODEL, 200);
  before.updateQuota(0, creditHeaders(94.75), MODEL, 200);
  const saved = before.exportQuotaState();
  assert.equal(saved[0].quota.codexCreditBudget.used, 5.25);
  assert.equal(saved[0].quota.codexCredits, undefined, 'balance readings are refreshed, not restored');

  const after = new AccountManager([oauth('renamed-after-restart', {
    accountId: 'chatgpt-account',
    codexCredits: { enabled: true, maxUsage: 20, budgetId: 'budget-1' },
  })], 0.98);
  after.restoreQuotaState(saved);
  assert.equal(after.accounts[0].quota.codexCreditBudget.used, 5.25);
  assert.equal(after.accounts[0].quota.codexCredits, undefined);

  after.updateQuota(0, creditHeaders(90.25), MODEL, 200);
  assert.equal(after.accounts[0].quota.codexCreditBudget.used, 9.75);
  assert.equal(after.accounts[0].quota.codexCreditBudget.lastBalance, 90.25);
});

test('disk reload toggles and mirrors raw policy without resetting a matching budget id', async () => {
  const raw = oauth('codex', {
    codexCredits: { enabled: true, maxUsage: 10, budgetId: 'budget-1' },
  });
  const disk = { accounts: [{ ...raw, codexCredits: { ...raw.codexCredits } }] };
  const mem = { accounts: [{ ...raw, codexCredits: { ...raw.codexCredits } }] };
  const am = new AccountManager(mem.accounts, 0.98);
  am.updateQuota(0, creditHeaders(25.125), MODEL, 200);
  am.updateQuota(0, creditHeaders(23.5), MODEL, 200);
  assert.equal(am.accounts[0].quota.codexCreditBudget.used, 1.625);

  disk.accounts[0].codexCredits.enabled = false;
  await syncAccountsFromDisk(disk, mem, am);
  assert.deepEqual(am.accounts[0].codexCredits, { enabled: false, maxUsage: 10, budgetId: 'budget-1' });
  assert.deepEqual(mem.accounts[0].codexCredits, disk.accounts[0].codexCredits);
  assert.equal(am.accounts[0].quota.codexCreditBudget.used, 1.625);

  disk.accounts[0].codexCredits = { enabled: true, maxUsage: 2.5, budgetId: 'budget-1' };
  await syncAccountsFromDisk(disk, mem, am);
  assert.deepEqual(am.accounts[0].codexCredits, disk.accounts[0].codexCredits);
  assert.equal(am.accounts[0].quota.codexCreditBudget.used, 1.625);

  delete disk.accounts[0].codexCredits;
  await syncAccountsFromDisk(disk, mem, am);
  assert.equal(am.accounts[0].codexCredits, null);
  assert.equal(mem.accounts[0].codexCredits, undefined);
  assert.equal(am.accounts[0].quota.codexCreditBudget.used, 1.625);
});

test('automatic and manual budgets survive mode changes and account-matched restart', async () => {
  const manual = { enabled: true, maxUsage: 10, budgetId: 'budget-1' };
  const entry = oauth('codex', { codexCredits: manual });
  const disk = { accounts: [{ ...entry }] };
  const mem = { accounts: [{ ...entry }] };
  const am = new AccountManager(mem.accounts, 0.98);
  seedBalance(am, 255);
  seedBalance(am, 250);

  async function reload(policy) {
    disk.accounts[0].codexCredits = policy;
    await syncAccountsFromDisk(disk, mem, am);
    assert.deepEqual(mem.accounts[0].codexCredits, policy);
  }

  await reload(true);
  assert.deepEqual(am.getStatus().accounts[0].codexCredits, {
    automatic: true, enabled: true, waitingForBalance: true, maxUsage: null, used: null,
  });
  seedBalance(am, 250);
  seedBalance(am, 225);
  await reload(false);
  assert.equal(am.unavailableReason(am.accounts[0], MODEL), 'credit-capped');
  seedBalance(am, 200);
  seedBalance(am, 400);
  await reload(manual);
  assert.equal(am.accounts[0].quota.codexCreditBudget.used, 5);
  await reload(true);

  const saved = am.exportQuotaState();
  const restored = new AccountManager([{ ...entry, name: 'renamed', codexCredits: true }], 0.98);
  restored.restoreQuotaState(saved);
  assert.equal(restored.accounts[0].quota.codexCredits, undefined);
  assert.equal(restored.getStatus().accounts[0].codexCredits.waitingForBalance, true);
  assert.equal(restored.unavailableReason(restored.accounts[0], MODEL), 'credit-capped');
  seedBalance(restored, 390);
  assert.deepEqual(restored.getStatus().accounts[0].codexCredits, {
    automatic: true, enabled: true, waitingForBalance: false, maxUsage: 250, used: 60,
  });
  assert.equal(restored.accounts[0].quota.codexCreditBudget.used, 5);
});

test('boolean policies get scoped startup, reload and periodic reads with fleet probes off', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const accounts = [
    oauth('on', { codexCredits: true }),
    oauth('off', { codexCredits: false }),
    oauth('legacy'),
    oauth('disabled', { codexCredits: true, disabled: true }),
  ];
  const mem = { accounts: accounts.map(account => ({ ...account })) };
  const disk = { accounts };
  const am = new AccountManager(mem.accounts, 0.98);
  const probes = [];
  const initialSaves = [];
  am.persistCreditState = async () => {
    initialSaves.push(JSON.parse(JSON.stringify(am.exportQuotaState())));
  };
  let balance = 0;
  const prober = new Prober(am, {
    codexProbeFn: async account => {
      probes.push(account.name);
      return {
        credits: { hasCredits: balance > 0, unlimited: false, balance },
        fiveHour: { utilization: 0.5 },
        sevenDay: { utilization: 0.5 },
      };
    },
  });
  t.after(() => prober.stop());
  prober.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(probes, ['on', 'off']);
  assert.equal(am.getStatus().accounts[0].codexCredits.waitingForBalance, true);
  assert.equal(am.unavailableReason(am.accounts[1], MODEL), null, 'off still confirms included quota');
  assert.equal(initialSaves.length, 0);

  balance = 250;
  t.mock.timers.tick(AUTO_CREDIT_PROBE_INTERVAL_MS);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(probes, ['on', 'off', 'on', 'off']);
  assert.equal(initialSaves[0][0].quota.codexAutoCreditBudget.maxUsage, 250);
  assert.equal(am.accounts[1].quota.codexAutoCreditBudget, undefined);

  disk.accounts[1].codexCredits = true;
  await syncAccountsFromDisk(disk, mem, am);
  prober.syncAutoCreditProbes();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(probes, ['on', 'off', 'on', 'off', 'off']);
  assert.equal(initialSaves[1][1].quota.codexAutoCreditBudget.maxUsage, 250);
});

test('a paid automatic request waits for a successful save and pins honor its cap', async () => {
  const snapshots = [];
  let saveFails = true;
  const harness = await startProxy({
    codexCredits: true,
    responseBalance: 0,
    persistCreditState: async () => {
      if (saveFails) throw new Error('state write failed');
      snapshots.push(JSON.parse(JSON.stringify(harness.am.exportQuotaState())));
    },
  });
  try {
    assert.equal(await post(harness.proxyPort), 503);
    assert.equal(harness.upstreamCalls, 0);
    saveFails = false;
    assert.equal(await post(harness.proxyPort), 200);
    assert.equal(snapshots[0][0].quota.codexAutoCreditBudget.maxUsage, 2);
    assert.equal(snapshots[0][0].quota.codexAutoCreditBudget.used, 0);
    assert.equal(harness.am.accounts[0].quota.codexAutoCreditBudget.used, 2);
    seedBalance(harness.am, 500);
    assert.equal(await post(harness.proxyPort, '/tc-acct/codex/backend-api/codex/responses'), 429);
    assert.equal(harness.upstreamCalls, 1);
  } finally {
    await harness.close();
  }
});

test('paid proxy dispatch requires durable persistence; caps and save failures send nothing', async () => {
  const snapshots = [];
  const harness = await startProxy({
    persistCreditState: async () => snapshots.push(JSON.parse(JSON.stringify(harness.am.exportQuotaState()))),
  });
  try {
    assert.equal(await post(harness.proxyPort), 200);
    assert.equal(harness.upstreamCalls, 1);
    assert.equal(snapshots.length, 1, 'the baseline was saved before paid dispatch');
    assert.equal(snapshots[0][0].quota.codexCreditBudget.used, 0);
    assert.equal(harness.am.accounts[0].quota.codexCreditBudget.used, 0.75);
    assert.deepEqual(harness.am.accounts[0].quota.codexCredits, {
      hasCredits: true,
      unlimited: false,
      balance: 1.25,
      seenAt: harness.am.accounts[0].quota.codexCredits.seenAt,
    });

    assert.equal(
      await post(harness.proxyPort, '/tc-acct/codex/backend-api/codex/responses'),
      429,
      'an explicit pin cannot bypass the reached budget',
    );
    assert.equal(harness.upstreamCalls, 1);
    assert.equal(snapshots.length, 1);
    assert.equal(harness.am._selectProbe(null, MODEL), null, 'the live inference probe cannot bypass the cap');
  } finally {
    await harness.close();
  }

  const failing = await startProxy({
    maxUsage: 5,
    persistCreditState: async () => { throw new Error('state write failed'); },
  });
  try {
    assert.equal(await post(failing.proxyPort), 503);
    assert.equal(failing.upstreamCalls, 0, 'failed persistence denies paid dispatch before contacting the mock');
  } finally {
    await failing.close();
  }
});

test('5h exhaustion within a priority tier switches to that tier credit before lower priority', () => {
  const am = new AccountManager([
    oauth('p1-free', { priority: 1, codexCredits: false }),
    oauth('p1-budget', { priority: 1, codexCredits: true }),
    oauth('p2-free', { priority: 2 }),
  ], 0.98);
  const now = Date.now();
  Object.assign(am.accounts[0].quota, {
    unified5h: 1, unified5hSeenAt: now, unified5hReset: now + HOUR,
    unified7d: 0.4, unified7dSeenAt: now, unified7dReset: now + 7 * 24 * HOUR,
    sessionWindowStated: true, weeklyWindowStated: true,
  });
  am.updateQuota(1, creditHeaders(20), MODEL, 200);
  Object.assign(am.accounts[1].quota, {
    unified5h: 1, unified5hSeenAt: now, unified5hReset: now + HOUR,
    unified7d: 0.4, unified7dSeenAt: now, unified7dReset: now + 7 * 24 * HOUR,
    sessionWindowStated: true, weeklyWindowStated: true,
  });
  setQuota(am.accounts[2], 0.1);

  const selected = am.getActiveAccount(null, MODEL, null, 'session', 'codex');
  assert.equal(selected.name, 'p1-budget');
  assert.equal(am.onExtraUsage(1), true);
});

test('multi-priority cascade exhausts P1 included -> P1 credits -> P2 included -> P2 credits', () => {
  const am = new AccountManager([
    oauth('p1-a', { priority: 1, codexCredits: true }),
    oauth('p1-b', { priority: 1 }),
    oauth('p2-a', { priority: 2, codexCredits: true }),
    oauth('p2-b', { priority: 2 }),
  ], 0.98);
  am.updateQuota(0, creditHeaders(10), MODEL, 200);
  setQuota(am.accounts[0], 0.5);
  setQuota(am.accounts[1], 0.2);
  am.updateQuota(2, creditHeaders(10), MODEL, 200);
  setQuota(am.accounts[2], 0.3);
  setQuota(am.accounts[3], 0.1);

  // P1 included (under threshold): current account p1-a serves until it reaches switchThreshold.
  assert.equal(am.getActiveAccount(null, MODEL, null, 's1', 'codex').name, 'p1-a');

  // P1-a hits 99%, P1-b is still under threshold -> switches to P1-b included.
  setQuota(am.accounts[0], 0.99);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's2', 'codex').name, 'p1-b');

  // Both P1 accounts past threshold (99%), still free headroom -> stays on P1-b included.
  setQuota(am.accounts[1], 0.99);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's3', 'codex').name, 'p1-b');
  assert.equal(am.onExtraUsage(0), false);
  assert.equal(am.onExtraUsage(1), false);

  // P1-b hits 100%, P1-a still has 99% free headroom -> finishes P1-a before spending P1-a credits.
  setQuota(am.accounts[1], 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's4', 'codex').name, 'p1-a');
  assert.equal(am.onExtraUsage(0), false);

  // All P1 included exhausted -> P1-a spends credits before P2 included.
  setQuota(am.accounts[0], 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's5', 'codex').name, 'p1-a');
  assert.equal(am.onExtraUsage(0), true);

  // P1-a credits depleted -> P2 included (under threshold, then 99% free headroom).
  am.updateQuota(0, creditHeaders(0), MODEL, 200);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's6', 'codex').name, 'p2-a');
  setQuota(am.accounts[2], 0.99);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's7', 'codex').name, 'p2-b');
  setQuota(am.accounts[3], 0.99);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's8', 'codex').name, 'p2-b');
  setQuota(am.accounts[3], 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's9', 'codex').name, 'p2-a');
  assert.equal(am.onExtraUsage(2), false);

  // P2 included exhausted -> P2-a spends credits.
  setQuota(am.accounts[2], 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 's10', 'codex').name, 'p2-a');
  assert.equal(am.onExtraUsage(2), true);
});

test('fallback selection stays sticky within the same priority and tier', () => {
  // Sticky in free fallback tier (both p1 accounts at 0.99).
  const amFree = new AccountManager([
    oauth('p1-a', { priority: 1, codexCredits: true }),
    oauth('p1-b', { priority: 1 }),
  ], 0.98);
  amFree.updateQuota(0, creditHeaders(20), MODEL, 200);
  setQuota(amFree.accounts[0], 0.991);
  setQuota(amFree.accounts[1], 0.992);
  assert.equal(amFree.getActiveAccount(null, MODEL, null, 's1', 'codex').name, 'p1-a');
  setQuota(amFree.accounts[0], 0.995);
  assert.equal(amFree.getActiveAccount(null, MODEL, null, 's2', 'codex').name, 'p1-a');

  // Sticky in paid credit tier (both p1 accounts at 1.0 with spendable credits).
  const amPaid = new AccountManager([
    oauth('p1-a', { priority: 1, codexCredits: true }),
    oauth('p1-b', { priority: 1, codexCredits: true }),
  ], 0.98);
  amPaid.updateQuota(0, creditHeaders(20), MODEL, 200);
  amPaid.updateQuota(1, creditHeaders(20), MODEL, 200);
  setQuota(amPaid.accounts[0], 1.01);
  setQuota(amPaid.accounts[1], 1.02);
  assert.equal(amPaid.getActiveAccount(null, MODEL, null, 's1', 'codex').name, 'p1-a');
  setQuota(amPaid.accounts[0], 1.05);
  assert.equal(amPaid.getActiveAccount(null, MODEL, null, 's2', 'codex').name, 'p1-a');
});

test('an Anthropic account at lower priority number does not block Codex credit budgets', () => {
  const am = new AccountManager([
    oauth('claude', { provider: 'anthropic', priority: 0 }),
    oauth('codex-budget', { priority: 1, codexCredits: true }),
  ], 0.98);
  setQuota(am.accounts[0], 0.1);
  am.updateQuota(1, creditHeaders(20), MODEL, 200);
  setQuota(am.accounts[1], 1);

  assert.equal(am.previewRouteIndex(MODEL, 'codex'), 1);
  assert.equal(am.getActiveAccount(null, MODEL, null, 'session', 'codex').name, 'codex-budget');
  assert.equal(am.onExtraUsage(1), true);
});
