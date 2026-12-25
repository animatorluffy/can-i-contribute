#!/usr/bin/env node
import { run } from '../src/cli.js';
import { asciiStream, needsAscii } from '../src/plain.js';

const argv = process.argv.slice(2);
// Agent mode talks JSON-RPC with a program that reads UTF-8, so it is left as it is.
const agent = argv.includes('--mcp');
const json = argv.includes('--json');
const output = (stream, asJson) => (!agent && needsAscii(stream) ? asciiStream(stream, { json: asJson }) : stream);

run(argv, { stdout: output(process.stdout, json), stderr: output(process.stderr, false) }).then(
  (code) => {
    process.exitCode = code;
    // The guard must not hold up a push: stop anything still running, like a slow download.
    if (argv[0] === 'guard') setTimeout(() => process.exit(), 300).unref();
  },
  (error) => {
    process.stderr.write(`Unexpected error: ${error.message}\n`);
    process.exitCode = 1;
  },
);
