import { execFileSync } from 'node:child_process';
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

  /** The exit code of `backup.sh <command>`. */
  function run(command: 'now' | 'check'): number {
    try {
      execFileSync('sh', [SCRIPT, command], {
        env: { PATH: `${bin}:${process.env.PATH}`, BACKUP_FOLDER: folder },
        stdio: 'ignore',
      });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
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
