// 旅系統（進度系統節點：上下游接駁）守護測試
// 用 in-memory GAS stub 載入真實 apps-script/Code.gs，起兩個節點（上游／下游）經假網路對打，
// 驗證：HMAC sig 簽署與驗證、直接入口掣（ALLOW_LOCAL_LOGIN，未設定＝開啟、fail closed）、
//       開戶落下游（同一 password_hash）、匯出 JSON（含 hash）→ Drive 私人檔 → 匯入 upsertUser、
//       ABCD 四項登記資料只存 Script Properties、絕不寫入任何工作表。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash, createHmac, randomUUID } from 'node:crypto';

const GAS_SOURCE = fs.readFileSync('apps-script/Code.gs', 'utf8');
const sha256 = value => createHash('sha256').update(String(value), 'utf8').digest('hex');
const isV2Hash = h => /^pbkdf2\$\d+\$[0-9a-f]+\$[0-9a-f]{64}$/i.test(String(h||''));

// ---- in-memory SpreadsheetApp ----
function makeSheet(name) {
  const rows = [];
  const cell = (r, c) => {
    const row = rows[r - 1];
    if (!row) return '';
    const v = row[c - 1];
    return v === undefined ? '' : v;
  };
  const setCell = (r, c, v) => {
    while (rows.length < r) rows.push([]);
    const row = rows[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = v;
  };
  function makeRange(r, c, nr, nc) {
    const api = {
      getValue: () => cell(r, c),
      getValues: () => {
        const out = [];
        for (let i = 0; i < nr; i++) {
          const line = [];
          for (let j = 0; j < nc; j++) line.push(cell(r + i, c + j));
          out.push(line);
        }
        return out;
      },
      setValue(v) { setCell(r, c, v); return api; },
      setValues(vals) {
        for (let i = 0; i < vals.length; i++) {
          for (let j = 0; j < vals[i].length; j++) setCell(r + i, c + j, vals[i][j]);
        }
        return api;
      },
      setFontWeight: () => api, setBackground: () => api, setFontColor: () => api, setNumberFormat: () => api
    };
    return api;
  }
  const sheet = {
    getName: () => name,
    appendRow(values) { rows.push(Array.from(values)); return sheet; },
    getLastRow: () => rows.length,
    getLastColumn: () => rows.reduce((max, row) => Math.max(max, row.length), 0),
    getDataRange: () => makeRange(1, 1, Math.max(rows.length, 1), Math.max(sheet.getLastColumn(), 1)),
    getRange: (r, c, nr, nc) => makeRange(r, c, nr || 1, nc || 1),
    deleteRow(rowIndex) { rows.splice(rowIndex - 1, 1); },
    setFrozenRows: () => sheet,
    _rows: rows
  };
  return sheet;
}

function makeSpreadsheet(name) {
  const sheets = new Map();
  return {
    getName: () => name,
    getId: () => 'ss-' + name,
    getSheetByName: n => sheets.get(n) || null,
    insertSheet(n) { const s = makeSheet(n); sheets.set(n, s); return s; },
    getSheets: () => Array.from(sheets.values()),
    _sheets: sheets
  };
}

function formatDateStub(d, tz, fmt) {
  const date = d instanceof Date ? d : new Date(d);
  const p = n => String(n).padStart(2, '0');
  const map = {
    yyyy: String(date.getFullYear()), MM: p(date.getMonth() + 1), dd: p(date.getDate()),
    HH: p(date.getHours()), mm: p(date.getMinutes()), ss: p(date.getSeconds())
  };
  return String(fmt).replace(/yyyy|MM|dd|HH|mm|ss/g, token => map[token]);
}

// 假網路：url（不含 query）→ 節點。UrlFetchApp.fetch 會把請求送到對應節點的 doPost。
const net = new Map();
// 假 Drive：同一個操作員的 Drive（搬舊數時，匯出檔要能被新節點讀到）
const driveStore = new Map();

function makeNode({ name, apikey, url }) {
  const ss = makeSpreadsheet(name);
  const props = new Map();
  const cache = new Map();
  const driveFiles = driveStore;
  if (apikey) props.set('API_KEY', apikey);
  const scriptProps = {
    getProperty: k => (props.has(String(k)) ? props.get(String(k)) : null),
    setProperty: (k, v) => { props.set(String(k), String(v)); },
    deleteProperty: k => { props.delete(String(k)); },
    getProperties: () => Object.fromEntries(props)
  };
  function makeFolder(id) {
    return {
      getId: () => id,
      createFile(fileName, content, mime) {
        const fileId = 'file-' + randomUUID();
        const file = {
          getId: () => fileId, getUrl: () => 'https://drive.google.com/file/d/' + fileId + '/view',
          getName: () => fileName, getMimeType: () => mime,
          getBlob: () => ({ getDataAsString: () => content }),
          setSharingAccess: () => file, setSharingPermission: () => file
        };
        driveFiles.set(fileId, { file, content, fileName });
        return file;
      }
    };
  }
  const node = { name, url, ss, props, cache, driveFiles, fetched: [] };
  const context = vm.createContext({
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Logger: { log: () => {} },
    PropertiesService: { getScriptProperties: () => scriptProps },
    CacheService: {
      getScriptCache: () => ({
        get: k => (cache.has(String(k)) ? cache.get(String(k)) : null),
        put: (k, v) => { cache.set(String(k), String(v)); },
        remove: k => { cache.delete(String(k)); }
      })
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock: () => true, releaseLock: () => {} }) },
    ScriptApp: { getService: () => ({ getUrl: () => url }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, getUi: () => null },
    Utilities: {
      getUuid: () => randomUUID(),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: (algo, value) => Array.from(createHash('sha256').update(String(value), 'utf8').digest()),
      computeHmacSha256Signature: (value, key) => Array.from(createHmac('sha256', String(key)).update(String(value), 'utf8').digest()),
      formatDate: formatDateStub
    },
    DriveApp: {
      Access: { PRIVATE: 'PRIVATE' }, Permission: { NONE: 'NONE' },
      getRootFolder: () => makeFolder('root'),
      getFileById(id) {
        if (driveFiles.has(String(id))) return driveFiles.get(String(id)).file;
        if (String(id) === ss.getId()) return { getParents: () => ({ hasNext: () => false, next: () => makeFolder('root') }) };
        throw new Error('Drive 檔案不存在：' + id);
      }
    },
    UrlFetchApp: {
      fetch(target, opts) {
        node.fetched.push({ url: String(target), opts: opts || {} });
        const [base, qs] = String(target).split('?');
        const peer = net.get(base.replace(/\/$/, ''));
        if (!peer) return { getResponseCode: () => 404, getContentText: () => '<HTML>not found</HTML>' };
        const params = Object.fromEntries(new URLSearchParams(qs || ''));
        const result = peer.context.doPost({ parameter: params, postData: { contents: String((opts && opts.payload) || '') } });
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify(result) };
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: text => ({ setMimeType: () => ({ getContent: () => text }) })
    }
  });
  vm.runInContext(GAS_SOURCE, context);
  context.jsonResponse = obj => obj; // 測試直接取回應物件
  node.context = context;
  net.set(url.replace(/\/$/, ''), node);
  return node;
}

