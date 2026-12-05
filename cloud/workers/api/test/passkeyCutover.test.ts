import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const migration = (name: string) => readFileSync('cloud/workers/api/ops-migrations/' + name + '.sql', 'utf8');

test('an upgrade reopens signed sponsor failures until the Safe nonce is settled', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(migration('0024_passkey_wallets'));
  db.exec(migration('0026_passkey_recovery'));
  db.exec("INSERT INTO passkey_accounts VALUES ('holder',0)");
  db.exec(`INSERT INTO passkey_transfer_intents
    (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms)
    VALUES ('transfer','holder','eip155:11155111','collection',1,'recipient','2','hash',0)`);
  const write = (result: object) => db.prepare('UPDATE passkey_transfer_intents SET terminal_result=?,expires_at_ms=10,reconcile_at_ms=NULL')
    .run(JSON.stringify(result));
  const read = () => db.prepare('SELECT terminal_result,expires_at_ms,reconcile_at_ms FROM passkey_transfer_intents').get()!;
  const failed = {state:'failed',transactionHash:'hash'};
  write(failed);
  db.exec(migration('0029_recheck_passkey_transfer_failures'));
  assert.deepEqual({...read()}, {terminal_result:null,expires_at_ms:null,reconcile_at_ms:0});
  write(failed);
  assert.equal(read().reconcile_at_ms, 0);
  for (const terminal of [{...failed,safeNonceConsumed:true}, {...failed,transactionHash:null}, {...failed,state:'confirmed'}]) {
    write(terminal);
    assert.deepEqual({...read()}, {terminal_result:JSON.stringify(terminal),expires_at_ms:10,reconcile_at_ms:null});
  }
});

