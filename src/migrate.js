import { initDb, migrate } from './db.js';
initDb(process.env.DATABASE_URL || '');
await migrate();
process.exit(0);
