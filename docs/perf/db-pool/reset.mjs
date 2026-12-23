import { createRequire } from 'node:module';
const require = createRequire(process.cwd() + '/');
const pg = require('pg'); const { Redis } = require('ioredis');
const c = new pg.Client({ connectionString: 'postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_load' });
await c.connect(); await c.query('TRUNCATE applications CASCADE'); await c.end();
const r = new Redis('redis://localhost:6379/7'); await r.flushdb(); await r.quit(); // my own db 7 only
