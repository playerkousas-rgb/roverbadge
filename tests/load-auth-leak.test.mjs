// ============================================================
// 資料外洩漏洞修補回歸測試（13 條）
//
// 覆蓋：
//   1-5   Code.gs：doGet('load') 必驗 token、handleLoad(token) 權限隔離、
//         getLogRecordsList(viewer) 過濾、保留路徑（sig / super_ticket / 公開路徑 / ALLOW_LOCAL_LOGIN / ROVERBOOK book*）
//   6-11  api/proxy.js + api/roverbook.js：嚴格閘門、不因注入 apikey 而繞過、垃圾 token（'x' / 'xxxx'）拒絕
//   12    ROVERBOOK → ROVERBADGE 帶 token 的 load 仍正常（回本人 progress／awards／pending）
//   13    rbs1. 封裝 session 經 proxy load（含 ALLOW_LOCAL_LOGIN 開/關）仍正常
//
// 執行：node --test tests/load-auth-leak.test.mjs
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { loadCodeGs } from './gas-harness.mjs';
import proxy from '../api/proxy.js';
import roverbook from '../api/roverbook.js';
import { sealSuper } from '../api/_super.js';

const TROOP_ID = '0082';
const BACKEND = 'https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec';

function makeLinkSig(action, rawPayload, key) {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const digest = createHash('sha256').update(String(rawPayload || ''), 'utf8').digest('hex');
  const sigKey = createHmac('sha256', String(key || '')).update('roverbadge-troop-sig-v1', 'utf8').digest('hex');
  const canonical = [String(action || ''), ts, nonce, digest].join('\n');
  const sig = createHmac('sha256', sigKey).update(canonical, 'utf8').digest('hex');
  return { sig, ts, nonce };
}

function makeSuperSessionToken(key) {
  return 'rbs-super-v1-' + createHmac('sha256', String(key || '')).update('roverbadge-super-session-v1', 'utf8').digest('hex');
}

function makeEnvWithTwoMembers() {
  const env = loadCodeGs();
  env.api.initializeSheets();
  const key = env.api.getApiKey();
  const admin = env.call({ action: 'login', login_id: '1111111111', password: 'changeme' });
  assert.equal(admin.success, true);

  // 兩位成員（含未補零 SCOUT ID 81420 與 2000000002）+ 一位支部領袖
  assert.equal(env.call({ action: 'addUser', token: admin.token, ymis: '81420', name: '陳大文', email: 'a@example.org', role: 'member', password: 'Member!1234' }).success, true);
  assert.equal(env.call({ action: 'addUser', token: admin.token, ymis: '2000000002', name: '李小明', email: 'b@example.org', role: 'member', password: 'Member!1234' }).success, true);
  assert.equal(env.call({ action: 'addUser', token: admin.token, ymis: '3000000003', name: '張領袖', email: 'leader@example.org', role: 'branch_leader', password: 'Leader!1234', can_tick: true }).success, true);

  // 寫入進度、頒發、其他獎章、待批、學制、活動履歷
  assert.equal(env.call({
    action: 'save', token: admin.token, changes: [
      { ymis: '0000081420', itemId: 'L1-ACT-01', date: '2026-03-01' },
      { ymis: '2000000002', itemId: 'L1-UND-01', date: '2026-03-05' }
    ]
  }).success, true);
  assert.equal(env.call({
    action: 'bookAward', token: admin.token, awards: [
      { scoutId: '0000081420', badgeId: 'L1', date: '2026-04-01' },
      { scoutId: '2000000002', badgeId: 'L1', date: '2026-04-02' }
    ]
  }).success, true);
  assert.equal(env.call({
    action: 'saveOtherBadge', token: admin.token, records: [
      { ymis: '0000081420', badgeId: 'OT-WOSM-SW', date: '2026-01-05' },
      { ymis: '2000000002', badgeId: 'OT-WOSM-SW', date: '2026-01-06' }
    ]
  }).success, true);
  assert.equal(env.call({ action: 'setScheme', token: admin.token, target_ymis: '0000081420', scheme: 'new' }).success, true);
  assert.equal(env.call({ action: 'setScheme', token: admin.token, target_ymis: '2000000002', scheme: 'old' }).success, true);
  assert.equal(env.call({
    action: 'saveLogRecord', token: admin.token, records: [
      { type: 'activity', ymis: '0000081420', name: '陳大文', date: '2026-03-10', title: '露營甲', hours: '10' },
      { type: 'service', ymis: '2000000002', name: '李小明', date: '2026-03-11', title: '義工乙', hours: '5' }
    ]
  }).success, true);

  const m1 = env.call({ action: 'login', login_id: '81420', password: 'Member!1234' });
  const m2 = env.call({ action: 'login', login_id: '2000000002', password: 'Member!1234' });
  const leader = env.call({ action: 'login', login_id: 'leader@example.org', password: 'Leader!1234' });
  assert.equal(m1.success, true);
  assert.equal(m2.success, true);
  assert.equal(leader.success, true);

  assert.equal(env.call({ action: 'requestComplete', token: m1.token, itemId: 'L1-UND-01', date: '2026-03-12' }).success, true);
  assert.equal(env.call({ action: 'requestComplete', token: m2.token, itemId: 'L1-ACT-01', date: '2026-03-13' }).success, true);

  return { env, key, admin, m1, m2, leader };
}

