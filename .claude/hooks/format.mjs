// Claude Code PostToolUse hook (see ../settings.json): formats the file that an
// Edit or Write just changed. It always exits 0, so it can't fail an edit.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

// The files that `npm run format:check` covers (and so CI). Change both together.
const CHECKED = [
  /^(src|test|scripts)\/.*\.ts$/,
  /^dashboard\/(app|lib|components)\/.*\.tsx?$/,
];

// The top folder of the checkout holding `dir`, and the git directory behind it,
// which a repository's main checkout and all of its worktrees share.
function checkoutOf(dir) {
  const git = spawnSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  if (git.status !== 0) return undefined;
  const [root, gitDir] = git.stdout.split('\n');
  return { root, gitDir };
}

function format(filePath) {
  // Follows symlinks, so a link can't lead us out of the repo. Throws if the
  // file is gone.
  const file = realpathSync(filePath);

  // Ask about the edited file, not the project directory: a session often edits
  // files in another worktree than the one it started in.
  const checkout = checkoutOf(dirname(file));
  const hookCheckout = checkoutOf(import.meta.dirname);
  if (!checkout || checkout.gitDir !== hookCheckout?.gitDir) return;

  const path = relative(checkout.root, file).split(sep).join('/');
  if (path.startsWith('src/generated/')) return;
  if (!CHECKED.some((pattern) => pattern.test(path))) return;

  const prettier = join(
    checkout.root,
    'node_modules/prettier/bin/prettier.cjs',
  );
  if (!existsSync(prettier)) return;

  // Run from that checkout, so that its config and ignore files apply. The result
  // doesn't matter: a half-written file that doesn't parse is left as it is.
  spawnSync(process.execPath, [prettier, '--write', path], {
    cwd: checkout.root,
    stdio: 'ignore',
  });
}

try {
  // Claude Code sends the tool call as JSON on stdin.
  format(JSON.parse(readFileSync(0, 'utf8')).tool_input.file_path);
} catch {
  // Unexpected input, or the file no longer exists: nothing to format.
}
