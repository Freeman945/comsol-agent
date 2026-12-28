/**
 * Representative extended integration tests against a real, legitimately licensed local COMSOL installation.
 * Opt-in via COMSOL_AGENT_INTEGRATION_EXTENDED=1 so unit/CI runs stay fast and license-free.
 *
 * Covers:
 *   1. 3D electromagnetic model (rectangular_slot_launcher, hauto=5): solve, validate, 3D point/line/volume/surface
 *      evaluations, uniformity, multi-port S-parameters, 3D PNG field render, 3D samples & integral CSVs.
 *   2. Medium-large 3D mesh (rectangular_slot_launcher, configurable hauto=4 default, javaHeap=-Xmx4g):
 *      resource, DOF, mesh, and timing observation.
 *   3. comsolbatch execution engine (engine="batch") with parameter override & GBK/UTF-8 log analysis.
 *   4. Multi-case 2x2 parameter sweep (4 combos) with incremental resumeJobId (2 -> 4) and real COMSOL_TIMEOUT check.
 *   5. 3D coupled multiphysics existing-model workflow (Joule Heating: ElectricCurrents + HeatTransfer +
 *      ElectromagneticHeating) created via official COMSOL Java API under the local license (skips honestly if
 *      the local license does not entitle those physics interfaces; never bypasses licensing).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPlugin } from '../lib/plugin.js'
import { resolveComsolLayout } from '../lib/config.js'
import { runProcess } from '../lib/process.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '..')
const enabled = process.env.COMSOL_AGENT_INTEGRATION_EXTENDED === '1'
const comsolHome = process.env.COMSOL_HOME || undefined
const demoModel = path.join(REPO_ROOT, 'examples', 'coaxial_conical_gap_demo.mph')

function memSnapshot() {
  return {
    totalMemGB: +(os.totalmem() / 1024 ** 3).toFixed(2),
    freeMemGB: +(os.freemem() / 1024 ** 3).toFixed(2),
    cpuCores: os.cpus().length,
  }
}

function makeWorkspacePlugin(prefix, overrides = {}) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const plugin = createPlugin(null, {
    workspaceRoot,
    comsolHome,
    maxConcurrentJobs: 1,
    maxSweepCombinations: 8,
    defaultTimeoutSec: 900,
    javaHeap: overrides.javaHeap ?? '-Xmx2g',
    ...overrides,
  })
  const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
  const call = (name, args) => tools.get(name).execute(args, {})
  const cleanup = () => {
    plugin.dispose()
    if (process.env.COMSOL_AGENT_KEEP_TMP !== '1') {
      fs.rmSync(workspaceRoot, { recursive: true, force: true })
    }
  }
  return { workspaceRoot, plugin, call, cleanup }
}

test(
  'extended 1/5 — 3D rectangular slot launcher (hauto=5): solve, validate, 3D eval, multi-port & 3D PNG export',
  { skip: !enabled, timeout: 15 * 60 * 1000 },
  async () => {
    const { call, cleanup } = makeWorkspacePlugin('comsol-ext-3d-', { javaHeap: '-Xmx3g' })
    const memBefore = memSnapshot()
    try {
      const t0 = Date.now()
      const created = await call('comsol_create_model', {
        template: 'rectangular_slot_launcher',
        name: 'ext_slot3d_h5',
        solve: true,
        meshSize: 5,
        templateParams: {
          a: '86.36',
          b: '43.18',
          L: '200',
          slot_l: '150',
          slot_w: '12',
          slot_offset: '20',
          t_m: '2',
          t_q: '4',
          quartz_w: '20',
          quartz_l: '160',
          quartz_er: '3.8',
          outer_h: '100',
          outer_x: '120',
          margin: '20',
          ridge_h: '0',
          freq: '2.45[GHz]',
          P_in: '1[W]',
        },
        timeoutSec: 600,
      })
      const createMs = Date.now() - t0
      assert.equal(created.ok, true, `3D slot create failed: ${JSON.stringify(created.error)}`)
      assert.equal(created.solved, true)
      assert.ok(fs.existsSync(created.outputPath))
      assert.ok(Number.isFinite(created.s11?.db), 'expected finite S11 dB')
      assert.ok(Number.isFinite(created.s21?.db), 'expected finite S21 dB')
      assert.ok(Number.isFinite(created.slotField?.mean) && created.slotField.mean > 0)
      const mesh = created.model?.meshes?.[0]
      const sol = created.model?.solutions?.[0]
      assert.ok(mesh?.numElements > 5000, `expected >5000 3D tets, got ${mesh?.numElements}`)

      const validated = await call('comsol_validate_model', { modelPath: created.outputPath })
      assert.equal(validated.ok, true)
      assert.equal(validated.modelOpen.model.geometries[0].spaceDimension, 3)

      // 3D point evaluation (verifies N x 3 -> 3 x N transpose in 3D!)
      const pts3d = await call('comsol_evaluate_results', {
        modelPath: created.outputPath,
        expressions: ['ewfd.normE'],
        kind: 'point',
        coordinates: [
          [20, 29.59, 60],
          [20, 29.59, 100],
          [20, 29.59, 140],
        ],
      })
      assert.equal(pts3d.ok, true, `3D point eval failed: ${JSON.stringify(pts3d.error)}`)
      const ptVals = pts3d.evaluations[0].values[0].real[0]
      assert.equal(ptVals.length, 3)
      for (const v of ptVals) assert.ok(Number.isFinite(v) && v > 0)

      // 3D line + uniformity along slot
      const line3d = await call('comsol_evaluate_results', {
        modelPath: created.outputPath,
        expressions: ['ewfd.normE'],
        kind: 'line',
        start: [20, 29.59, 25],
        end: [20, 29.59, 175],
        points: 21,
        uniformity: true,
      })
      assert.equal(line3d.ok, true)
      assert.equal(line3d.uniformity[0].scope, 'line')
      assert.ok(Number.isFinite(line3d.uniformity[0].uniformity))

      // 3D surface evaluation + uniformity
      const surf3d = await call('comsol_evaluate_results', {
        modelPath: created.outputPath,
        expressions: ['ewfd.normE'],
        kind: 'surface_average',
        selection: [1],
        uniformity: true,
      })
      assert.equal(surf3d.ok, true)
      assert.equal(surf3d.uniformity[0].scope, 'surface')

      // 3D exports: multi-port S-params, 3D PNG, 3D samples, 3D surface integral CSV
      const exported = await call('comsol_export_results', {
        modelPath: created.outputPath,
        sParameters: true,
        fieldImages: [{ expr: 'ewfd.normE', filename: 'slot3d_normE.png', title: '3D Slot |E|' }],
        samples: [
          {
            exprs: ['ewfd.normE'],
            coordinates: [
              [20, 29.59, 60],
              [20, 29.59, 100],
              [20, 29.59, 140],
            ],
            filename: 'slot3d_samples.csv',
          },
        ],
        integrals: [
          {
            exprs: ['ewfd.normE'],
            evalKind: 'volume_integral',
            selection: [1],
            filename: 'slot3d_vol_integral.csv',
          },
        ],
        timeoutSec: 300,
      })
      assert.equal(exported.ok, true, `3D export failed: ${JSON.stringify(exported.fileChecks)}`)
      for (const check of exported.fileChecks) {
        assert.equal(check.ok, true, `3D export item ${check.kind} failed: ${JSON.stringify(check.error)}`)
        assert.ok(check.sizeBytes > 0)
      }
      const sparamItem = exported.items.find((i) => i.kind === 'sparameters')
      assert.ok(sparamItem.columns.includes('S11') && sparamItem.columns.includes('S21'))
      assert.ok(Array.isArray(sparamItem.skippedExpressions) && sparamItem.skippedExpressions.length > 0)
      const samplesCsv = fs.readFileSync(
        exported.fileChecks.find((i) => i.kind === 'samples').path,
        'utf8',
      )
      assert.ok(samplesCsv.startsWith('c0,c1,c2,'))

      const memAfter = memSnapshot()
      console.log(
        `EXT_3D_H5_EVIDENCE ${JSON.stringify({
          elements: mesh?.numElements,
          vertices: mesh?.numVertices,
          dofs: sol?.size?.[0] ?? null,
          fileSizeBytes: created.fileCheck.sizeBytes,
          createAndSolveMs: createMs,
          s11dB: +created.s11.db.toFixed(3),
          s21dB: +created.s21.db.toFixed(3),
          slotMeanVm: +created.slotField.mean.toFixed(2),
          slotUniformity: +created.slotField.uniformity.toFixed(4),
          point3dNormE: ptVals.map((v) => +v.toFixed(2)),
          pngBytes: exported.fileChecks.find((c) => c.kind === 'image')?.sizeBytes,
          memBefore,
          memAfter,
        })}`,
      )
    } finally {
      cleanup()
    }
  },
)

test(
  'extended 2/5 — finer 3D mesh resource & DOF scaling check (hauto=4, -Xmx4g)',
  { skip: !enabled, timeout: 15 * 60 * 1000 },
  async () => {
    const meshSize = Number(process.env.COMSOL_AGENT_LARGE_MESH_HAUTO ?? 4)
    const javaHeap = process.env.COMSOL_AGENT_LARGE_HEAP ?? '-Xmx4g'
    const { call, cleanup } = makeWorkspacePlugin('comsol-ext-mesh-', { javaHeap })
    const memBefore = memSnapshot()
    try {
      const t0 = Date.now()
      const created = await call('comsol_create_model', {
        template: 'rectangular_slot_launcher',
        name: `ext_slot3d_h${meshSize}`,
        solve: true,
        meshSize,
        templateParams: {
          a: '86.36',
          b: '43.18',
          L: '200',
          slot_l: '150',
          slot_w: '12',
          slot_offset: '20',
          t_m: '2',
          t_q: '4',
          quartz_w: '20',
          quartz_l: '160',
          quartz_er: '3.8',
          outer_h: '100',
          outer_x: '120',
          margin: '20',
          ridge_h: '0',
          freq: '2.45[GHz]',
          P_in: '1[W]',
        },
        timeoutSec: 600,
      })
      const durationMs = Date.now() - t0
      const memAfter = memSnapshot()
      const mesh = created.model?.meshes?.[0]
      const sol = created.model?.solutions?.[0]
      console.log(
        `EXT_3D_FINER_MESH_EVIDENCE ${JSON.stringify({
          meshSize,
          javaHeap,
          ok: created.ok,
          status: created.status,
          elements: mesh?.numElements ?? null,
          vertices: mesh?.numVertices ?? null,
          dofs: sol?.size?.[0] ?? null,
          fileSizeBytes: created.fileCheck?.sizeBytes ?? 0,
          durationMs,
          s11dB: Number.isFinite(created.s11?.db) ? +created.s11.db.toFixed(3) : null,
          s21dB: Number.isFinite(created.s21?.db) ? +created.s21.db.toFixed(3) : null,
          slotMeanVm: Number.isFinite(created.slotField?.mean) ? +created.slotField.mean.toFixed(2) : null,
          error: created.error ?? null,
          memBefore,
          memAfter,
        })}`,
      )
      assert.equal(created.ok, true, `Finer 3D mesh (hauto=${meshSize}) failed: ${JSON.stringify(created.error)}`)
      assert.ok(mesh?.numElements > 15000, `Expected finer mesh > 15,000 elements, got ${mesh?.numElements}`)
    } finally {
      cleanup()
    }
  },
)

test(
  'extended 3/5 — comsolbatch engine execution, parameter override & log analysis',
  { skip: !enabled, timeout: 10 * 60 * 1000 },
  async () => {
    const { call, cleanup } = makeWorkspacePlugin('comsol-ext-batch-')
    try {
      const t0 = Date.now()
      const run = await call('comsol_run_model', {
        modelPath: demoModel,
        study: 'std1',
        params: { freq: '2.42[GHz]' },
        solve: true,
        engine: 'batch',
        wait: true,
        timeoutSec: 300,
      })
      const durationMs = Date.now() - t0
      assert.equal(run.ok, true, `comsolbatch run failed: ${JSON.stringify(run.error)}`)
      assert.equal(run.status, 'succeeded')
      assert.equal(run.result.engine, 'batch')
      assert.equal(run.result.executionEvidence.exitCode, 0)
      assert.ok(run.result.actualOutputPath && fs.existsSync(run.result.actualOutputPath))
      assert.ok(run.result.outputSizeBytes > 0)

      const log = await call('comsol_read_log', { jobId: run.jobId })
      assert.equal(log.ok, true)
      assert.ok(log.analysis.lineCount > 5)
      assert.equal(log.analysis.tail.includes('\uFFFD'), false, 'batch log should decode without replacement chars')

      console.log(
        `EXT_BATCH_EVIDENCE ${JSON.stringify({
          durationMs,
          exitCode: run.result.exitCode,
          outputSizeBytes: run.result.outputSizeBytes,
          logLines: log.analysis.lineCount,
          categories: log.analysis.categories.map((c) => c.id),
        })}`,
      )
    } finally {
      cleanup()
    }
  },
)

test(
  'extended 4/5 — 2x2 parameter sweep (4 combos), incremental resume (2->4), and real timeout',
  { skip: !enabled, timeout: 15 * 60 * 1000 },
  async () => {
    const { call, cleanup } = makeWorkspacePlugin('comsol-ext-sweep-')
    try {
      // First run 2 combinations
      const part1 = await call('comsol_parameter_sweep', {
        modelPath: demoModel,
        parameters: {
          freq: ['2.40[GHz]', '2.45[GHz]'],
          r_tip_out: ['5.5'],
        },
        study: 'std1',
        confirm: true,
        wait: true,
        timeoutSec: 300,
      })
      assert.equal(part1.ok, true)
      assert.equal(part1.result.succeeded, 2)

      // Expand to 2x2 = 4 combinations resuming part1: 2 skipped, 2 newly solved
      const t0 = Date.now()
      const full = await call('comsol_parameter_sweep', {
        modelPath: demoModel,
        parameters: {
          freq: ['2.40[GHz]', '2.45[GHz]'],
          r_tip_out: ['5.5', '6'],
        },
        study: 'std1',
        resumeJobId: part1.jobId,
        confirm: true,
        wait: true,
        timeoutSec: 300,
      })
      const resumeSweepMs = Date.now() - t0
      assert.equal(full.ok, true)
      assert.equal(full.result.combinations, 4)
      assert.equal(full.result.succeeded, 4)
      assert.equal(full.result.failed, 0)
      assert.ok(full.summaryCsv && fs.existsSync(full.summaryCsv))
      const csvLines = fs.readFileSync(full.summaryCsv, 'utf8').trim().split(/\r?\n/)
      assert.equal(csvLines.length, 5, 'header + 4 sweep rows')
      // Verify the 2 resumed entries kept part1's original output paths
      const part1Paths = new Set(part1.result.results.map((r) => r.outputPath))
      const reusedCount = full.result.results.filter((r) => part1Paths.has(r.outputPath)).length
      assert.equal(reusedCount, 2, 'expected exactly 2 combinations reused from part1')

      // Real timeout test on a 3D solve (10s hard timeout)
      const timedOut = await call('comsol_create_model', {
        template: 'rectangular_slot_launcher',
        name: 'ext_timeout_3d',
        solve: true,
        meshSize: 5,
        timeoutSec: 10,
      })
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.status, 'timeout')
      assert.equal(timedOut.error?.code, 'COMSOL_TIMEOUT')

      console.log(
        `EXT_SWEEP_TIMEOUT_EVIDENCE ${JSON.stringify({
          part1DurationMs: part1.durationMs,
          incremental2of4DurationMs: resumeSweepMs,
          totalCombos: full.result.combinations,
          reusedCount,
          timeoutStatus: timedOut.status,
          timeoutErrorCode: timedOut.error?.code,
        })}`,
      )
    } finally {
      cleanup()
    }
  },
)

test(
  'extended 5/5 — 3D coupled multiphysics existing-model workflow (Joule Heating: ec + ht)',
  { skip: !enabled, timeout: 10 * 60 * 1000 },
  async (t) => {
    const { workspaceRoot, plugin, call, cleanup } = makeWorkspacePlugin('comsol-ext-mp-')
    try {
      const home = plugin.config.comsolHome
      assert.ok(home, 'COMSOL installation required')
      const layout = resolveComsolLayout(home)

      // Compile & run a tiny test-only fixture creator using official COMSOL Java API & local license
      const fixtureDir = path.join(workspaceRoot, 'fixture')
      fs.mkdirSync(fixtureDir, { recursive: true })
      const fixtureModelPath = path.join(fixtureDir, 'joule_heating_3d_fixture.mph')
      const javaSrc = path.join(fixtureDir, 'CreateJouleFixture.java')
      fs.writeFileSync(
        javaSrc,
        `import com.comsol.model.*;
import com.comsol.model.util.*;
import com.comsol.model.physics.*;

public class CreateJouleFixture {
  public static void main(String[] args) throws Exception {
    try {
      ModelUtil.initStandalone(false);
      Model m = ModelUtil.create("JouleFixture");
      m.modelNode().create("comp1");
      m.param().set("V0", "0.05[V]");
      m.param().set("T0", "293.15[K]");
      m.param().set("Lx", "10");
      m.param().set("Ly", "10");
      m.param().set("Lz", "20");

      GeomSequence g = m.geom().create("geom1", 3);
      g.lengthUnit("mm");
      GeomFeature blk = g.feature().create("blk1", "Block");
      blk.set("size", new String[]{"Lx", "Ly", "Lz"});
      g.run();

      Material mat = m.material().create("mat1", "Common");
      mat.label("Resistor solid (baseline)");
      mat.selection().set(new int[]{1});
      mat.propertyGroup("def").set("electricconductivity", "1e5[S/m]");
      mat.propertyGroup("def").set("relpermittivity", "1");
      mat.propertyGroup("def").set("thermalconductivity", "50[W/(m*K)]");
      mat.propertyGroup("def").set("density", "8000[kg/m^3]");
      mat.propertyGroup("def").set("heatcapacity", "400[J/(kg*K)]");

      // Locate z=0 and z=Lz faces by vertex coordinates
      double[][] v = g.getVertexCoord();
      int[][] adj = g.getAdj(2, 0);
      int fBottom = -1, fTop = -1;
      for (int i = 1; i < adj.length; i++) {
        boolean all0 = true, allTop = true;
        int cnt = 0;
        for (int k = 0; k < adj[i].length; k++) {
          int idx = adj[i][k] - 1;
          if (idx < 0) continue;
          cnt++;
          if (Math.abs(v[2][idx] - 0.0) > 1e-6) all0 = false;
          if (Math.abs(v[2][idx] - 20.0) > 1e-6) allTop = false;
        }
        if (cnt >= 3 && all0) fBottom = i;
        if (cnt >= 3 && allTop) fTop = i;
      }
      if (fBottom < 0 || fTop < 0) throw new RuntimeException("Faces not found");

      Physics ec = m.physics().create("ec", "ConductiveMedia", "geom1");
      ec.create("pot1", "ElectricPotential", 2).set("V0", "V0");
      ec.feature("pot1").selection().set(new int[]{fTop});
      ec.create("gnd1", "Ground", 2).selection().set(new int[]{fBottom});

      Physics ht = m.physics().create("ht", "HeatTransfer", "geom1");
      ht.create("temp1", "TemperatureBoundary", 2).set("T0", "T0");
      ht.feature("temp1").selection().set(new int[]{fBottom, fTop});

      m.multiphysics().create("emh1", "ElectromagneticHeating", "geom1", 3);
      m.multiphysics("emh1").selection().all();

      m.mesh().create("mesh1", "geom1");
      m.mesh("mesh1").feature().create("size1", "Size").set("hauto", 5);
      m.mesh("mesh1").feature().create("ftet1", "FreeTet");
      m.mesh("mesh1").run();

      Study std = m.study().create("std1");
      std.create("stat", "Stationary");

      m.save(args[0]);
      System.out.println("FIXTURE_OK=" + args[0]);
      System.exit(0);
    } catch (Throwable ex) {
      ex.printStackTrace(System.err);
      System.exit(1);
    }
  }
}
`,
        'utf8',
      )

      const compileRes = await runProcess(
        layout.javac,
        ['-encoding', 'UTF-8', '-cp', path.join(layout.plugins, '*'), '-d', fixtureDir, javaSrc],
        { timeoutMs: 120_000 },
      )
      assert.equal(compileRes.code, 0, `Fixture compile failed: ${compileRes.stderr}`)

      const runRes = await runProcess(
        layout.java,
        [
          `-Dcs.root=${layout.home}`,
          `-Dinstall.dir=${layout.home}`,
          `-Djava.library.path=${layout.libraries}`,
          '-Xmx2g',
          '-cp',
          `${fixtureDir}${layout.classpathSep}${path.join(layout.plugins, '*')}`,
          'CreateJouleFixture',
          fixtureModelPath,
        ],
        { cwd: fixtureDir, timeoutMs: 180_000 },
      )

      if (runRes.code !== 0 || !fs.existsSync(fixtureModelPath)) {
        const msg = `${runRes.stdout}\n${runRes.stderr}`.slice(0, 1000)
        if (/license|许可|not licensed/i.test(msg)) {
          console.log(`EXT_MULTIPHYSICS_SKIPPED_LICENSE: ${msg}`)
          t.skip('Local COMSOL license does not entitle ConductiveMedia/HeatTransfer/ElectromagneticHeating')
          return
        }
        assert.fail(`Failed to build multiphysics fixture: ${msg}`)
      }

      // 1) Validate multiphysics model
      const validated = await call('comsol_validate_model', { modelPath: fixtureModelPath })
      assert.equal(validated.ok, true)
      const physTags = validated.modelOpen.model.physics.map((p) => p.tag)
      const mpTags = validated.modelOpen.model.multiphysics?.map((p) => p.tag) ?? []
      assert.ok(physTags.includes('ec') && physTags.includes('ht'), `Expected ec+ht, got ${physTags}`)
      assert.ok(mpTags.includes('emh1'), `Expected emh1 coupling, got ${mpTags}`)

      // 2) Modify voltage parameter V0 -> 0.1[V] and verify read-back
      const edited = await call('comsol_set_parameters', {
        modelPath: fixtureModelPath,
        params: { V0: '0.1[V]' },
      })
      assert.equal(edited.ok, true)
      assert.equal(edited.allVerified, true)

      // 3) Solve coupled multiphysics study via comsol_run_model
      const solved = await call('comsol_run_model', {
        modelPath: edited.outputPath,
        study: 'std1',
        solve: true,
        wait: true,
        timeoutSec: 300,
      })
      assert.equal(solved.ok, true, `Multiphysics solve failed: ${JSON.stringify(solved.error)}`)

      // 4) Evaluate BOTH physics fields (V, ec.normJ, T + uniformity)
      const evalTemp = await call('comsol_evaluate_results', {
        modelPath: solved.outputPath,
        expressions: ['T', 'V', 'ec.normJ'],
        kind: 'maximum',
        selection: [1],
        uniformity: true,
      })
      assert.equal(evalTemp.ok, true, `Multiphysics eval failed: ${JSON.stringify(evalTemp.error)}`)
      const tMax = evalTemp.uniformity.find((u) => u.expr === 'T').maximum
      const tMin = evalTemp.uniformity.find((u) => u.expr === 'T').minimum
      const vMax = evalTemp.uniformity.find((u) => u.expr === 'V').maximum
      const jAvg = evalTemp.uniformity.find((u) => u.expr === 'ec.normJ').average
      // Analytical check: V0=0.1V, Lz=0.02m, sigma=1e5 S/m, k=50 W/(m*K)
      // J = sigma * V0 / Lz = 5e5 A/m^2; Q = sigma * E^2 = 2.5e6 W/m^3
      // deltaT_max = Q * Lz^2 / (8 * k) = 2.5e6 * 4e-4 / 400 = 2.5 K -> T_max = 295.65 K
      assert.ok(Math.abs(vMax - 0.1) < 1e-4, `Expected V_max ~ 0.1 V, got ${vMax}`)
      assert.ok(tMax > 295.0 && tMax < 296.5, `Expected T_max ~ 295.65 K (Joule heating), got ${tMax}`)
      assert.ok(Math.abs(tMin - 293.15) < 0.05, `Expected T_min ~ 293.15 K, got ${tMin}`)

      // 5) Export 3D temperature PNG, centerline CSV (T & V), and integral CSV
      const exported = await call('comsol_export_results', {
        modelPath: solved.outputPath,
        fieldImages: [{ expr: 'T', filename: 'joule_T_3d.png', title: '3D Joule Heating T' }],
        lines: [
          {
            exprs: ['T', 'V'],
            start: [5, 5, 0],
            end: [5, 5, 20],
            points: 11,
            filename: 'joule_centerline.csv',
          },
        ],
        integrals: [
          {
            exprs: ['T'],
            evalKind: 'average',
            selection: [1],
            filename: 'joule_T_avg.csv',
          },
        ],
        timeoutSec: 300,
      })
      assert.equal(exported.ok, true, `Multiphysics export failed: ${JSON.stringify(exported.fileChecks)}`)
      for (const c of exported.fileChecks) {
        assert.equal(c.ok, true)
        assert.ok(c.sizeBytes > 0)
      }

      console.log(
        `EXT_MULTIPHYSICS_EVIDENCE ${JSON.stringify({
          physics: physTags,
          multiphysics: mpTags,
          dofs: solved.result?.solutions?.[0]?.size?.[0] ?? null,
          solveMs: solved.result?.solveMs ?? null,
          vMaxV: +vMax.toFixed(6),
          jAvgAm2: +jAvg.toFixed(1),
          tMinK: +tMin.toFixed(4),
          tMaxK: +tMax.toFixed(4),
          expectedAnalyticalTMaxK: 295.65,
          pngBytes: exported.fileChecks.find((c) => c.kind === 'image')?.sizeBytes,
        })}`,
      )
    } finally {
      cleanup()
    }
  },
)