// 測試用的獨立 sig 實作（照規格寫，不是抄 Code.gs 的程式路徑）
//   sigKey = HMAC-SHA256(message='roverbadge-troop-sig-v1', key=該節點 SHEET KEY) 的 hex
//   sig    = HMAC-SHA256(message=action\n ts\n nonce\n SHA256(rawBody), key=sigKey) 的 hex
const SIG_PURPOSE = 'roverbadge-troop-sig-v1';
function signRequest(node, action, rawBody, keyOverride, tsOverride, nonceOverride) {
  const key = keyOverride === undefined ? node.props.get('API_KEY') : keyOverride;
  const sigKey = createHmac('sha256', String(key)).update(SIG_PURPOSE, 'utf8').digest('hex');
  const ts = tsOverride === undefined ? String(Date.now()) : String(tsOverride);
  const nonce = nonceOverride === undefined ? randomUUID().replace(/-/g, '') : nonceOverride;
  const canonical = [action, ts, nonce, sha256(rawBody || '')].join('\n');
  return { sig: createHmac('sha256', sigKey).update(canonical, 'utf8').digest('hex'), ts, nonce };
}

function postTo(node, body, sig, useQuery) {
  const raw = JSON.stringify(body);
  const params = sig && useQuery !== false
    ? { sig: sig.sig, sts: sig.ts, snonce: sig.nonce }
    : {};
  return node.context.doPost({ parameter: params, postData: { contents: raw } });
}

function sheetRows(node, sheetName) {
  const sheet = node.ss.getSheetByName(sheetName);
  return sheet ? sheet._rows : [];
}

function allSheetText(node) {
  let text = '';
  for (const sheet of node.ss.getSheets()) text += JSON.stringify(sheet._rows) + '\n';
  return text;
}

// Users 表找行：回傳 { row, hash }（0-based row）
function findUsersRow(node, ymis) {
  const rows = sheetRows(node, 'Users');
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === ymis) return { row: rows[i], hash: String(rows[i][4] || '') };
  }
  return null;
}

