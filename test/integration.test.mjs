import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPlugin } from '../lib/plugin.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '..')
const enabled = process.env.COMSOL_AGENT_INTEGRATION === '1'
const comsolHome = process.env.COMSOL_HOME || undefined

test(
  'real COMSOL: create, validate, evaluate, modify, run, export, sweep, resume and cancel',
  { skip: !enabled, timeout: 20 * 60 * 1000 },
  async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-integration-'))
    const plugin = createPlugin(null, {
      workspaceRoot,
      comsolHome,
      maxConcurrentJobs: 1,
      maxSweepCombinations: 6,
      defaultTimeoutSec: 600,
    })
    const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
    const call = (name, args) => tools.get(name).execute(args, {})

    try {
      const environment = await call('comsol_check_environment', { deep: true })
      assert.equal(environment.ok, true)
      assert.equal(environment.comsol.found, true)
      assert.ok(environment.comsol.version)
      assert.ok(environment.compatibility?.status)
      assert.equal(environment.deepProbe?.result?.licenseCheckout, 'ok')

      // Validate the bundled demo model read-only
      const demoModel = path.join(REPO_ROOT, 'examples', 'coaxial_conical_gap_demo.mph')
      if (fs.existsSync(demoModel)) {
        const demoVal = await call('comsol_validate_model', { modelPath: demoModel })
        assert.equal(demoVal.ok, true)
        assert.equal(demoVal.modelOpen.ok, true)
      }

      const created = await call('comsol_create_model', {
        template: 'rf_coax_air',
        name: 'integration_coax',
        solve: true,
        meshSize: 5,
        timeoutSec: 600,
      })
      assert.equal(created.ok, true)
      assert.ok(fs.existsSync(created.outputPath))
      const modelPath = created.outputPath

      const validated = await call('comsol_validate_model', { modelPath })
      assert.equal(validated.ok, true)
      assert.equal(validated.modelOpen.ok, true)
      assert.ok(validated.modelOpen.model.physics.length > 0)

      const s11 = await call('comsol_evaluate_results', {
        modelPath,
        expressions: ['ewfd.S11'],
        kind: 'global',
      })
      assert.equal(s11.ok, true)
      const s11Value = s11.evaluations[0].values[0].real[0][0]
      assert.ok(Number.isFinite(s11Value))

      // Point evaluation (verifies N x D -> D x N coordinate transpose fix)
      const pointEval = await call('comsol_evaluate_results', {
        modelPath,
        expressions: ['ewfd.normE'],
        kind: 'point',
        coordinates: [
          [5.0, 10.0],
          [6.5, 10.0],
          [8.0, 10.0],
        ],
      })
      assert.equal(pointEval.ok, true)
      const pointVals = pointEval.evaluations[0].values[0].real[0]
      assert.equal(pointVals.length, 3)
      for (const v of pointVals) assert.ok(Number.isFinite(v) && v > 0)

      // Volume integral + uniformity together
      const volUniform = await call('comsol_evaluate_results', {
        modelPath,
        expressions: ['ewfd.normE'],
        kind: 'volume_integral',
        selection: [1],
        uniformity: true,
      })
      assert.equal(volUniform.ok, true)
      assert.ok(volUniform.evaluations.some((e) => e.kind === 'volume_integral'))
      assert.ok(Number.isFinite(volUniform.uniformity?.[0]?.uniformity))

      // Line evaluation + uniformity
      const lineUniform = await call('comsol_evaluate_results', {
        modelPath,
        expressions: ['ewfd.normE'],
        kind: 'line',
        start: [4.5, 10],
        end: [9, 10],
        points: 10,
        uniformity: true,
      })
      assert.equal(lineUniform.ok, true)
      assert.equal(lineUniform.uniformity?.[0]?.scope, 'line')
      assert.ok(Number.isFinite(lineUniform.uniformity?.[0]?.uniformity))

      // Parameter edit + allowNewParams=true verification
      const modified = await call('comsol_set_parameters', {
        modelPath,
        params: { freq: '2.40[GHz]', custom_probe_len: '12.5[mm]' },
        allowNewParams: true,
        timeoutSec: 300,
      })
      assert.equal(modified.ok, true)
      assert.equal(modified.allVerified, true)
      assert.ok(fs.existsSync(modified.outputPath))

      const run = await call('comsol_run_model', {
        modelPath: modified.outputPath,
        study: 'std1',
        solve: true,
        wait: true,
        timeoutSec: 300,
      })
      assert.equal(run.ok, true)
      assert.equal(run.status, 'succeeded')
      assert.ok(fs.existsSync(run.outputPath))

      // Export all kinds including samples (verifies transpose) and integral unit column
      const exported = await call('comsol_export_results', {
        modelPath,
        sParameters: true,
        tableExpressions: ['ewfd.S11'],
        fieldImages: [{ expr: 'ewfd.normE', filename: 'integration_field.png' }],
        lines: [{ exprs: ['ewfd.normE'], start: [4.5, 10], end: [9, 10], points: 10, filename: 'integration_line.csv' }],
        samples: [
          {
            exprs: ['ewfd.normE'],
            coordinates: [
              [5.0, 10.0],
              [6.5, 10.0],
              [8.0, 10.0],
            ],
            filename: 'integration_samples.csv',
          },
        ],
        integrals: [{ exprs: ['ewfd.normE'], evalKind: 'volume_integral', selection: [1], filename: 'integration_integral.csv' }],
        timeoutSec: 300,
      })
      assert.equal(exported.ok, true)
      for (const item of exported.fileChecks) {
        assert.equal(item.ok, true, `${item.kind} export failed: ${JSON.stringify(item.error)}`)
        assert.ok(fs.existsSync(item.path))
        assert.ok(fs.statSync(item.path).size > 0)
      }
      const samplesCheck = exported.fileChecks.find((i) => i.kind === 'samples')
      assert.equal(samplesCheck.rows, 3)
      const integralCsv = fs.readFileSync(
        exported.fileChecks.find((i) => i.kind === 'integral').path,
        'utf8',
      )
      assert.match(integralCsv.split(/\r?\n/)[0], /unit/)

      const sweep = await call('comsol_parameter_sweep', {
        modelPath,
        parameters: { freq: ['2.40[GHz]', '2.50[GHz]'] },
        study: 'std1',
        confirm: true,
        wait: true,
        timeoutSec: 300,
      })
      assert.equal(sweep.ok, true)
      assert.equal(sweep.status, 'succeeded')
      assert.equal(sweep.result.succeeded, 2)
      assert.equal(sweep.result.failed, 0)
      assert.ok(sweep.summaryCsv && fs.existsSync(sweep.summaryCsv))
      for (const item of sweep.result.results) {
        assert.equal(item.status, 'succeeded')
        assert.ok(fs.existsSync(item.outputPath))
      }

      // Resume completed sweep should skip all combinations cleanly
      const resumed = await call('comsol_parameter_sweep', {
        modelPath,
        parameters: { freq: ['2.40[GHz]', '2.50[GHz]'] },
        study: 'std1',
        resumeJobId: sweep.jobId,
        confirm: true,
        wait: true,
        timeoutSec: 300,
      })
      assert.equal(resumed.ok, true)
      assert.equal(resumed.result.succeeded, 2)

      // Async start + real cancellation
      const asyncRun = await call('comsol_run_model', {
        modelPath,
        study: 'std1',
        solve: true,
        wait: false,
        timeoutSec: 300,
      })
      assert.equal(asyncRun.ok, true)
      const cancelResp = await call('comsol_cancel_job', { jobId: asyncRun.jobId, reason: 'integration test cancel' })
      assert.equal(cancelResp.ok, true)
      const settledCancel = await plugin.jobs.waitFor(asyncRun.jobId, 15_000)
      assert.equal(settledCancel.status, 'cancelled')

      const log = await call('comsol_read_log', { jobId: sweep.jobId })
      assert.equal(log.ok, true)
      assert.equal(typeof log.analysis.conclusion, 'string')
      assert.ok(log.analysis.lineCount > 0)

      console.log(`integration evidence: version=${environment.comsol.version} compat=${environment.compatibility.status}`)
      console.log(`integration evidence: S11(2.45GHz)=${s11Value}`)
      console.log(`integration evidence: pointNormE=${pointVals.map((v) => v.toFixed(2)).join(',')}`)
      console.log(`integration evidence: sweep=${sweep.result.succeeded}/${sweep.result.combinations}`)
      console.log(`integration evidence: cancel=${settledCancel.status}`)
    } finally {
      plugin.dispose()
      if (process.env.COMSOL_AGENT_KEEP_TMP !== '1') {
        fs.rmSync(workspaceRoot, { recursive: true, force: true })
      }
    }
  },
)