function makeRes() {
  return {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    getHeader(k) { return this.headers[k]; },
    status(code) { this.code = code; return this; },
    json(value) { this.body = value; return this; },
    end(raw) { this.raw = raw; try { this.body = JSON.parse(raw); } catch (e) {} return this; }
  };
}

async function callProxy(action, data, troopId = TROOP_ID) {
  const res = makeRes();
  await proxy({ method: 'POST', body: { troopId, action, data } }, res);
  return res;
}

async function callRoverbook(action, data, troopId = TROOP_ID) {
  const res = makeRes();
  const payload = JSON.stringify({ troopId, action, data });
  async function* bodyStream() { yield Buffer.from(payload, 'utf8'); }
  const req = bodyStream();
  req.method = 'POST';
  req.url = '/api/roverbook';
  await roverbook(req, res);
  return { status: res.statusCode, body: res.body };
}

function withTroopEnv(key, fn) {
  const saved = {
    name: process.env.TROOP_0082_NAME,
    backend: process.env.TROOP_0082_BACKEND,
    apikey: process.env.TROOP_0082_APIKEY,
    superKey: process.env.SUPER_KEY
  };
  process.env.TROOP_0082_NAME = '第 82 旅測試';
  process.env.TROOP_0082_BACKEND = BACKEND;
  process.env.TROOP_0082_APIKEY = key;
  process.env.SUPER_KEY = 'test-only-random-secret-123456789';
  return Promise.resolve().then(fn).finally(() => {
    for (const [envKey, val] of [
      ['TROOP_0082_NAME', saved.name],
      ['TROOP_0082_BACKEND', saved.backend],
      ['TROOP_0082_APIKEY', saved.apikey],
      ['SUPER_KEY', saved.superKey]
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }
  });
}

function mockFetchToGas(env, observer) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const params = Object.fromEntries(u.searchParams.entries());
    const method = String(init.method || 'GET').toUpperCase();
    const rawBody = method === 'POST' ? String(init.body || '{}') : '';
    let parsedBody = {};
    try { parsedBody = rawBody ? JSON.parse(rawBody) : {}; } catch (e) {}
    if (observer) observer.push({ url, method, params, body: parsedBody });
    const out = method === 'GET'
      ? env.get(params)
      : JSON.parse(env.api.doPost({ parameter: params, postData: { contents: rawBody } }).getContent());
    return { status: 200, text: async () => JSON.stringify(out) };
  };
}

// ============================================================
// 1–5：apps-script/Code.gs 核心防護
// ============================================================