const UPSTREAM_URL = 'https://script.google.com/macros/s/UPSTREAM_BRANCH_NODE/exec';
const DOWNSTREAM_URL = 'https://script.google.com/macros/s/DOWNSTREAM_PROGRESS_NODE/exec';
const UPSTREAM_KEY = 'rv_upstream_branch_key_0001';
const DOWNSTREAM_KEY = 'rv_downstream_progress_key_0002';

function buildPair() {
  const up = makeNode({ name: '第 82 旅（支部系統）', apikey: UPSTREAM_KEY, url: UPSTREAM_URL });
  const down = makeNode({ name: '第 82 旅（進度）', apikey: DOWNSTREAM_KEY, url: DOWNSTREAM_URL });
  up.context.initializeSheets();
  down.context.initializeSheets();
  return { up, down };
}

test('直接入口掣：未設定時現有旅團行為完全不變', () => {
  const node = makeNode({ name: '獨立旅團', apikey: 'rv_standalone_key_0003', url: 'https://script.google.com/macros/s/STANDALONE_NODE/exec' });
  const g = node.context;
  g.initializeSheets();
  assert.equal(g.localLoginAllowed(), true, '未設定 ALLOW_LOCAL_LOGIN 應視為開啟');
  assert.equal(node.props.has('ALLOW_LOCAL_LOGIN'), false, 'initializeSheets 不應該自動寫入掣');
  const login = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
  assert.equal(login.success, true, '直接入口開放時登入照舊');
  assert.ok(String(login.token).length > 10);
  const load = g.doGet({ parameter: { action: 'load', token: login.token } });
  assert.equal(load.success, true);
  assert.equal(g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'getAllUsers', token: login.token }) } }).success, true);
  // 舊 apikey 直寫路徑（gate 開放時）照舊
  const save = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'save', apikey: 'rv_standalone_key_0003', changes: [{ ymis: '1234567890', itemId: 'L1-ACT-01', date: '2026-01-01' }] }) } });
  assert.equal(save.success, true, '未閂口時 apikey save 行為不變');
});

test('閂口後：直接登入／申請／GET load／apikey save／token save 全部被拒，只收 sig', () => {
  const { down } = buildPair();
  const g = down.context;
  // 先取得 token（閂口前）
  const login = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
  assert.equal(login.success, true);
  g.setLocalLoginAllowed(false, 'test');
  assert.equal(g.localLoginAllowed(), false);
  assert.equal(String(down.props.get('ALLOW_LOCAL_LOGIN')), 'false', '掣寫在下游 Script Properties');
  const login2 = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
  assert.equal(login2.success, false);
  assert.equal(login2.upstream_only, true);
  assert.match(login2.error, /ALLOW_LOCAL_LOGIN/);
  const apply = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'apply', ymis: '1234567890', name: '測試', requested_role: 'member' }) } });
  assert.equal(apply.success, false);
  assert.equal(g.doGet({ parameter: { action: 'load' } }).success, false, '閂口後 GET load 亦拒絕');
  // 舊 API key 路徑（save）喺閂口後唔再生效
  const saveKey = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'save', apikey: DOWNSTREAM_KEY, changes: [{ ymis: '1234567890', itemId: 'L1-ACT-01', date: '2026-01-01' }] }) } });
  assert.equal(saveKey.success, false, '閂口後只收 sig，apikey 直接寫入要被拒');
  const saveToken = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'save', token: login.token, changes: [{ ymis: '1234567890', itemId: 'L1-ACT-01', date: '2026-01-01' }] }) } });
  assert.equal(saveToken.success, false, '閂口後 token 直寫亦要被拒');
  // 串錯字／false／0／off 一律閂口（fail closed）
  down.props.set('ALLOW_LOCAL_LOGIN', 'False!');
  assert.equal(g.localLoginAllowed(), false, '串錯字要 fail closed');
  down.props.set('ALLOW_LOCAL_LOGIN', '0');
  assert.equal(g.localLoginAllowed(), false);
  down.props.set('ALLOW_LOCAL_LOGIN', 'yes');
  assert.equal(g.localLoginAllowed(), true, 'yes 視為開啟');
  g.setLocalLoginAllowed(false, 'test');
});

