import { writeFileSync } from 'node:fs';
import { computeLock, LOCK_FILE } from './scripts.ts';

writeFileSync(LOCK_FILE, `${JSON.stringify(computeLock(), null, 2)}\n`);
console.log(`wrote ${LOCK_FILE}`);
