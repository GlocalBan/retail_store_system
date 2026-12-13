'use strict';

// Keep node:test's exit status and diagnostics, including split stderr lines.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { userInfo } = require('node:os');
const user = userInfo().username;
const hideUser = new RegExp('\\b' + RegExp.escape(user) + '\\b', 'gi');
const child = spawn(process.execPath, ['--test', ...process.argv.slice(2)], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const [input, output] of [
  [child.stdout, process.stdout],
  [child.stderr, process.stderr],
]) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) =>
    output.write(line.replace(/\b[A-Za-z]:[\\/].*/g, '[local]').replace(hideUser, '[user]') + '\n'),
  );
}
child.once('error', () => {
  process.exitCode = 1;
});
child.once('close', (code) => {
  if (code !== 0) process.exitCode = code ?? 1;
});