test('閂口後保留帳號（中央登入）照常：super_ticket 登入＋token 操作放行、可重開掣（偽造照拒）', () => {
  const { down } = buildPair();
  const g = down.context;
  // 保留帳號識別字由 Code.gs 本身提供（頂層 const 不落 context 屬性，經 runInContext 讀）
  const SU_ID = vm.runInContext('SUPER_ADMIN_ID', g);
  assert.equal(typeof SU_ID, 'string');
  // 閂口前先攞一個一般用戶 token（對照組）
  const norm = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
  assert.equal(norm.success, true);
  g.setLocalLoginAllowed(false, 'test');

  // 假中央驗票端點（SUPER_VERIFY_URL）：接受任何票據（真世界由 /api/super 驗 SUPER_KEY 簽嘅票）
  const VERIFY_URL = 'https://roverbadge.vercel.app/api/super';
  net.set(VERIFY_URL, { context: { doPost: () => ({ ok: true }) } });
  try {
    // 一般登入被拒（閂口，只收 sig）
    const normLogin = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
    assert.equal(normLogin.success, false);
    assert.equal(normLogin.upstream_only, true);
    // 保留帳號 super_ticket 登入照放行：唔經旅團登記 Sheet（Users 表），與旅系統閘門無關
    const su = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: SU_ID, super_ticket: 't'.repeat(64) }) } });
    assert.equal(su.success, true, JSON.stringify(su));
    assert.ok(String(su.token).startsWith('rbs-super-v1-'), '保留帳號 token 要有 rbs-super-v1- 前綴');
    assert.equal(su.user.role, 'super_admin');

    // 一般 token 操作被拒（對照組：閂口係為咗逼一般用戶經上游 sig）
    const blocked = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'getAllUsers', token: norm.token }) } });
    assert.equal(blocked.success, false);
    assert.equal(blocked.upstream_only, true);
    const loadBlocked = g.doGet({ parameter: { action: 'load', token: norm.token } });
    assert.equal(loadBlocked.success, false, '閂口後 GET load 一般 token 都要被拒');
    // 假保留帳號 token（前綴啱但無效）唔可以過閘
    const fakeSuper = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'getAllUsers', token: 'rbs-super-v1-forged' }) } });
    assert.equal(fakeSuper.success, false, '偽造保留帳號 token 唔可以繞過閂口');

    // 保留帳號 token 操作照放行：讀名單、GET load（登入後第一個請求）
    const users = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'getAllUsers', token: su.token }) } });
    assert.equal(users.success, true, JSON.stringify(users));
    const load = g.doGet({ parameter: { action: 'load', token: su.token } });
    assert.equal(load.success, true, '閂口後保留帳號 token 嘅 GET load 要放行（否則登入後載入不到資料）');

    // 工作表零蹤跡：保留帳號做嘅操作，任何 Sheet 欄位都唔可以出現帳號／顯示名稱（一律中性 system）
    const SU_NAME = vm.runInContext('SUPER_ADMIN_NAME', g);
    const saved = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'save', token: su.token, changes: [{ ymis: '1111111111', itemId: 'L1-ACT-01', date: '2026-04-04' }], confirmer: SU_NAME }) } });
    assert.equal(saved.success, true, JSON.stringify(saved));
    const progRow = sheetRows(down, '進度追蹤').find(r => String(r[0]) === '1111111111' && String(r[1]) === 'L1-ACT-01');
    assert.ok(progRow, '進度應已寫入');
    assert.equal(String(progRow[4]), 'system', '進度「確認者」欄要寫中性 system，唔可以落保留帳號名稱：' + progRow[4]);
    const added = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'addUser', token: su.token, ymis: '2222222222', name: '測試成員', role: 'member' }) } });
    assert.equal(added.success, true, JSON.stringify(added));
    const userRow = findUsersRow(down, '2222222222');
    assert.ok(userRow, '新帳號應已寫入 Users 表');
    assert.equal(String(userRow.row[7]), 'system', 'Users「auth_by」欄要寫中性 system：' + userRow.row[7]);

    // 全 Sheet 掃描：帳號識別字同顯示名稱都唔可以出現；登入時間戳唔可以寫入 Script Properties
    const allText = allSheetText(down).toLowerCase();
    assert.ok(!allText.includes(String(SU_ID).toLowerCase()), '全部工作表唔可以出現保留帳號識別字');
    assert.ok(!allText.includes(String(SU_NAME)), '全部工作表唔可以出現保留帳號顯示名稱');
    assert.equal(down.props.has('SUPER_ADMIN_LAST_LOGIN'), false, '旅團自己嘅 GAS Script Properties 唔可以有登入時間戳');
    assert.ok(allSheetText(down).includes('system'), '審計應以 system 現身');
    const tokenRows = sheetRows(down, 'Tokens').slice(1);
    assert.ok(!tokenRows.some(r => String(r[1]) === '__sys__' || String(r[0]).startsWith('rbs-super-v1-')),
      'Tokens 表（登入 session 紀錄）完全唔可以有保留帳號行：' + JSON.stringify(tokenRows));

    // 保留帳號重開直接入口
    const reopen = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'setAllowLocalLogin', token: su.token, allow: true }) } });
    assert.equal(reopen.success, true, JSON.stringify(reopen));
    assert.equal(g.localLoginAllowed(), true, '保留帳號應能重開直接入口');
    // 重開後一般登入恢復
    const ok3 = g.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }) } });
    assert.equal(ok3.success, true, '重開後一般登入要恢復');
    // 收尾再掃一次（重開掣嘅審計行都係 system）
    const allText2 = allSheetText(down).toLowerCase();
    assert.ok(!allText2.includes(String(SU_ID).toLowerCase()) && !allText2.includes(String(SU_NAME)), '收尾掃描：工作表仍無保留帳號蹤跡');
  } finally {
    net.delete(VERIFY_URL);
    g.setLocalLoginAllowed(false, 'test');
  }
});

