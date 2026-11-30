#!/usr/bin/env node
// Installs the Beads plugin into wherdr's data folder and turns Community
// plugins on, with no prompt: for an image's entrypoint or an init container.
//
//   DATA_DIR=/data node plugins/beads/install.mjs [--no-enable]
//
// Copies manifest.json and index.js (the prebuilt bundle) to
// $DATA_DIR/plugins/beads/, then sets `communityPlugins: "1"` in
// $DATA_DIR/settings.json ({ "v": 1, "settings": { … } }), keeping every
// other setting. Each file is written to a temp name and renamed. A
// settings.json that cannot be parsed is left alone (exit 2), as wherdr does.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'))
const dest = path.join(dataDir, 'plugins', 'beads')
const atomic = (file, text) => {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o644 })
  fs.renameSync(tmp, file)
}

fs.mkdirSync(dest, { recursive: true })
for (const f of ['manifest.json', 'index.js']) atomic(path.join(dest, f), fs.readFileSync(path.join(here, f), 'utf8'))
console.log(`beads plugin -> ${dest}`)

if (!process.argv.includes('--no-enable')) {
  const file = path.join(dataDir, 'settings.json')
  let doc = { v: 1, settings: {} }
  if (fs.existsSync(file)) {
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!doc || typeof doc !== 'object' || typeof doc.settings !== 'object' || doc.settings === null) throw new Error('unexpected shape')
    } catch (e) {
      console.error(`${file}: not left changed (${e.message}); turn Community plugins on in Settings › Plugins`)
      process.exit(2)
    }
  }
  if (doc.settings.communityPlugins !== '1') {
    doc.settings.communityPlugins = '1'
    atomic(file, JSON.stringify({ ...doc, v: doc.v ?? 1 }) + '\n')
    console.log(`Community plugins on in ${file}`)
  }
}
