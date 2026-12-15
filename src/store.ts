import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MCP_LEASE_MS, pairingCode, normalizeCode } from './pairing.js';

export const secret = () => randomBytes(32).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
export type Device = { id: string; chat: string; user: string; name: string; revoked: number };

export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, credential TEXT UNIQUE, chat TEXT, user TEXT, name TEXT, revoked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pairings(token TEXT PRIMARY KEY, poll TEXT UNIQUE, credential TEXT, name TEXT, expires INTEGER, device TEXT);
      CREATE TABLE IF NOT EXISTS receipts(device TEXT, operation TEXT, fingerprint TEXT, PRIMARY KEY(device, operation));
      CREATE TABLE IF NOT EXISTS messages(device TEXT, key TEXT, message INTEGER, PRIMARY KEY(device, key));
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS streams(device TEXT PRIMARY KEY, epoch INTEGER);`);
    if (!(this.db.prepare('PRAGMA table_info(pairings)').all() as any[]).some(c => c.name === 'code')) this.db.exec('ALTER TABLE pairings ADD COLUMN code TEXT');
    if (!(this.db.prepare('PRAGMA table_info(pairings)').all() as any[]).some(c => c.name === 'mcp')) this.db.exec('ALTER TABLE pairings ADD COLUMN mcp INTEGER DEFAULT 0');
    if (!(this.db.prepare('PRAGMA table_info(devices)').all() as any[]).some(c => c.name === 'leaseUntil')) this.db.exec('ALTER TABLE devices ADD COLUMN leaseUntil INTEGER');
    if (!this.db.prepare('PRAGMA table_info(devices)').all().some(c => c.name === 'handoffHash')) this.db.exec('ALTER TABLE devices ADD COLUMN handoffHash TEXT');
    if (!this.db.prepare('PRAGMA table_info(devices)').all().some(c => c.name === 'resumeRequested')) this.db.exec('ALTER TABLE devices ADD COLUMN resumeRequested INTEGER');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS devices_handoff ON devices(handoffHash)');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS pairings_code ON pairings(code)');
  }
  createPair(name: string, mcp = false) {
    this.db.prepare('DELETE FROM pairings WHERE expires < ?').run(Date.now());
    const token = secret(), poll = secret(), credential = secret();
    const code = pairingCode(randomBytes(12));
    const expires = Date.now() + 10 * 60_000;
    this.db.prepare('INSERT INTO pairings(token,poll,credential,name,expires,code,mcp) VALUES(?,?,?,?,?,?,?)')
      .run(hash(token), hash(poll), hash(credential), name.slice(0, 100), expires, mcp ? null : hash(normalizeCode(code)!), Number(mcp));
    return { token, code, poll, credential, expires };
  }
  pair(token: string, chat: string, user: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (chat !== user) { this.db.exec('ROLLBACK'); return false; }
      const code = normalizeCode(token);
      const row = this.db.prepare(code ? 'SELECT * FROM pairings WHERE code=?' : 'SELECT * FROM pairings WHERE token=?').get(hash(code ?? token)) as any;
      if (!row || row.device || row.expires < Date.now() || (row.mcp && code)) { this.db.exec('ROLLBACK'); return false; }
      const id = secret();
      this.db.prepare('INSERT INTO devices(id,credential,chat,user,name,leaseUntil) VALUES(?,?,?,?,?,?)').run(id, row.credential, chat, user, row.name, row.mcp ? Date.now() + MCP_LEASE_MS : null);
      if (row.mcp) this.setSetting('device:' + user, id);
      this.db.prepare('UPDATE pairings SET device=? WHERE token=?').run(id, row.token);
      this.db.exec('COMMIT'); return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  cancelMcp(poll: string) {
    const pair = this.db.prepare('DELETE FROM pairings WHERE poll=? AND mcp=1 RETURNING device').get(hash(poll));
    if (pair?.device) this.revoke(String(pair.device));
  }
  selectedMcp(user: string) {
    const id = this.setting('device:' + user);
    return id && this.db.prepare('SELECT id FROM devices WHERE id=? AND user=? AND chat=? AND revoked=0 AND leaseUntil>?')
      .get(id, user, user, Date.now()) ? id : undefined;
  }
  handoff(credential: string, body: { action: string; key?: string; name?: string }) {
    const auth = hash(credential);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let device: string;
      if (body.action === 'claim') {
        const old = this.db.prepare('SELECT * FROM devices WHERE handoffHash=? AND revoked=0').get(auth);
        if (!old) throw new HttpError(401, 'Handoff unavailable.');
        const key = hash(body.key!);
        device = String(old.id);
        if (key !== old.credential) {
          device = secret();
          this.db.prepare('UPDATE devices SET revoked=1, handoffHash=NULL WHERE id=?').run(old.id);
          this.db.prepare('INSERT INTO devices(id,credential,chat,user,name,leaseUntil,handoffHash,resumeRequested) VALUES(?,?,?,?,?,?,?,?)')
            .run(device, key, old.chat, old.user, body.name!, Date.now() + MCP_LEASE_MS, auth, old.resumeRequested);
          if (this.setting('device:' + old.user) === old.id) this.setSetting('device:' + old.user, device);
        }
      } else {
        device = this.authenticate(credential).id;
        const result = body.action === 'park'
          ? this.db.prepare('UPDATE devices SET leaseUntil=0 WHERE id=? AND handoffHash IS NOT NULL').run(device)
          : this.db.prepare('UPDATE devices SET handoffHash=?, resumeRequested=NULL WHERE id=? AND leaseUntil IS NOT NULL').run(body.action === 'arm' ? hash(body.key!) : null, device);
        if (!result.changes) throw new HttpError(401, 'Handoff unavailable.');
      }
      this.db.exec('COMMIT');
      return { device };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  renewLease(id: string) {
    const now = Date.now();
    this.db.prepare('UPDATE devices SET leaseUntil=? WHERE id=? AND revoked=0 AND leaseUntil>?').run(now + MCP_LEASE_MS, id, now);
  }
  poll(poll: string) {
    const row = this.db.prepare('SELECT device,expires FROM pairings WHERE poll=?').get(hash(poll)) as any;
    if (!row || row.expires < Date.now()) throw new HttpError(410, 'Pairing expired. Start again.');
    if (row.device && (this.db.prepare('SELECT revoked FROM devices WHERE id=?').get(row.device) as any)?.revoked) throw new HttpError(410, 'Pairing revoked. Start again.');
    return { paired: Boolean(row.device), device: row.device ?? undefined };
  }
  authenticate(credential: string): Device {
    const row = this.db.prepare('SELECT id,chat,user,name,revoked FROM devices WHERE credential=? AND (leaseUntil IS NULL OR leaseUntil>?)').get(hash(credential), Date.now()) as Device | undefined;
    if (!row || row.revoked) throw new HttpError(401, 'Device is unpaired or revoked.');
    return row;
  }
  revoke(id: string) { this.db.prepare('UPDATE devices SET revoked=1 WHERE id=?').run(id); }
  revokeUser(user: string) { this.db.prepare('UPDATE devices SET revoked=1 WHERE user=?').run(user); }
  received(device: string, operation: string, fingerprint: string) {
    const row = this.db.prepare('SELECT fingerprint FROM receipts WHERE device=? AND operation=?').get(device, operation) as any;
    if (row && row.fingerprint !== fingerprint) throw new HttpError(409, 'Operation ID reused with different content.');
    return Boolean(row);
  }
  record(device: string, operation: string, fingerprint: string) {
    this.db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?,?)').run(device, operation, fingerprint);
  }
  message(device: string, key: string): number | undefined {
    return (this.db.prepare('SELECT message FROM messages WHERE device=? AND key=?').get(device, key) as any)?.message;
  }
  setMessage(device: string, key: string, message: number) {
    this.db.prepare('INSERT OR REPLACE INTO messages VALUES(?,?,?)').run(device, key, message);
  }
  setting(key: string): string | undefined { return (this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as any)?.value; }
  setSetting(key: string, value: string) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, value); }
  close() { this.db.close(); }
  epoch(device: string): number | undefined { return (this.db.prepare('SELECT epoch FROM streams WHERE device=?').get(device) as any)?.epoch; }
  setEpoch(device: string, epoch: number) {
    if (epoch < (this.epoch(device) ?? 0)) throw new HttpError(409, 'Stale stream generation.');
    this.db.prepare('INSERT OR REPLACE INTO streams VALUES(?,?)').run(device, epoch);
  }
}