test('上游登記下游 SHEET KEY 後，sig 請求可讀可寫下游', () => {
  const { up, down } = buildPair();
  const bad = up.context.registerDownstream('progress', 'https://evil.example.com/exec', DOWNSTREAM_KEY, '假下游');
  assert.equal(bad.success, false, '非 GAS /exec URL 必須被拒');
  assert.equal(up.context.registerDownstream('progress', DOWNSTREAM_URL, 'short', '進度').success, false, 'SHEET KEY 太短要被拒');
  const reg = up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  assert.equal(reg.success, true);
  assert.equal(String(up.props.get('DOWNSTREAM_progress_KEY')), DOWNSTREAM_KEY, 'SHEET KEY 只存 Script Properties');

  const ping = up.context.pingDownstream('progress');
  assert.equal(ping.success, true, 'sig 連線測試要通過');
  assert.equal(ping.allow_local_login, true);
  assert.match(String(ping.node), /進度/);

  // 寫：經 sig 落下游寫進度
  const saved = up.context.callDownstream('progress', 'save', { changes: [{ ymis: '1234567890', itemId: 'L1-ACT-01', date: '2026-02-02' }], confirmer: '上游團長', on_behalf: '1111111111' });
  assert.equal(saved.success, true);
  assert.equal(saved.processed, 1);
  const rows = sheetRows(down, '進度追蹤');
  assert.equal(rows.some(r => String(r[0]) === '1234567890' && String(r[1]) === 'L1-ACT-01'), true, '進度應已寫入下游工作表');

  // 讀：上游可讀下游全量
  const load = up.context.callDownstream('progress', 'load', {});
  assert.equal(load.success, true);
  assert.equal(load.flatProgress['1234567890']['L1-ACT-01'], '2026-02-02');

  // 掣在上游：由上游閂下游直接入口
  const closed = up.context.setDownstreamLocalLogin('progress', false);
  assert.equal(closed.success, true);
  assert.equal(down.context.localLoginAllowed(), false, '下游掣應被上游閂上');
  const stillWorks = up.context.callDownstream('progress', 'getLinkState', {});
  assert.equal(stillWorks.success, true, '閂口後上游 sig 仍然可讀可寫');
  assert.equal(stillWorks.allow_local_login, false);
});

test('sig 防護：錯誤 key、竄改 body、過期時間戳、重放 nonce、白名單外 action 全部被拒', () => {
  const { up, down } = buildPair();
  up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  down.context.setLocalLoginAllowed(false, 'test'); // 閂口後只收 sig：攻擊必須靠 sig 過關
  const body = { action: 'save', changes: [{ ymis: '1234567890', itemId: 'L1-ACT-01', date: '2026-03-03' }], on_behalf: '1111111111' };
  const raw = JSON.stringify(body);

  const wrongKey = signRequest(down, 'save', raw, 'rv_not_the_registered_key');
  assert.equal(postTo(down, body, wrongKey).success, false, '用錯 key 簽署必須被拒');

  const good = signRequest(down, 'save', raw);
  const tampered = { ...body, changes: [{ ymis: '9999999999', itemId: 'L1-ACT-01', date: '2026-03-03' }] };
  assert.equal(postTo(down, tampered, good).success, false, '竄改 body 必須被拒');

  const expired = signRequest(down, 'save', raw, undefined, Date.now() - 10 * 60 * 1000);
  assert.equal(postTo(down, body, expired).success, false, '超出時間窗口必須被拒');

  const future = signRequest(down, 'save', raw, undefined, Date.now() + 10 * 60 * 1000);
  assert.equal(postTo(down, body, future).success, false, '未來時間戳必須被拒');

  const once = signRequest(down, 'save', raw);
  assert.equal(postTo(down, body, once).success, true, '有效 sig 應通過');
  assert.equal(postTo(down, body, once).success, false, '同一 nonce 重放必須被拒');

  // body 內送 sig（GAS 302 丟失 query 時的後備）亦要通過，並同樣防重放
  const inner = signRequest(down, 'save', raw);
  const bodySig = { ...body, sig: inner.sig, sig_ts: inner.ts, sig_nonce: inner.nonce };
  assert.equal(postTo(down, bodySig, null, false).success, true, 'body 傳送的 sig 應通過');
  assert.equal(postTo(down, bodySig, null, false).success, false, 'body sig 都要防重放');

  // 混合傳送重放：上游一次送齊 query + body 兩組 sig；
  // 即使第一次只驗到 body（模擬 GAS 302 丟失 query），重放時帶回 query 都要被拒
  const mixedRaw = JSON.stringify(body);
  const mixedInner = signRequest(down, 'save', mixedRaw);
  const mixedBody = { ...body, sig: mixedInner.sig, sig_ts: mixedInner.ts, sig_nonce: mixedInner.nonce };
  const mixedRawOutgoing = JSON.stringify(mixedBody);
  const mixedOuter = signRequest(down, 'save', mixedRawOutgoing);
  const mixedParams = { sig: mixedOuter.sig, sts: mixedOuter.ts, snonce: mixedOuter.nonce };
  const firstTry = down.context.doPost({ parameter: {}, postData: { contents: mixedRawOutgoing } }); // query 丢失
  assert.equal(firstTry.success, true);
  const replay = down.context.doPost({ parameter: mixedParams, postData: { contents: mixedRawOutgoing } });
  assert.equal(replay.success, false, '用另一組 nonce 重放必須被拒');

  const forbidden = signRequest(down, 'login', JSON.stringify({ action: 'login', login_id: '1111111111', password: 'changeme' }));
  const refused = postTo(down, { action: 'login', login_id: '1111111111', password: 'changeme' }, forbidden);
  assert.equal(refused.success, false, 'login 不可經 sig 執行');
  assert.match(refused.error, /不接受此操作/);
});