test('1. Code.gs doGet load：無 token 或無效 token（含 x / xxxx / 過期）即使帶 apikey 亦一律拒絕', () => {
  const { env, key } = makeEnvWithTwoMembers();
  for (const params of [
    { action: 'load' },
    { action: 'load', apikey: key },
    { action: 'load', token: '' },
    { action: 'load', apikey: key, token: 'x' },
    { action: 'load', apikey: key, token: 'xxxx' },
    { action: 'load', apikey: key, token: 'forged-token-12345678' }
  ]) {
    const r = env.get(params);
    assert.equal(r.success, false, '應拒絕無效 load：' + JSON.stringify(params));
    assert.equal(r.members, undefined, '絕不可洩漏 members');
    assert.equal(r.progress, undefined, '絕不可洩漏 progress');
    assert.equal(r.logs, undefined, '絕不可洩漏 logs');
  }
});

test('2. Code.gs handleLoad(token)：member 只回本人資料，絕不洩漏其他成員', () => {
  const { env, m1 } = makeEnvWithTwoMembers();
  const r = env.get({ action: 'load', token: m1.token });
  assert.equal(r.success, true);
  assert.deepEqual(r.members.map((m) => m.ymis), ['0000081420'], 'members 只可有本人');
  assert.deepEqual(Object.keys(r.progress), ['0000081420'], 'progress 只可有本人');
  assert.deepEqual(Object.keys(r.flatProgress), ['0000081420'], 'flatProgress 只可有本人');
  assert.deepEqual(Object.keys(r.otherBadges), ['0000081420'], 'otherBadges 只可有本人');
  assert.deepEqual(r.pendingRequests.map((p) => p.ymis), ['0000081420'], 'pendingRequests 只可有本人');
  assert.deepEqual(Object.keys(r.schemes), ['0000081420'], 'schemes 只可有本人');
  assert.deepEqual(r.logs.map((l) => l.ymis), ['0000081420'], 'logs 只可有本人');
  assert.ok(!JSON.stringify(r).includes('2000000002'), '不可出現另一成員 YMIS');
  assert.ok(!JSON.stringify(r).includes('李小明'), '不可出現另一成員姓名');
  assert.ok(!JSON.stringify(r).includes('義工乙'), '不可出現另一成員活動履歷');
});

test('3. Code.gs handleLoad / getLogRecordsList(viewer)：領袖回全團、無 viewer 回空表、doPost getLogRecords 依身分過濾', () => {
  const { env, m1, leader } = makeEnvWithTwoMembers();

  // 領袖 load 回全團
  const ld = env.get({ action: 'load', token: leader.token });
  assert.equal(ld.success, true);
  assert.ok(ld.members.some((m) => m.ymis === '0000081420') && ld.members.some((m) => m.ymis === '2000000002'));
  assert.equal(ld.logs.length, 2);

  // 直接呼叫 getLogRecordsList(viewer)：無參數回 []；member 只回自己；領袖回全表
  const logRows = env.ss.sheets.get('活動履歷').rows;
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (n) => n === '活動履歷' ? { getDataRange: () => ({ getValues: () => logRows }) } : null }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      computeDigest: (_a, v) => Array.from(createHash('sha256').update(String(v), 'utf8').digest()),
      computeHmacSha256Signature: (v, k) => Array.from(createHmac('sha256', String(k)).update(String(v), 'utf8').digest()),
      formatDate: (d) => String(d)
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => '', setProperty: () => {}, deleteProperty: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: () => null, put: () => {} }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) }
  });
  vm.runInContext(fs.readFileSync('apps-script/Code.gs', 'utf8'), ctx);
  assert.deepEqual(Array.from(ctx.getLogRecordsList()), [], '無 viewer 參數必須回空陣列');
  assert.deepEqual(Array.from(ctx.getLogRecordsList({ ymis: '0000081420', role: 'member' })).map((l) => l.ymis), ['0000081420']);
  assert.equal(ctx.getLogRecordsList({ ymis: '3000000003', role: 'branch_leader' }).length, 2);

  // doPost getLogRecords：member 只見自己、領袖見全表
  const mLogs = env.call({ action: 'getLogRecords', token: m1.token });
  assert.equal(mLogs.success, true);
  assert.deepEqual(mLogs.logs.map((l) => l.ymis), ['0000081420']);
  const lLogs = env.call({ action: 'getLogRecords', token: leader.token });
  assert.equal(lLogs.success, true);
  assert.equal(lLogs.logs.length, 2);
});

