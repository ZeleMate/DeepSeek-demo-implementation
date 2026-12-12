#!/usr/bin/env node
import { upload } from './upload.js'

const [command, dir, flag, bucket] = process.argv.slice(2)
if (command !== 'upload' || dir === undefined || flag !== '--bucket' || bucket === undefined) {
  console.error('usage: lantern upload <dir> --bucket <name>')
  process.exit(2)
}
await upload(dir, bucket)
