import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const SCRIPT = join(import.meta.dirname, '../../docker/backup.sh');

/**
 * The rules of docker/backup.sh, run with stand-ins for pg_dump and pg_restore,
 * so no database is needed. docker/drill.sh runs it with the real ones.
 */
describe('docker/backup.sh', () => {
  let folder: string;
  let bin: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'backups-'));
    bin = mkdtempSync(join(tmpdir(), 'bin-'));
    // pg_dump writes the file it is told to, and pg_restore can read it.
    tool(
      'pg_dump',
      'for a in "$@"; do case $a in --file=*) echo dump >"${a#--file=}";; esac; done',
    );
    tool('pg_restore', 'exit 0');
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  function tool(name: string, script: string): void {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }

  const env = () => ({
    PATH: `${bin}:${process.env.PATH}`,
    BACKUP_FOLDER: folder,
    BACKUP_LOCK: join(bin, 'lock'), // not the one in /tmp, which others share
  });

  /** The exit code of `backup.sh <command>`. */
  function run(command: 'now' | 'check'): number {
    try {
      execFileSync('sh', [SCRIPT, command], {
        env: env(),
        stdio: 'ignore',
        timeout: 10_000,
      });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  }

  /** Starts `backup.sh <command>` and leaves it running. */
  function start(command: 'now' | 'schedule'): ChildProcess {
    // A process group of its own, to stop the schedule together with its sleep.
    return spawn('sh', [SCRIPT, command], {
      env: env(),
      stdio: 'ignore',
      detached: true,
    });
  }

  const exitCode = (child: ChildProcess) =>
    new Promise<number | null>((resolve) => child.on('exit', resolve));

  async function until(condition: () => boolean): Promise<void> {
    while (!condition()) await setTimeout(20);
  }

  function backupFrom(hoursAgo: number): string {
    const name = `hookrelay-from-${hoursAgo}-hours-ago.dump`;
    writeFileSync(join(folder, name), 'old');
    const then = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
    utimesSync(join(folder, name), then, then);
    return name;
  }

  const files = () => readdirSync(folder).sort();

  it('writes a dump that only its owner can read', () => {
    expect(run('now')).toBe(0);

    expect(files()).toEqual([
      expect.stringMatching(/^hookrelay-\d{8}-\d{6}\.dump$/),
    ]);
    expect(statSync(join(folder, files()[0])).mode & 0o777).toBe(0o600);
  });

  it('lets a second backup wait for the first one', async () => {
    // pg_dump writes its file and then stays until the test lets it go, as a
    // dump of a big database would.
    const go = join(bin, 'go');
    tool(
      'pg_dump',
      `for a in "$@"; do case $a in --file=*) echo dump >"\${a#--file=}";; esac; done
while [ ! -e '${go}' ]; do sleep 0.02; done`,
    );

    const first = exitCode(start('now'));
    await until(() => files().some((name) => name.endsWith('.partial')));
    const second = exitCode(start('now'));
    await setTimeout(500); // time for the second one to get as far as it can
    writeFileSync(go, '');

    expect([await first, await second]).toEqual([0, 0]);
  });

  it('lets go of the lock between the backups of the schedule', async () => {
    const schedule = start('schedule');
    try {
      await until(() => files().some((name) => name.endsWith('.dump')));

      // The schedule now sleeps for ten minutes, and `now` must not.
      expect(run('now')).toBe(0);
    } finally {
      process.kill(-schedule.pid!, 'SIGKILL');
    }
  });

  it('keeps a week, and deletes what is older', () => {
    backupFrom(8 * 24);
    const sixDaysOld = backupFrom(6 * 24);

    expect(run('now')).toBe(0);

    expect(files()).toEqual([
      expect.stringMatching(/^hookrelay-\d{8}-\d{6}\.dump$/),
      sixDaysOld,
    ]);
  });

  it.each([
    ['pg_dump fails', 'pg_dump'],
    ['the dump cannot be read back', 'pg_restore'],
  ])('keeps the old backups and nothing new when %s', (_case, broken) => {
    const old = backupFrom(8 * 24);
    tool(broken, 'exit 1');

    expect(run('now')).not.toBe(0);

    expect(files()).toEqual([old]);
  });

  it('removes the half-loaded database when a restore fails', () => {
    // Stand-ins that note what they are asked to do, and a dump that is broken.
    const calls = join(bin, 'calls');
    tool('createdb', `echo "createdb $*" >>'${calls}'`);
    tool('dropdb', `echo "dropdb $*" >>'${calls}'`);
    tool('pg_isready', 'exit 0');
    tool('psql', 'echo 0'); // nothing is connected to the database
    tool('pg_restore', 'exit 1');

    const restore = () =>
      execFileSync('sh', [SCRIPT, 'restore', backupFrom(1)], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          BACKUP_FOLDER: folder,
          PGDATABASE: 'hookrelay',
        },
        stdio: 'ignore',
      });
    expect(restore).toThrow();

    expect(readFileSync(calls, 'utf8').trim().split('\n').slice(-2)).toEqual([
      'createdb restoring',
      'dropdb --if-exists restoring',
    ]);
  });

  it('is unhealthy once the newest backup is more than an hour late', () => {
    expect(run('check')).not.toBe(0); // none at all

    backupFrom(26);
    expect(run('check')).not.toBe(0);

    backupFrom(24);
    expect(run('check')).toBe(0);
  });
});
