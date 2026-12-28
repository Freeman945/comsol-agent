import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  loadConfig,
  detectComsolHomes,
  versionScore,
  resolveComsolLayout,
  evaluateComsolCompatibility,
  PLUGIN_NAME,
} from '../lib/config.js'
import { analyzeLog } from '../lib/logs.js'
import { decodeBuffer } from '../lib/decode.js'
import { normalizeParams } from '../lib/schema.js'
import {
  safeFilename,
  isSubPath,
  assertInsideRoots,
  assertSafeJobId,
  assertSafeExportFilename,
  assertOutputMphPath,
} from '../lib/paths.js'
import { startProcess } from '../lib/process.js'
import { JobManager } from '../lib/jobs.js'
import { createPlugin } from '../lib/plugin.js'

test('loadConfig creates an isolated workspace and honours explicit roots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-unit-'))
  try {
    const config = loadConfig({
      workspaceRoot: root,
      comsolHome: 'D:/definitely/not/a/comsol/install',
      allowedRoots: [path.join(root, 'extra')],
      maxConcurrentJobs: 1,
    })
    assert.equal(config.workspaceRoot, path.resolve(root))
    assert.equal(config.comsolHome, null, 'a non-COMSOL home must not be accepted')
    assert.equal(config.comsolHomeInvalid, true)
    assert.equal(config.comsolHomeSource, 'config-invalid')
    assert.ok(config.allowedRoots.includes(path.resolve(root)))
    assert.ok(fs.existsSync(config.jobsDir))
    assert.ok(fs.existsSync(config.exportsDir))
    assert.equal(PLUGIN_NAME, '@local/comsol-agent')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('detectComsolHomes returns a structured candidate list', () => {
  const result = detectComsolHomes()
  assert.ok(Array.isArray(result.candidates))
  assert.ok(result.home === null || typeof result.home === 'string')
  assert.ok(typeof result.source === 'string')
  assert.ok(Array.isArray(result.envWarnings))
})

test('path containment rejects writes outside the workspace', () => {
  const root = path.resolve(os.tmpdir(), 'comsol-agent-root')
  const inside = path.join(root, 'a', 'b.mph')
  const outside = path.resolve(os.tmpdir(), 'elsewhere', 'b.mph')
  assert.equal(isSubPath(root, inside), true)
  assert.equal(isSubPath(root, outside), false)
  assert.equal(assertInsideRoots(inside, [root]), inside)
  assert.throws(() => assertInsideRoots(outside, [root]), /OUTPUT_OUTSIDE_WORKSPACE/)
})

test('safeFilename keeps useful characters and strips unit brackets', () => {
  assert.equal(safeFilename('2.40[GHz]'), '2.40_GHz_')
  assert.equal(safeFilename('model.mph'), 'model')
  assert.equal(safeFilename('', 'fallback'), 'fallback')
})

test('normalizeParams converts finite numbers and rejects non-scalars', () => {
  const out = normalizeParams({ a: 1, b: '2[mm]', c: { nested: true }, d: Number.NaN })
  assert.deepEqual(out, { a: '1', b: '2[mm]' })
  assert.equal(normalizeParams(null), undefined)
})

test('decodeBuffer handles UTF-8 and GBK without corrupting ASCII', () => {
  const utf8 = Buffer.from('COMSOL 中文测试', 'utf8')
  assert.equal(decodeBuffer(utf8), 'COMSOL 中文测试')
  const gbk = Buffer.from([0x43, 0x4f, 0x4d, 0x53, 0x4f, 0x4c, 0x20, 0xd6, 0xd0, 0xce, 0xc4])
  assert.equal(decodeBuffer(gbk), 'COMSOL 中文')
})

test('analyzeLog classifies preview files as fatal', () => {
  const text = [
    'COMSOL_BRIDGE_ERROR MODEL_LOAD_FAILED',
    'Exception: This is a COMSOL Application Libraries preview file.',
  ].join('\n')
  const analysis = analyzeLog(text, { id: 'j1', status: 'failed', error: { code: 'PREVIEW', message: 'preview' } })
  assert.ok(analysis.categories.some((c) => c.id === 'preview_model'))
  assert.match(analysis.conclusion, /failed|preview/i)
  assert.equal(analysis.markers.bridge_error, true)
})

test('analyzeLog reports mesh and license evidence without overclaiming', () => {
  const text = [
    'COMSOL 6.2',
    'License checkout failed for COMSOL Multiphysics',
    'Failed to set mesh size automatically',
  ].join('\n')
  const analysis = analyzeLog(text, { id: 'j2', status: 'failed' })
  assert.ok(analysis.categories.some((c) => c.id === 'license'))
  assert.ok(analysis.categories.some((c) => c.id === 'mesh'))
  assert.match(analysis.conclusion, /fatal|license/i)
  assert.match(analysis.uncertainty, /heuristic/i)
})

test('analyzeLog says nothing was proven when no signature is present', () => {
  const analysis = analyzeLog('MODEL_LOADED=x\nBRIDGE_RESULT=result.json\n', { id: 'j3', status: 'succeeded' })
  assert.equal(analysis.categories.length, 0)
  assert.match(analysis.conclusion, /not a physics validation/i)
})

test('analyzeLog ignores benign zero-error lines in clean logs', () => {
  const text = 'MODEL_LOADED=x\nCompleted with 0 errors, coorderr=off, error=null\nBRIDGE_RESULT=result.json\n'
  const analysis = analyzeLog(text, { id: 'j4', status: 'succeeded' })
  assert.equal(analysis.categories.length, 0)
})

test('versionScore ranks COMSOL Multiphysics directories accurately', () => {
  assert.ok(versionScore('C:/COMSOL63/Multiphysics') > versionScore('D:/COMSOL62/Multiphysics'))
  assert.ok(versionScore('D:/COMSOL62/Multiphysics') > versionScore('D:/COMSOL61/Multiphysics'))
  assert.equal(versionScore('D:/COMSOL62/Multiphysics'), versionScore('C:/Program Files/COMSOL/COMSOL 6.2/Multiphysics'))
  assert.ok(versionScore('D:/COMSOL62/Multiphysics') > versionScore('D:/COMSOL56/Multiphysics'))
})

test('evaluateComsolCompatibility classifies versions and platforms honestly', () => {
  const v62 = evaluateComsolCompatibility('6.2.0.290', 'win32', 'x64')
  assert.equal(v62.status, 'verified')
  assert.equal(v62.platformSupport, 'verified')

  const v63 = evaluateComsolCompatibility('6.3.0.100', 'win32', 'x64')
  assert.equal(v63.status, 'compatible-unverified')

  const v56 = evaluateComsolCompatibility('5.6.0.401', 'linux', 'x64')
  assert.equal(v56.status, 'unsupported-or-legacy')
  assert.equal(v56.platformSupport, 'experimental-unverified')

  const unknown = evaluateComsolCompatibility(null, 'win32', 'x64')
  assert.equal(unknown.status, 'unknown')
})

test('resolveComsolLayout returns platform-specific paths and separators', () => {
  const win = resolveComsolLayout('D:/COMSOL62/Multiphysics', 'win32', 'x64')
  assert.equal(win.classpathSep, ';')
  assert.ok(win.executables.batch.endsWith('comsolbatch.exe'))

  const lin = resolveComsolLayout('/usr/local/comsol62/multiphysics', 'linux', 'x64')
  assert.equal(lin.classpathSep, ':')
  assert.equal(lin.archDir, 'glnxa64')
  assert.ok(lin.executables.batch.endsWith('comsolbatch'))
})

test('loadConfig validates javaHeap and guards against NaN numeric limits', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-cfg-'))
  try {
    assert.throws(
      () => loadConfig({ workspaceRoot: root, comsolHome: 'D:/nonexistent', javaHeap: '-Xmx4g -Dfoo=bar' }),
      /INVALID_CONFIG/,
    )
    const cfg = loadConfig({
      workspaceRoot: root,
      comsolHome: 'D:/nonexistent',
      maxConcurrentJobs: 'not-a-number',
      defaultTimeoutSec: Number.NaN,
      maxSweepCombinations: -5,
      javaHeap: '-Xmx4g',
    })
    assert.equal(cfg.maxConcurrentJobs, 1)
    assert.equal(cfg.defaultTimeoutSec, 600)
    assert.equal(cfg.maxSweepCombinations, 1)
    assert.equal(cfg.javaHeap, '-Xmx4g')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('assertSafeJobId, assertSafeExportFilename, and assertOutputMphPath block unsafe inputs', () => {
  assert.equal(assertSafeJobId('job-20261227-120000-001-abc123'), 'job-20261227-120000-001-abc123')
  for (const bad of ['', '../escape', 'a/b', 'a\\b', '..', 'job with space']) {
    assert.throws(() => assertSafeJobId(bad), /INVALID_JOB_ID/)
  }

  assert.equal(assertSafeExportFilename('field_1.png', 'default.png'), 'field_1.png')
  assert.equal(assertSafeExportFilename(undefined, 'default.png'), 'default.png')
  for (const bad of ['../evil.png', 'sub/a.csv', 'a\\b.csv', 'bad:name.csv', 'CON.csv', 'trail.', ' leading.png']) {
    assert.throws(() => assertSafeExportFilename(bad, 'fallback.csv'), /INVALID_FILENAME/)
  }

  assert.throws(() => assertOutputMphPath('D:/tmp/not_a_model.txt'), /INVALID_OUTPUT_PATH/)
})

test('startProcess handles timeout, cancellation, and streamed multi-byte UTF-8', async () => {
  // Multi-byte UTF-8 streamed across small chunks
  let streamed = ''
  const utf8Handle = startProcess(
    process.execPath,
    ['-e', "const b = Buffer.from('COMSOL 仿真测试输出\\n', 'utf8'); process.stdout.write(b.subarray(0, 10)); setTimeout(() => process.stdout.write(b.subarray(10)), 20);"],
    {
      timeoutMs: 10_000,
      onStdout: (chunk) => {
        streamed += chunk
      },
    },
  )
  const utf8Res = await utf8Handle.promise
  assert.equal(utf8Res.code, 0)
  assert.equal(streamed.trim(), 'COMSOL 仿真测试输出')
  assert.equal(utf8Res.stdout.trim(), 'COMSOL 仿真测试输出')

  // Timeout kills process cleanly
  const timeoutHandle = startProcess(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    { timeoutMs: 1000, killGraceMs: 1000 },
  )
  const timeoutRes = await timeoutHandle.promise
  assert.equal(timeoutRes.timedOut, true)
  assert.equal(timeoutRes.cancelled, false)

  // Cancellation kills process cleanly and waits for exit
  const cancelHandle = startProcess(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    { timeoutMs: 30_000, killGraceMs: 1500 },
  )
  setTimeout(() => cancelHandle.kill('unit-cancel'), 120)
  const cancelRes = await cancelHandle.promise
  assert.equal(cancelRes.cancelled, true)
})

test('JobManager enforces serial queue, safe job ids, and queued/running cancellation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-jm-'))
  try {
    const config = loadConfig({ workspaceRoot: root, comsolHome: 'D:/nonexistent', maxConcurrentJobs: 1 })
    const jm = new JobManager(config)

    assert.equal(jm.get('../outside'), null)
    assert.equal(jm.cancel('../outside').error?.code, 'INVALID_JOB_ID')

    let releaseFirst
    const firstGate = new Promise((r) => {
      releaseFirst = r
    })
    const j1 = jm.create({ kind: 'test', title: 'first' })
    const j2 = jm.create({ kind: 'test', title: 'second' })

    jm.enqueue(j1, async ({ signal }) => {
      await Promise.race([
        firstGate,
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
      ])
      return { ok: !signal.aborted, status: signal.aborted ? 'cancelled' : 'succeeded', result: { step: 1 } }
    })
    jm.enqueue(j2, async () => ({ ok: true, status: 'succeeded', result: { step: 2 } }))

    // Cancel queued j2 before j1 finishes
    const cancelQueued = jm.cancel(j2.id)
    assert.equal(cancelQueued.ok, true)
    assert.equal(cancelQueued.job.status, 'cancelled')
    assert.equal(cancelQueued.job.progress.phase, 'cancelled')

    // Cancel running j1
    const cancelRunning = jm.cancel(j1.id)
    assert.equal(cancelRunning.ok, true)
    const settled1 = await jm.waitFor(j1.id, 5000)
    assert.equal(settled1.status, 'cancelled')
    releaseFirst()
    jm.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('tool argument validation rejects invalid parameters, paths, and options before invoking COMSOL', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-tools-'))
  const plugin = createPlugin(null, { workspaceRoot: root, comsolHome: 'D:/nonexistent', maxSweepCombinations: 2 })
  const tools = new Map(plugin.tools.map((t) => [t.name, t]))
  const call = (name, args) => tools.get(name).execute(args, {})
  const dummyMph = path.join(root, 'models', 'dummy.mph')
  fs.writeFileSync(dummyMph, 'dummy-mph-content', 'utf8')

  try {
    await assert.rejects(
      () => call('comsol_validate_model', { modelPath: dummyMph, workingDir: os.tmpdir(), openCheck: false }),
      /OUTPUT_OUTSIDE_WORKSPACE/,
    )
    await assert.rejects(
      () => call('comsol_create_model', { template: 'not_a_template' }),
      /UNKNOWN_TEMPLATE/,
    )
    await assert.rejects(
      () => call('comsol_create_model', { template: 'rf_coax_air', meshSize: 12 }),
      /INVALID_NUMBER/,
    )
    await assert.rejects(
      () => call('comsol_create_model', { template: 'rf_coax_air', outputPath: path.join(root, 'models', 'bad.txt') }),
      /INVALID_OUTPUT_PATH/,
    )
    await assert.rejects(
      () => call('comsol_create_model', { template: 'rf_coax_air', outputPath: dummyMph, overwrite: false }),
      /OUTPUT_EXISTS/,
    )
    await assert.rejects(
      () => call('comsol_set_parameters', { modelPath: dummyMph, params: { freq: '' } }),
      /INVALID_PARAMS/,
    )
    await assert.rejects(
      () => call('comsol_set_parameters', { modelPath: dummyMph, params: { freq: '2.45[GHz]' }, outputPath: dummyMph }),
      /WOULD_OVERWRITE_INPUT/,
    )
    await assert.rejects(
      () => call('comsol_run_model', { modelPath: dummyMph, engine: 'invalid_engine' }),
      /INVALID_ENGINE/,
    )
    await assert.rejects(
      () => call('comsol_parameter_sweep', { modelPath: dummyMph, parameters: {} }),
      /MISSING_PARAMETERS/,
    )
    await assert.rejects(
      () => call('comsol_parameter_sweep', { modelPath: dummyMph, parameters: { freq: [null] } }),
      /INVALID_SWEEP_VALUES/,
    )
    const needsConfirm = await call('comsol_parameter_sweep', {
      modelPath: dummyMph,
      parameters: { freq: ['2.4[GHz]', '2.45[GHz]', '2.5[GHz]'] },
    })
    assert.equal(needsConfirm.ok, false)
    assert.equal(needsConfirm.status, 'confirmation_required')
    await assert.rejects(
      () => call('comsol_parameter_sweep', {
        modelPath: dummyMph,
        parameters: { freq: ['2.4[GHz]'] },
        resumeJobId: '../bad',
      }),
      /INVALID_JOB_ID/,
    )
    await assert.rejects(
      () => call('comsol_parameter_sweep', {
        modelPath: dummyMph,
        parameters: { freq: ['2.4[GHz]'] },
        resumeJobId: 'job-does-not-exist',
      }),
      /RESUME_JOB_NOT_FOUND/,
    )
    await assert.rejects(
      () => call('comsol_evaluate_results', { modelPath: dummyMph, expressions: ['ewfd.S11'], kind: 'global', uniformity: true }),
      /INVALID_UNIFORMITY_KIND/,
    )
    await assert.rejects(
      () => call('comsol_evaluate_results', { modelPath: dummyMph, expressions: ['ewfd.normE'], kind: 'line', start: [0, 0], end: [1, 2, 3] }),
      /INVALID_COORDINATES/,
    )
    await assert.rejects(
      () => call('comsol_evaluate_results', { modelPath: dummyMph, expressions: ['ewfd.normE'], kind: 'point', coordinates: [[1, 2], [3, 4, 5]] }),
      /INVALID_COORDINATES/,
    )
    await assert.rejects(
      () => call('comsol_export_results', { modelPath: dummyMph }),
      /NO_EXPORT_ITEMS/,
    )
    await assert.rejects(
      () => call('comsol_export_results', {
        modelPath: dummyMph,
        fieldImages: [{ expr: 'ewfd.normE', filename: '../evil.png' }],
      }),
      /INVALID_FILENAME/,
    )
    await assert.rejects(
      () => call('comsol_export_results', {
        modelPath: dummyMph,
        fieldImages: [
          { expr: 'ewfd.normE', filename: 'dup.png' },
          { expr: 'ewfd.normE', filename: 'dup.png' },
        ],
      }),
      /DUPLICATE_FILENAME/,
    )
    await assert.rejects(
      () => call('comsol_read_log', { jobId: '../bad' }),
      /INVALID_JOB_ID/,
    )

    // Verify truncated UTF-8 log read does not corrupt Chinese characters
    const logJob = plugin.jobs.create({ kind: 'test', title: 'utf8 log' })
    const bigChinese = `${'中文日志行 COMSOL 测试\n'.repeat(200)}BRIDGE_RESULT=result.json\n`
    fs.writeFileSync(logJob.logPath, bigChinese, 'utf8')
    const logResp = await call('comsol_read_log', { jobId: logJob.id, maxBytes: 1025 })
    assert.equal(logResp.ok, true)
    assert.equal(logResp.truncated, true)
    assert.ok(logResp.analysis.tail.includes('中文日志行 COMSOL 测试'))
    assert.equal(logResp.analysis.tail.includes('\uFFFD'), false)
  } finally {
    plugin.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
