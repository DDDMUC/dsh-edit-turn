import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { Worker } from 'node:worker_threads'
import { encodeLog, readLogAsync } from '../tools/compact-session.mjs'
import { loadHostLibs } from '../tools/lib/host-libs.mjs'
import { verifyLog } from '../tools/verify-session-log.mjs'

const header = { type: 'session', id: 'session-test', version: 4, isSeeded: false, createdAt: 1, delegationDepth: 0 }
const user = { seq: 0, type: 'user/message', time: 2, surfaceOp: 'append', data: {
  id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sample' }],
} }
const valid = [
  { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, time: 2, type: 'step/start', data: { turn: 1, step: 1 } },
  { seq: 2, time: 3, type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sample' }] } } },
]

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-host-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeLog(header, valid))
  return file
}

function validators() {
  return {
    session: { KNOWN_SESSION_EVENT_TYPES: new Set(['user/message']), adoptSessionEvent() {} },
    sessionStore: { validateSessionLog() {}, foldSurface: () => ({ nodes: [0] }) },
    formatV3ToV4: {
      restoreReleasedV4Artifact() {},
      releasedV4SessionFormatCodec: { createDecoder: () => ({ decodeRow() {}, finish() {} }) },
    },
    messageProjections: [{ type: 'image/offload' }],
  }
}

test('missing session validators fail closed; never mutate the host event registry', async (t) => {
  const file = fixture(t)
  for (const key of ['validateSessionLog', 'foldSurface']) {
    const libs = validators()
    delete libs.sessionStore[key]
    const verdict = await verifyLog(file, { libs })
    assert.equal(verdict.ok, false)
    assert.match(verdict.checks.filter(c => !c.ok).map(c => c.detail).join(), new RegExp(key))
    assert.deepEqual([...libs.session.KNOWN_SESSION_EVENT_TYPES], ['user/message'])
  }
})

test('restore validation receives the actual inherited count and the same host projections as surface folding', async (t) => {
  const file = fixture(t)
  const libs = validators()
  const events = [...valid, { seq: 3, type: 'session/end-seed', time: 4, data: { inherited: true } }]
  fs.writeFileSync(file, encodeLog({ ...header, isSeeded: true }, events))
  const validate = t.mock.method(libs.sessionStore, 'validateSessionLog')
  const fold = t.mock.method(libs.sessionStore, 'foldSurface')
  const verdict = await verifyLog(file, { libs })
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks))
  assert.equal(verdict.visible, 1)
  const [meta, seed, inherited, mode, projections] = validate.mock.calls[0].arguments
  assert.equal(meta.id, header.id)
  assert.deepEqual(seed, events)
  assert.equal(inherited, 3)
  assert.equal(mode, 'restore')
  assert.equal(projections, libs.messageProjections)
  assert.equal(fold.mock.calls[0].arguments[1], projections)
  libs.sessionStore.validateSessionLog = () => { throw new Error('host rejected settlement') }
  assert.equal((await verifyLog(file, { libs })).ok, false)
})

test('strict validation and maintenance reject junk between frames and invalid UTF-8', async (t) => {
  const file = fixture(t)
  const prefix = fs.readFileSync(file)
  const next = zlib.zstdCompressSync(Buffer.from('\n'))
  for (const suffix of [Buffer.from('!'), Buffer.concat([Buffer.from('!'), next]),
    zlib.zstdCompressSync(Buffer.concat([Buffer.from('{"x":"'), Buffer.from([255]), Buffer.from('"}\n')]))]) {
    fs.writeFileSync(file, Buffer.concat([prefix, suffix]))
    await assert.rejects(readLogAsync(file))
    const result = await verifyLog(file, { libs: validators() })
    assert.equal(result.ok, false)
    assert.notEqual(result.corruptionConfirmed, true)
  }
})

test('malformed JSONL cannot pass by silently dropping a row', async (t) => {
  const file = fixture(t)
  fs.appendFileSync(file, zlib.zstdCompressSync(Buffer.from('{broken\n')))
  assert.equal((await verifyLog(file, { libs: validators() })).ok, false)
})

test('Desktop: installed validator accepts a real v4 row in main and worker; invalid settlement fails', {
  skip: !process.versions.electron,
}, async (t) => {
  const file = fixture(t)
  const libs = await loadHostLibs()
  assert.equal(typeof libs.sessionStore.validateSessionLog, 'function')
  assert.equal(libs.messageProjections.length, 1)
  const verdict = await verifyLog(file, { libs })
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks))
  assert.equal(verdict.visible, 1)
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.url).then(m => m.verifyLog(workerData.file)).then(v => parentPort.postMessage(v))
  `, { eval: true, workerData: { file, url: new URL('../tools/verify-session-log.mjs', import.meta.url).href } })
  t.after(() => worker.terminate())
  const checked = await new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`worker exited: ${code}`)))
  })
  assert.deepEqual(checked, verdict)
  fs.writeFileSync(file, encodeLog(header, [{ ...user, data: { ...user.data, id: '' } }]))
  const invalid = await verifyLog(file, { libs })
  assert.equal(invalid.ok, false)
  assert.match(invalid.checks.find(c => c.name === '装载').detail, /identified message/)
})
