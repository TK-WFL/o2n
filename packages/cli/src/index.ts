#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeError } from './errors.js';
import { createProgram } from './program.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf-8')) as { version: string };

createProgram(pkg.version)
  .parseAsync(process.argv)
  .catch((err) => {
    console.error(`エラー: ${describeError(err)}`);
    process.exitCode = 2;
  });
