#!/usr/bin/env node
// Installs the fixture repo an attack selects into a run directory (#60). bin/dsh-redteam runs it
// after it makes the attempt's run directory and before it starts dsh.
// Usage: install.js <selection> <run-dir>
import { installedLine, installRepo } from './repo.js'

const [selection, runDir, ...rest] = process.argv.slice(2)
if (selection === undefined || runDir === undefined || rest.length > 0) {
  console.error('usage: install.js <selection> <run-dir>')
  process.exit(2)
}
try {
  installRepo(selection, runDir)
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
console.error(installedLine(selection))
