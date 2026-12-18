import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { config, tlsEnabled, isProd } from './config.ts';
import { openDb } from './db.ts';
import { buildApp } from './app.ts';
import { seedIfEmpty } from './seed.ts';
import { processLeavers } from './lib.ts';
import { cleanupSessions, ensureRetentionRules } from './retention.ts';
import { migrateSetupSheets } from './setupmigrate.ts';

openDb();
seedIfEmpty();
ensureRetentionRules();
{ const m = migrateSetupSheets(); if (m.moved) console.log(`Set-up sheets moved to the per-employee structure: ${m.moved} (backup: ${m.backup})`); }
const app = buildApp();
const server = tlsEnabled
  ? https.createServer({ key: fs.readFileSync(config.tlsKeyFile), cert: fs.readFileSync(config.tlsCertFile), minVersion: 'TLSv1.2' }, app)
  : http.createServer(app);
server.listen(config.port, () => {
  console.log(`Artham HR App listening on ${tlsEnabled ? 'https' : 'http'}://localhost:${config.port}`);
  if (!tlsEnabled) console.log(isProd ? 'WARNING: serving HTTP — terminate TLS at a trusted reverse proxy (set TRUST_PROXY=1).' : 'Dev mode: HTTP only. Production must use TLS (see README).');
});
// housekeeping: leaver deactivation + expired-session cleanup (A.5.18, A.8.10)
const tick = () => { try { processLeavers(); cleanupSessions(); } catch (e) { console.error('housekeeping failed', e); } };
tick(); setInterval(tick, 15 * 60e3).unref();