for (const signed of [false, true]) {
  test(`OPS v1 cutover is atomic and fences stale workers after a quiet window (approval persisted=${signed})`, t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(migration('0024_passkey_wallets'));
    db.exec(migration('0025_passkey_wallet_claim_inventory'));
    db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('holder', 0);
    const insert = `INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,authorization,deadline_ms,expires_at_ms)
      VALUES (?,'holder','eip155:11155111','collection',6,'recipient','0','hash',?,1000,30000)`;
    const proof = '{"response":{"signature":"fixture"}}';
    db.prepare(insert).run('expired-later', signed ? proof : null);
    db.exec(migration('0026_passkey_recovery'));
    let now = 0.5;
    db.function('unixepoch', (precision) => { assert.equal(precision, 'subsec'); return now; });
    const cutover = () => {
      db.exec('BEGIN IMMEDIATE');
      try { db.exec(migration('0027_passkey_v1_cutover')); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    assert.throws(cutover, /Active v1 passkey transfers/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'passkey_v1_cutover_check'").get()?.n, 0);
    db.prepare(insert).run('old-client-still-works', null);
    if (!signed) db.prepare('UPDATE passkey_transfer_intents SET authorization = ? WHERE intent_id = ?').run(proof, 'expired-later');
    assert.throws(cutover, /Active v1 passkey transfers/);
    db.prepare(`INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,digest_version)
      VALUES ('active-v2','holder','eip155:11155111','collection',7,'recipient','0','other-hash',10000,2)`).run();
    now = 1;
    cutover();
    assert.equal(db.prepare("SELECT authorization FROM passkey_transfer_intents WHERE intent_id = 'expired-later'").get()?.authorization, proof);
    assert.throws(() => db.prepare(insert).run('stale-preparation', null), /Refresh the wallet/);
    assert.throws(() => db.prepare("UPDATE passkey_transfer_intents SET authorization = ? WHERE intent_id = 'old-client-still-works'").run(proof), /Refresh the wallet/);
    assert.doesNotThrow(() => db.prepare("UPDATE passkey_transfer_intents SET authorization = NULL, terminal_result = '{}' WHERE intent_id = 'expired-later'").run());
    assert.doesNotThrow(() => db.prepare(`INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,digest_version)
      VALUES ('new','holder','eip155:11155111','collection',6,'recipient','0','v2-hash',6000,2)`).run());
  });
}

test('private preflight cutover retains historical exposure and fences stale approval writers', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const name of ['0024_passkey_wallets', '0026_passkey_recovery', '0027_passkey_v1_cutover', '0029_recheck_passkey_transfer_failures']) {
    db.exec(migration(name));
  }
  db.exec("INSERT INTO passkey_accounts VALUES ('holder',0)");
  const proof = JSON.stringify({response:{signature:'existing-proof'}});
  const failed = (error: string, transactionHash: string | null = null) => ({state:'failed', transactionHash, error});
  const receiver = failed('The transfer to this recipient reverted. Choose another recipient.');
  const review = failed('Another approval is still valid for this Safe nonce. Review the outstanding approval before preparing this transfer again.');
  const expired = failed('This transfer approval expired.');
  const consumed = {...receiver, safeNonceConsumed:true};
  const confirmed = {state:'confirmed', transactionHash:'winning-tx'};
  const insert = db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,
    digest_version,deadline_ms,expires_at_ms,authorization,reconcile_at_ms,terminal_result)
    VALUES (?,'holder','eip155:11155111','collection',6,'recipient','0','hash',2,100,200,?,?,?)`);
  const cases = [
    {id:'unused', tracked:false}, {id:'expired', terminal:expired, tracked:true},
    {id:'confirmed', terminal:confirmed, tracked:false}, {id:'consumed', terminal:consumed, tracked:false},
    {id:'approved', auth:proof, tracked:true}, {id:'in-flight', due:99, tracked:true},
    {id:'receiver', terminal:receiver, tracked:true}, {id:'review', terminal:review, tracked:true},
  ];
  const read = (id: string) => db.prepare(`SELECT approval_tracking,terminal_result,expires_at_ms,reconcile_at_ms,authorization
    FROM passkey_transfer_intents WHERE intent_id=?`).get(id)!;
  for (const item of cases) insert.run(item.id, item.auth ?? null, item.due ?? null, item.terminal ? JSON.stringify(item.terminal) : null);
  db.exec(migration('0030_passkey_private_preflight'));
  for (const item of cases) {
    const row = read(item.id);
    assert.equal(row.approval_tracking, item.tracked ? 1 : 0, item.id);
    assert.equal(row.terminal_result, !item.tracked && item.terminal ? JSON.stringify(item.terminal) : null, item.id);
    assert.equal(row.expires_at_ms, item.tracked ? null : 200, item.id);
    assert.equal(row.reconcile_at_ms, item.tracked ? 0 : null, item.id);
    assert.equal(row.authorization, item.auth ?? null, item.id);
  }
  const lookup = db.prepare(`EXPLAIN QUERY PLAN SELECT intent_id FROM passkey_transfer_intents
    WHERE user_id=? AND network=? AND safe_nonce=? AND approval_tracking=1`).all('holder','eip155:11155111','0');
  assert.ok(lookup.some(row => String(row.detail).includes('USING INDEX passkey_transfer_legacy_approvals')));

  assert.throws(() => insert.run('stale-insert',proof,null,null), /Refresh the wallet/);
  const stale = db.prepare('UPDATE passkey_transfer_intents SET authorization=? WHERE intent_id=?');
  assert.throws(() => stale.run(proof,'unused'), /Refresh the wallet/);
  const protect = db.prepare('UPDATE passkey_transfer_intents SET authorization=?,approval_tracking=2 WHERE intent_id=?');
  const assertion = {response:{clientDataJSON:'client', authenticatorData:'auth', signature:'signature'}};
  const envelope = {version:2, assertion};
  for (const invalid of [assertion, {...envelope,...assertion}, {version:'2',assertion}, {version:2,assertion:{response:{}}}]) {
    assert.throws(() => protect.run(JSON.stringify(invalid),'unused'), /passkey_private_approval_envelope/);
  }
  protect.run(JSON.stringify(envelope),'unused');
  stale.run(proof,'approved');
  stale.run(null,'approved');
  assert.equal(read('approved').authorization, null);
  assert.equal(read('unused').approval_tracking, 2);
  assert.throws(() => stale.run('{}','unused'), /Refresh the wallet/);
  const finish = db.prepare('UPDATE passkey_transfer_intents SET terminal_result=?,authorization=NULL,expires_at_ms=300,reconcile_at_ms=NULL WHERE intent_id=?');
  for (const [id, tracking] of [['receiver',1],['review',3]] as const) {
    db.prepare('UPDATE passkey_transfer_intents SET approval_tracking=? WHERE intent_id=?').run(tracking,id);
    finish.run(JSON.stringify(expired),id);
    assert.deepEqual({...read(id)}, {approval_tracking:tracking, terminal_result:null, expires_at_ms:null,reconcile_at_ms:0, authorization:null});
    finish.run(JSON.stringify(tracking === 1 ? confirmed : consumed),id);
    assert.equal(read(id).expires_at_ms, 300);
    assert.equal(read(id).reconcile_at_ms, null);
  }
  finish.run(JSON.stringify(expired),'unused');
  assert.equal(read('unused').terminal_result, JSON.stringify(expired));
  finish.run(JSON.stringify(failed('Unproven sponsor failure','tx')),'unused');
  assert.equal(read('unused').terminal_result, null);
});

test('retained stale-nonce failures and late legacy writes are observed until finality', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for (const name of ['0024_passkey_wallets','0026_passkey_recovery','0029_recheck_passkey_transfer_failures']) {
    db.exec(migration(name));
  }
  db.exec("INSERT INTO passkey_accounts VALUES ('holder',0)");
  const originalAuth = '{"response":{"signature":"prior-proof"}}';
  db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,
    deadline_ms,digest_version,authorization,reconcile_at_ms)
    VALUES ('approved','holder','eip155:11155111','collection',6,'recipient','0','hash',10,2,?,0)`).run(originalAuth);
  db.exec(migration('0030_passkey_private_preflight'));
  db.exec("UPDATE passkey_transfer_intents SET approval_tracking=3 WHERE intent_id='approved'");
  const insert = db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,
    deadline_ms,expires_at_ms,digest_version,approval_tracking,terminal_result)
    VALUES (?,'holder','eip155:11155111','collection',6,'recipient','0','hash',10,30,2,?,?)`);
  const stale = {state:'failed',transactionHash:null,error:'The wallet transaction changed. Approve the transfer again.'};
  insert.run('legacy',0,JSON.stringify(stale));
  insert.run('draft',0,null);
  insert.run('private',2,JSON.stringify(stale));
  insert.run('consumed',0,JSON.stringify({...stale,safeNonceConsumed:true}));
  db.exec(migration('0031_passkey_historical_refusals'));
  db.exec(migration('0032_keep_historical_passkey_authorization'));
  const read = (id:string) => db.prepare('SELECT approval_tracking,terminal_result,reconcile_at_ms,expires_at_ms FROM passkey_transfer_intents WHERE intent_id=?').get(id)!;
  const recovering = {approval_tracking:1,terminal_result:null,reconcile_at_ms:0,expires_at_ms:null};
  assert.deepEqual({...read('legacy')},recovering);
  assert.deepEqual({...read('draft')},{approval_tracking:0,terminal_result:null,reconcile_at_ms:null,expires_at_ms:30});
  assert.equal(JSON.parse(String(read('private').terminal_result)).privateApprovalClosed,true);
  assert.equal(JSON.parse(String(read('consumed').terminal_result)).safeNonceConsumed,true);
  const finish = db.prepare('UPDATE passkey_transfer_intents SET terminal_result=?, expires_at_ms=30,reconcile_at_ms=NULL WHERE intent_id=?');
  finish.run(JSON.stringify(stale),'draft');
  assert.deepEqual({...read('draft')},recovering);
  finish.run(JSON.stringify(stale),'private');
  assert.equal(JSON.parse(String(read('private').terminal_result)).privateApprovalClosed,true);
  const oldWriter = db.prepare("UPDATE passkey_transfer_intents SET terminal_result=?,authorization=NULL,expires_at_ms=30,reconcile_at_ms=NULL WHERE intent_id='approved'");
  oldWriter.run(JSON.stringify(stale));
  assert.equal(db.prepare("SELECT authorization FROM passkey_transfer_intents WHERE intent_id='approved'").get()?.authorization,originalAuth);
  assert.equal(read('approved').terminal_result,null);
  oldWriter.run(JSON.stringify({...stale,safeNonceConsumed:true}));
  assert.equal(db.prepare("SELECT authorization FROM passkey_transfer_intents WHERE intent_id='approved'").get()?.authorization,null);
  insert.run('untouched',0,null);
  finish.run(JSON.stringify({...stale,privateApprovalClosed:true}),'untouched');
  assert.equal(read('untouched').approval_tracking,0);
  assert.equal(JSON.parse(String(read('untouched').terminal_result)).privateApprovalClosed,true);
});

test('an older nonterminal update preserves a live historical assertion until admission or expiry', t => {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let clock=10;
  db.function('unixepoch', _precision=>clock);
  for (const name of ['0024_passkey_wallets','0026_passkey_recovery','0029_recheck_passkey_transfer_failures']) db.exec(migration(name));
  db.exec("INSERT INTO passkey_accounts VALUES ('holder',0)");
  const insert=db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,
    deadline_ms,digest_version,authorization,reconcile_at_ms) VALUES (?,'holder','eip155:11155111','collection',6,'recipient','0','hash',20000,2,?,0)`);
  const proof='{"response":{"signature":"prior-proof"}}';
  for (const id of ['unimported','observed','admitted']) insert.run(id,proof);
  for (const name of ['0030_passkey_private_preflight','0031_passkey_historical_refusals','0032_keep_historical_passkey_authorization',
    '0033_passkey_historical_admission']) db.exec(migration(name));
  db.exec("UPDATE passkey_transfer_intents SET approval_tracking=3 WHERE intent_id!='unimported'");
  const oldUpdate=db.prepare('UPDATE passkey_transfer_intents SET authorization=NULL,expires_at_ms=NULL,reconcile_at_ms=300000 WHERE intent_id=?');
  const get=(id:string)=>db.prepare('SELECT authorization,sponsor_admission_hash,reconcile_at_ms FROM passkey_transfer_intents WHERE intent_id=?').get(id)!;
  for (const id of ['unimported','observed','admitted']) {
    oldUpdate.run(id);
    assert.deepEqual({...get(id)},{authorization:proof,sponsor_admission_hash:null,reconcile_at_ms:0});
  }
  const hash='0x'+'ca'.repeat(32);
  db.prepare("UPDATE passkey_transfer_intents SET sponsor_admission_hash=?,authorization=NULL WHERE intent_id='admitted'").run(hash);
  assert.equal(get('admitted').authorization,null);
  assert.equal(get('admitted').sponsor_admission_hash,hash);
  clock=20;
  db.exec('UPDATE passkey_transfer_intents SET authorization=NULL,expires_at_ms=NULL,reconcile_at_ms=coalesce(reconcile_at_ms,deadline_ms) WHERE deadline_ms<=20000');
  assert.equal(get('unimported').authorization,null);
  assert.equal(get('observed').authorization,null);
});
