import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const output = path.join(root, 'dist', 'weixin-clawbot')
const files = [
  'orca-plugin.json',
  'LICENSE',
  'README.md',
  'assets/qr-demo.png',
  'skills/orca-weixin/SKILL.md',
  'bin/orca-weixin.mjs',
  'src/worker.ts',
  'src/panel.tsx',
  'src/panel.check.ts',
  'src/bridge.ts',
  'src/state.ts',
  'src/protocol.ts',
  'src/ilink.ts',
  'src/routing.ts',
  'src/qrcode.ts'
]
for (const file of files) {
  const dest = path.join(output, file)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(path.join(root, file), dest)
}
console.log(output)