test('ABCD 四項登記資料只存 Script Properties，絕不寫入任何工作表', () => {
  const { up, down } = buildPair();
  up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  up.context.createAccountForDownstream('progress', { ymis: '1234567890', name: '陳大文', role: 'member', password: '1234' }, { ymis: '1111111111', name: '管理員', role: 'admin' });
  up.context.setDownstreamLocalLogin('progress', false);
  up.context.exportUsersJson();
  for (const node of [up, down]) {
    const text = allSheetText(node);
    assert.equal(text.includes(DOWNSTREAM_KEY), false, node.name + '：工作表不可出現下游 SHEET KEY');
    assert.equal(text.includes(UPSTREAM_KEY), false, node.name + '：工作表不可出現本機 API KEY');
    assert.equal(text.includes('script.google.com/macros'), false, node.name + '：工作表不可出現後端 URL');
    assert.equal(text.includes('ALLOW_LOCAL_LOGIN'), false, node.name + '：工作表不可出現掣名稱');
    // 進度系統唔設「支部」SHEET（成員名單的『支部』欄係既有 schema，保留）
    assert.equal(node.ss.getSheetByName('支部'), null, node.name + '：唔應該有支部工作表');
  }
  assert.equal(String(up.props.get('DOWNSTREAM_progress_URL')), DOWNSTREAM_URL);
  assert.equal(String(down.props.get('ALLOW_LOCAL_LOGIN')), 'false');
  // 初始化後唔會自動出現支部工作表
  assert.equal(up.ss.getSheetByName('支部'), null);
  assert.equal(down.ss.getSheetByName('支部'), null);
});

