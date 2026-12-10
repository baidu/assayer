#!/usr/bin/env -S npx tsx
const argv = process.argv.slice(2);

if (argv[0] === 'iter') {
  const { runIterCli } = await import('./iter/cli.js');
  await runIterCli(argv.slice(1));
} else {
  console.error('usage: evo iter <list | suggest | run | serve | ...>');
  process.exit(2);
}
export {};
