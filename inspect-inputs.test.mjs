import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadInputs } from './inspect-inputs.mjs'

test('读取设备来件，保持收件顺序和原始载荷', async () => {
  const { site, events } = await loadInputs()
  assert.deepEqual(Object.keys(site), ["sources", "pipes", "grades", "district"])
  assert.deepEqual(events.map(event => event.receivedAt), [80, 111, 127, 133, 141, 147, 152, 160, 173, 179, 183, 189, 203])
  assert.deepEqual(events.filter(event => event.type === "delivery").map(event => event.payload), [{"id": "r0", "from": 71, "to": 77, "massKg": [33, 39], "profile": "p1"}, {"id": "f0", "from": 92, "to": 108, "massKg": [89, 95], "profile": "p4"}, {"id": "r7", "from": 105, "to": 129, "massKg": [67, 70], "profile": "p1"}, {"id": "r7c", "replaces": "r7", "from": 105, "to": 129, "massKg": [32, 37], "profile": "cal2"}])
})

test('换工作目录仍可查看配套资料', async () => {
  const entry = fileURLToPath(new URL('./inspect-inputs.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).frames, 13)
})

test('坏的设备来件报告具体文件和序号', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'device-input-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'site.json'), '{}')
  await writeFile(join(directory, 'telemetry.json'), '{"events":[{"type":"no-device"}]}')
  await assert.rejects(loadInputs(directory), /telemetry\.json.*第 1 条/u)
})