test('開戶：上游揀團開戶，經 sig 落下游寫（兩邊同一 password_hash）', () => {
  const { up, down } = buildPair();
  up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  up.context.setDownstreamLocalLogin('progress', false); // 閂口後先開戶
  const result = up.context.createAccountForDownstream('progress', {
    ymis: '2345678901', name: '李四', email: 'li4@example.com', role: 'exec_committee', password: '4321'
  }, { ymis: '1111111111', name: '管理員', role: 'admin' });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.ymis, '2345678901');
  const upstreamRow = findUsersRow(up, '2345678901');
  const downstreamRow = findUsersRow(down, '2345678901');
  assert.ok(upstreamRow && downstreamRow, '上下游都應有帳戶');
  assert.equal(upstreamRow.hash, downstreamRow.hash, '下游必須直插同一 hash');
  assert.ok(isV2Hash(downstreamRow.hash), '新帳戶密碼應以 PBKDF2 儲存（A3）');
  assert.equal(String(downstreamRow.row[3]), 'exec_committee');
  // 下游已閂口，但上游仍可直接寫下游進度
  assert.equal(up.context.callDownstream('progress', 'save', { changes: [{ ymis: '2345678901', itemId: 'L1-ACT-01', date: '2026-04-04' }] }).success, true);
  // 重複推送同一帳戶 → 上游不可重複開戶
  const again = up.context.createAccountForDownstream('progress', { ymis: '2345678901', name: '李四', role: 'exec_committee', password: '4321' }, { ymis: '1111111111', name: '管理員', role: 'admin' });
  assert.equal(again.success, false, '上游不可重複開同一帳戶');
  // 冇帶 branch 的同步不可洗走下游既有小隊
  assert.equal(up.context.callDownstream('progress', 'upsertUser', { user: { ymis: '2345678901', name: '李四', role: 'exec_committee', branch: '第 82 旅深資' }, on_behalf: '1111111111' }).success, true);
  assert.equal(String(findUsersRow(down, '2345678901').row[5]), '第 82 旅深資');
  const mirrored = up.context.callDownstream('progress', 'upsertUser', { user: { ymis: '2345678901', name: '李四（改名）', role: 'exec_committee' }, on_behalf: '1111111111' });
  assert.equal(mirrored.success, true);
  assert.equal(mirrored.action, 'updated');
  assert.equal(mirrored.password_kept, true, '冇帶 hash 時必須保留原密碼');
  assert.equal(String(findUsersRow(down, '2345678901').row[1]), '李四（改名）');
  assert.equal(String(findUsersRow(down, '2345678901').row[5]), '第 82 旅深資', '冇帶 branch 不可洗走既有小隊');
  assert.ok(isV2Hash(findUsersRow(down, '2345678901').hash), '下游 hash 與上游一致（PBKDF2）');
  assert.equal(sheetRows(down, 'Users').filter(r => String(r[0]) === '2345678901').length, 1, '不可出現重複列');
});