test('4. Code.gs 保留路徑：上游 sig、super_ticket 中央登入、公開路徑與 ALLOW_LOCAL_LOGIN 閘皆正常', () => {
  const { env, key } = makeEnvWithTwoMembers();

  // 公開路徑：apply / forgotPassword / requestPasswordReset / confirmPasswordReset / getLoginMode / ecStatus
  assert.equal(env.get({ action: 'getLoginMode' }).success, true);
  assert.equal(env.get({ action: 'ecStatus' }).success, true);
  assert.equal(env.call({ action: 'apply', ymis: '5000000005', name: '新申請人', email: 'new@example.org', requested_role: 'member' }).success, true);
  assert.equal(env.call({ action: 'forgotPassword', login_id: '2000000002' }).success, true);
  assert.equal(env.call({ action: 'requestPasswordReset', login_id: 'a@example.org' }).success, true);
  const resetMail = env.mailOutbox.find((m) => /([0-9A-Z]{4})-([0-9A-Z]{4})/.test(m.body));
  assert.ok(resetMail, 'requestPasswordReset 應寄出重設碼');
  const codeMatch = resetMail.body.match(/([0-9A-Z]{4})-([0-9A-Z]{4})/);
  const code = codeMatch[1] + codeMatch[2];
  assert.equal(env.call({ action: 'confirmPasswordReset', login_id: 'a@example.org', code, new_password: 'Member!5678' }).success, true);

  // 上游 sig（handleSignedRequest）正常讀取 load 與 getLogRecords
  const rawBody = JSON.stringify({ action: 'load', on_behalf: 'upstream', on_behalf_role: 'admin' });
  const sigObj = makeLinkSig('load', rawBody, key);
  const signedLoad = JSON.parse(env.api.doPost({
    parameter: { sig: sigObj.sig, sts: sigObj.ts, snonce: sigObj.nonce },
    postData: { contents: rawBody }
  }).getContent());
  assert.equal(signedLoad.success, true);
  assert.equal(signedLoad.logs.length, 2);

  // ALLOW_LOCAL_LOGIN=false 關閘：擋一般 load，但放行中央管理帳號 super_ticket 與 rbs-super-v1- token
  const memTok = env.call({ action: 'login', login_id: '81420', password: 'Member!5678' }).token;
  assert.ok(memTok);
  env.scriptProps.set('ALLOW_LOCAL_LOGIN', 'false');
  assert.equal(env.get({ action: 'load', token: memTok }).success, false);
  const suTok = makeSuperSessionToken(key);
  const suLoad = env.get({ action: 'load', token: suTok });
  assert.equal(suLoad.success, true);
  assert.equal(suLoad.logs.length, 2);
});

test('5. Code.gs 保留 ROVERBOOK 動作：bookRoster／bookSync／bookConfirm／bookAward／bookPull／bookPending', () => {
  const { env, m1, leader } = makeEnvWithTwoMembers();
  assert.equal(env.call({ action: 'bookRoster', token: leader.token }).success, true);
  const sync = env.call({ action: 'bookSync', token: leader.token, scoutId: '81420', progress: { 'L1-ETQ-01': '2026-04-10' } });
  assert.equal(sync.success, true);
  assert.equal(sync.staged, 1);
  assert.equal(env.call({ action: 'bookPending', token: m1.token }).pending.length, 1);
  assert.equal(env.call({ action: 'bookConfirm', token: leader.token, scoutId: '81420' }).approved, 1);
  assert.equal(env.call({ action: 'bookAward', token: leader.token, awards: [{ scoutId: '81420', badgeId: 'L2', date: '2026-04-15' }] }).success, true);
  const pull = env.call({ action: 'bookPull', token: m1.token });
  assert.equal(pull.success, true);
  assert.equal(pull.progress['L1-ETQ-01'], '2026-04-10');
  assert.equal(pull.awards.L2, '2026-04-15');
});

