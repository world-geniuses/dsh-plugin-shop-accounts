// Same local data directory, one coordinator across DSH and independent clients.
// Only coordination/diagnostics live here. accounts.json remains authoritative.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const connections = new Map();
export function coordinator(root) {
  const folder = join(root, '.shelfhub');
  if (connections.has(folder)) return connections.get(folder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, 'coordination.sqlite'));
  db.exec(`
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS locks(
      account TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL,
      started INTEGER NOT NULL, expires INTEGER, purpose TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events(
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, account TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS timers(account TEXT PRIMARY KEY, due INTEGER NOT NULL);
  `);
  connections.set(folder, db);
  return db;
}

// All transactions are short and synchronous. No browser I/O under the database write lock.
export function transaction(root, fn) {
  const db = coordinator(root);
  if (db.isTransaction) return fn(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn(db);
    if (value?.then) throw Error('数据库事务中不能等待浏览器');
    db.exec('COMMIT');
    return value;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function currentLock(db, account) {
  const row = db.prepare('SELECT * FROM locks WHERE account=?').get(account);
  if (!row) return null;
  // Agent leases survive service restarts. DSH operations are tied to their host process.
  if (row.expires != null) return row.expires > Date.now() ? row : null;
  try { process.kill(row.pid, 0); } catch (e) { if (e.code === 'ESRCH') return null; }
  return row;
}

// One lease per shared browser profile. Keep ownership and release tied to
// the actual account ID so a neighbouring account cannot renew another lease.
export function profileLock(db,rows,account,profile) {
  const own=account && currentLock(db,account);
  if (own) return own;
  const id=profile || rows.find(r=>r.id===account)?.egoProfile;
  if (id) for (const row of rows) {
    if (row.id===account || row.egoProfile!==id) continue;
    const lock=currentLock(db,row.id);
    if (lock) return lock;
  }
}

export function claim(root, account, owner, purpose, expires = null, readRows = ()=>[]) {
  return transaction(root, db => {
    if (profileLock(db,readRows(),account)) return false;
    db.prepare('INSERT OR REPLACE INTO locks VALUES(?,?,?,?,?,?)')
      .run(account, owner, process.pid, Date.now(), expires, purpose);
    return true;
  });
}

export function drop(root, account, owner) {
  return coordinator(root).prepare('DELETE FROM locks WHERE account=? AND owner=?').run(account, owner).changes > 0;
}
