import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Occupies every thread of libuv's pool, as stuck `dns.lookup` calls do, until
 * the returned function is called: opening a FIFO for reading holds a thread
 * until somebody opens it for writing. Anything that needs the pool waits.
 */
export function holdThreadPool(): () => Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'hookrelay-pool-'));
  const fifo = join(dir, 'fifo');
  execFileSync('mkfifo', [fifo]);
  const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  const readers = Array.from({ length: threads }, () => open(fifo, 'r'));
  return async () => {
    // Wakes every reader. This open is on the main thread and can't block: the
    // readers are waiting for exactly this.
    const writer = openSync(fifo, 'w');
    for (const reader of await Promise.all(readers)) await reader.close();
    closeSync(writer);
    rmSync(dir, { recursive: true });
  };
}