// ============================================================
// 6–11：api/proxy.js + api/roverbook.js 閘門與防繞過
// （換回修補前 proxy.js 時，第 6–11 條全部必須 fail）
// ============================================================

test('6. api/proxy.js：短垃圾／空白 token（xxxx / 空白）打 load 必須在 proxy 層直接 401，不注入 apikey 轉發', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      for (const badTok of ['xxxx', '1234', '    ', 'abc def ghi jkl']) {
        const res = await callProxy('load', { token: badTok });
        assert.equal(res.code, 401, `token=${JSON.stringify(badTok)} 必須回 401`);
        assert.equal(res.body.success, false);
      }
      assert.equal(calls.length, 0, '未過 proxy 閘不可呼叫上游 GAS');
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('7. api/proxy.js：SIG_ACTIONS（addUser／addMember）帶偽造短 sig 且無 token 必須 401 拒絕，不轉發不注入 apikey', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      const r1 = await callProxy('addUser', { sig: '12345678', ymis: '9000000001', name: '駭客', email: 'h@x.org', role: 'admin', password: 'pw' });
      const r2 = await callProxy('addMember', { sig: '12345678', ymis: '9000000002', name: '駭客二' });
      assert.equal(r1.code, 401);
      assert.equal(r2.code, 401);
      assert.equal(calls.length, 0, '假 sig 不可放行到 GAS');
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('8. api/proxy.js：SIG_ACTIONS 帶完整格式假 sig（無 token）不得注入 apikey，防命中 GAS apikey fallback 建帳', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      const r = await callProxy('addUser', {
        sig: '0'.repeat(64),
        sig_ts: String(Date.now()),
        sig_nonce: 'nonce12345678',
        ymis: '9000000003',
        name: '繞過測試',
        email: 'bypass@x.org',
        role: 'admin',
        password: 'pw'
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body.apikey, undefined, '走 sig 直通時不得注入 apikey');
      assert.equal(r.body.success, false, '假 sig 在 GAS 驗簽失敗後必須被拒，不可建帳');
      assert.equal(env.api.getUser('9000000003'), null, '不可建立帳號');
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('9. api/proxy.js：寫入／讀取 TOKEN_ACTIONS（save／getLogRecords／requestComplete／bookRoster）帶短垃圾 token xxxx 必 401', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      for (const [action, data] of [
        ['save', { token: 'xxxx', changes: [{ ymis: '0000081420', itemId: 'L1-ACT-02', date: '2026-04-01' }] }],
        ['getLogRecords', { token: 'xxxx' }],
        ['requestComplete', { token: 'xxxx', itemId: 'L1-ACT-01', date: '2026-04-01' }],
        ['bookRoster', { token: 'xxxx' }]
      ]) {
        const res = await callProxy(action, data);
        assert.equal(res.code, 401, `${action} 帶 xxxx 必須 401`);
      }
      assert.equal(calls.length, 0, '任何短垃圾 token 不可觸及上游 GAS');
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('10. api/proxy.js：客戶端自夾 apikey 或無效短 token 不得繞過閘門注入', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      const r1 = await callProxy('load', { token: 'xxxx', apikey: key });
      const r2 = await callProxy('save', { token: 'xxxx', apikey: key, changes: [{ ymis: '0000081420', itemId: 'L1-ACT-02', date: '2026-04-01' }] });
      const r3 = await callProxy('requestComplete', { token: 'xxxx', apikey: key, ymis: '0000081420', itemId: 'L1-ACT-01' });
      assert.equal(r1.code, 401);
      assert.equal(r2.code, 401);
      assert.equal(r3.code, 401);
      assert.equal(calls.length, 0);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('11. 垃圾 token（x 與 xxxx）的 load 必須拒絕（proxy.js／roverbook.js／Code.gs 全數攔截）', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockFetchToGas(env, calls);
  try {
    await withTroopEnv(key, async () => {
      for (const bad of ['x', 'xxxx']) {
        const px = await callProxy('load', { token: bad });
        assert.equal(px.code, 401, `proxy load(${bad}) 必須 401`);
        assert.equal(px.body.success, false);

        const rb = await callRoverbook('load', { token: bad });
        assert.equal(rb.status, 401, `roverbook load(${bad}) 必須 401`);
        assert.equal(rb.body.success, false);

        const gs = env.get({ action: 'load', apikey: key, token: bad });
        assert.equal(gs.success, false, `Code.gs doGet load(${bad}) 必須拒絕`);
      }
      assert.equal(calls.length, 0, '垃圾 token 不可轉發到上游 GAS');
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================
// 12–13：ROVERBOOK load + rbs1. 封裝 session 回歸
// ============================================================

test('12. ROVERBOOK → ROVERBADGE 帶有效 token 的 load 仍正常（回本人 progress／awards／pending）', async () => {
  const { env, key, m1 } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetchToGas(env);
  try {
    await withTroopEnv(key, async () => {
      // 經 /api/proxy
      const px = await callProxy('load', { token: m1.token });
      assert.equal(px.code, 200);
      assert.equal(px.body.success, true);
      assert.equal(px.body.members.length, 1);
      const me = px.body.members[0];
      assert.equal(me.scoutId, '0000081420');
      assert.deepEqual(me.flatProgress, { 'L1-ACT-01': '2026-03-01' });
      assert.deepEqual(me.badges, { L1: '2026-04-01' });
      assert.deepEqual(me.otherBadges, { 'OT-WOSM-SW': { date: '2026-01-05' } });
      assert.deepEqual(me.pendingRequests.map((p) => p.itemId), ['L1-UND-01']);

      // 經 /api/roverbook
      const rb = await callRoverbook('load', { token: m1.token });
      assert.equal(rb.status, 200);
      assert.equal(rb.body.success, true);
      assert.deepEqual(rb.body.members, ['0000081420']);
      assert.deepEqual(rb.body.progress['0000081420'], { 'L1-ACT-01': { date: '2026-03-01' } });
      assert.deepEqual(rb.body.otherBadges['0000081420'], { 'OT-WOSM-SW': { date: '2026-01-05' } });
      assert.deepEqual(rb.body.pendingRequests.map((p) => p.item_id), ['L1-UND-01']);
      assert.ok(!JSON.stringify(rb.body).includes('2000000002'));
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('13. rbs1. 封裝 session 經 /api/proxy 打 load（ALLOW_LOCAL_LOGIN 開與關）仍正常回全團', async () => {
  const { env, key } = makeEnvWithTwoMembers();
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetchToGas(env);
  try {
    await withTroopEnv(key, async () => {
      const innerSuperToken = makeSuperSessionToken(key);
      const sealed = sealSuper('session', { troopId: TROOP_ID, token: innerSuperToken }, 3600);
      assert.ok(sealed.startsWith('rbs1.'));

      // ALLOW_LOCAL_LOGIN=true：直接經 doGet load 成功
      const openLoad = await callProxy('load', { token: sealed });
      assert.equal(openLoad.code, 200);
      assert.equal(openLoad.body.success, true);
      assert.ok(openLoad.body.members.some((m) => m.ymis === '0000081420') && openLoad.body.members.some((m) => m.ymis === '2000000002'));
      assert.equal(openLoad.body.logs.length, 2);

      // ALLOW_LOCAL_LOGIN=false：保留帳號仍可 load 成功
      env.scriptProps.set('ALLOW_LOCAL_LOGIN', 'false');
      const closedLoad = await callProxy('load', { token: sealed });
      assert.equal(closedLoad.code, 200);
      assert.equal(closedLoad.body.success, true);
      assert.equal(closedLoad.body.logs.length, 2);

      // 跨旅團 rbs1. 仍被拒
      const cross = await callProxy('load', { token: sealed }, '9999');
      assert.notEqual(cross.code, 200);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