test('搬舊數：匯出含 hash（Drive 私人檔）→ 匯入逐個 upsertUser 直插 hash（保留舊密碼）', () => {
  const oldNode = makeNode({ name: '舊進度', apikey: 'rv_old_progress_key_0004', url: 'https://script.google.com/macros/s/OLD_PROGRESS_NODE/exec' });
  const newNode = makeNode({ name: '新進度', apikey: 'rv_new_progress_key_0005', url: 'https://script.google.com/macros/s/NEW_PROGRESS_NODE/exec' });
  oldNode.context.initializeSheets();
  newNode.context.initializeSheets();
  const manager = { ymis: '1111111111', name: '管理員', role: 'admin' };
  assert.equal(oldNode.context.addUser_({ ymis: '1234567890', name: '陳大文', email: 'chan@example.com', role: 'member', password: 'abcd' }, manager).success, true);
  assert.equal(oldNode.context.addUser_({ ymis: '2345678901', name: '李四', email: 'li@example.com', role: 'exec_committee', password: 'wxyz' }, manager).success, true);
  // 舊密碼被用戶自行改過，hash 必須原樣搬走
  oldNode.context.handleChangePassword('1234567890', 'abcd', 'newpass1');

  const exported = oldNode.context.exportUsersJson();
  assert.equal(exported.success, true);
  assert.equal(exported.count, 3, '含內置管理員共 3 個帳戶');
  assert.ok(exported.file_id && exported.drive_error === '', '應寫成 Drive 檔：' + exported.drive_error);
  const stored = oldNode.driveFiles.get(exported.file_id);
  assert.ok(stored, 'Drive 檔應存在');
  const payload = JSON.parse(stored.content);
  assert.equal(payload.format, 'roverbadge-users-export');
  const chen = payload.users.find(u => u.ymis === '1234567890');
  assert.ok(isV2Hash(chen.password_hash), '匯出必須含 hash（PBKDF2 格式）');
  assert.equal(chen.email, 'chan@example.com');
  assert.equal(JSON.stringify(sheetRows(oldNode, '操作紀錄')).includes(chen.password_hash), false, 'hash 不可寫入操作紀錄');
  assert.equal(oldNode.ss.getSheets().some(sh => sh.getName().includes('匯出')), false, '匯出不可另開工作表');

  // 新進度匯入
  const imported = newNode.context.importUsersFromDrive(exported.file_url, 'menu-import');
  assert.equal(imported.success, true, JSON.stringify(imported));
  // 新節點 initializeSheets() 已有內置管理員 → 同 YMIS 會被 upsert 更新而不是重複開戶
  assert.equal(imported.created, 2);
  assert.equal(imported.updated, 1);
  assert.equal(imported.failed, 0);
  const rec = findUsersRow(newNode, '1234567890');
  assert.equal(rec.hash, chen.password_hash, '舊密碼 hash 必須原樣搬走');
  assert.ok(isV2Hash(rec.hash));
  assert.equal(rec.row[13] === true || String(rec.row[13]).toUpperCase() === 'TRUE', false, '搬舊數唔應該強制改密碼');
  // 舊密碼喺新節點直接可用
  const login = newNode.context.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1234567890', password: 'newpass1' }) } });
  assert.equal(login.success, true, '匯入後應可用舊密碼登入');
  assert.equal(newNode.context.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1234567890', password: 'abcd' }) } }).success, false);

  // 重複匯入 = 冪等更新，唔會開重複帳戶
  const again = newNode.context.importUsersFromText(stored.content, 'menu-import');
  assert.equal(again.success, true);
  assert.equal(again.created, 0);
  assert.equal(again.updated, 3);
  assert.equal(sheetRows(newNode, 'Users').filter(r => String(r[0]) === '1234567890').length, 1);

  // 匯入守衛：明文密碼、假 hash、壞 JSON、缺 YMIS
  assert.equal(newNode.context.importUsersFromText(JSON.stringify({ users: [{ ymis: '3456789012', name: '王五', password: 'plain1' }] }), 'x').success, false);
  assert.match(newNode.context.upsertUser({ ymis: '3456789012', name: '王五', password: 'plain1' }, 'x').error, /明文/);
  assert.match(newNode.context.upsertUser({ ymis: '3456789012', name: '王五', password_hash: 'not-a-hash' }, 'x').error, /64 位/);
  assert.equal(newNode.context.upsertUser({ ymis: '3456789012', name: '王五' }, 'x').success, false, '新帳戶冇 hash 要被拒');
  assert.equal(newNode.context.upsertUser({ name: '無 YMIS', password_hash: sha256('x') }, 'x').success, false);
  assert.equal(newNode.context.importUsersFromText('{ 壞 JSON', 'x').success, false);
  assert.equal(sheetRows(newNode, 'Users').some(r => String(r[0]) === '3456789012'), false, '被拒的匯入不可留下帳戶');

  // 搬完舊數 → 閂下游直接入口
  newNode.context.setLocalLoginAllowed(false, 'menu');
  assert.equal(newNode.context.localLoginAllowed(), false);
  assert.equal(newNode.context.doPost({ parameter: {}, postData: { contents: JSON.stringify({ action: 'login', login_id: '1234567890', password: 'newpass1' }) } }).success, false);
});

test('上游以 sig 批量匯入下游（importUsers）與讀取用戶清單（回應唔會洩漏 hash）', () => {
  const { up, down } = buildPair();
  up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  const users = [
    { ymis: '1234567890', name: '陳大文', role: 'member', password_hash: sha256('abcd') },
    { ymis: '2345678901', name: '李四', role: 'exec_committee', password_hash: sha256('wxyz'), email: 'li@example.com' }
  ];
  const pushed = up.context.callDownstream('progress', 'importUsers', { users, on_behalf: '1111111111' });
  assert.equal(pushed.success, true, JSON.stringify(pushed));
  assert.equal(pushed.created, 2);
  const list = up.context.callDownstream('progress', 'getAllUsers', { on_behalf: '1111111111' });
  assert.equal(list.success, true);
  assert.equal(list.users.some(u => u.ymis === '2345678901'), true);
  // 簽名請求唔會洩漏 password_hash
  assert.equal(JSON.stringify(list).includes(sha256('wxyz')), false, 'getAllUsers 不可回傳 hash');
});

test('上游傳來的標籤不可變成工作表算式（auth_by／操作紀錄）', () => {
  const { up, down } = buildPair();
  up.context.registerDownstream('progress', DOWNSTREAM_URL, DOWNSTREAM_KEY, '進度節點');
  const evil = '=CMD("calc")';
  const pushed = up.context.callDownstream('progress', 'upsertUser', {
    user: { ymis: '1234567890', name: '陳大文', password_hash: sha256('abcd') },
    on_behalf: evil, on_behalf_name: evil
  });
  assert.equal(pushed.success, true, JSON.stringify(pushed));
  for (const sheetName of ['Users', '成員名單', '操作紀錄']) {
    for (const row of sheetRows(down, sheetName)) {
      for (const cell of row) {
        assert.equal(String(cell).startsWith('='), false, sheetName + ' 不可有以 = 開頭的儲存格：' + String(cell).slice(0, 40));
      }
    }
  }
  const rec = findUsersRow(down, '1234567890');
  assert.match(String(rec.row[7]), /^[0-9A-Za-z_.@-]+$/, 'auth_by 只留安全字元');
});

test('GS 程式內不留版號註解（版號只留 MD）', () => {
  for (const file of ['apps-script/Code.gs', 'assets/batch-onboard/Code.gs']) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/\/\/\s*v\d+\.\d+/.test(text), false, file + ' 仍有 // vX.X 註解');
    assert.equal(/\bv\d+\.\d+(\.\d+)?\b/.test(text), false, file + ' 仍有版號字樣');
  }
});
