#!/usr/bin/env node
/**
 * Standalone example demonstrating comsol-agent without DeepSeek Harness.
 * 独立示例脚本：不依赖 DeepSeek Harness，直接调用插件工具完成环境检测、示例模型校验、评估与导出。
 *
 * Usage / 用法:
 *   node examples/run_demo.mjs --env-only          # Only check COMSOL installation (no license checkout)
 *   node examples/run_demo.mjs                     # Run full demo on examples/coaxial_conical_gap_demo.mph
 *   node examples/run_demo.mjs --workspace ./tmp   # Save outputs into a chosen workspace directory
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlugin } from '../lib/plugin.js'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEMO_MODEL = path.join(SCRIPT_DIR, 'coaxial_conical_gap_demo.mph')

function parseArgs(argv) {
  const options = { envOnly: false, deep: false, workspace: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--env-only') options.envOnly = true
    else if (arg === '--deep') options.deep = true
    else if (arg === '--workspace' && argv[i + 1]) {
      options.workspace = path.resolve(argv[++i])
    }
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const tempCreated = !options.workspace
  const workspaceRoot =
    options.workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-demo-'))

  const plugin = createPlugin(null, {
    workspaceRoot,
    comsolHome: process.env.COMSOL_HOME || undefined,
    maxConcurrentJobs: 1,
  })
  const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
  const call = (name, args) => tools.get(name).execute(args, {})

  try {
    console.log('1) Checking COMSOL environment...')
    const env = await call('comsol_check_environment', { deep: options.deep })
    console.log(
      JSON.stringify(
        {
          ok: env.ok,
          comsolHome: env.comsol.home,
          source: env.comsol.source,
          version: env.comsol.version,
          compatibility: env.compatibility,
          licenseStatus: env.comsol.license?.status ?? 'unknown',
          warnings: env.warnings,
        },
        null,
        2,
      ),
    )

    if (options.envOnly) return
    if (!env.comsol.found) {
      console.error('COMSOL was not detected. Set COMSOL_HOME and re-run.')
      process.exitCode = 1
      return
    }

    console.log(`\n2) Validating bundled demo model (read-only): ${DEMO_MODEL}`)
    const validated = await call('comsol_validate_model', { modelPath: DEMO_MODEL })
    console.log(
      JSON.stringify(
        {
          ok: validated.ok,
          modelOpenOk: validated.modelOpen.ok,
          physics: validated.modelOpen.model?.physics?.map((p) => `${p.tag}(${p.identifier})`) ?? [],
          studies: validated.modelOpen.model?.studies?.map((s) => s.tag) ?? [],
          solutions: validated.modelOpen.model?.solutions ?? [],
        },
        null,
        2,
      ),
    )
    if (!validated.ok) {
      process.exitCode = 1
      return
    }

    console.log('\n3) Evaluating global S11 and radial points...')
    const s11 = await call('comsol_evaluate_results', {
      modelPath: DEMO_MODEL,
      expressions: ['ewfd.S11'],
      kind: 'global',
    })
    const re = s11.evaluations?.[0]?.values?.[0]?.real?.[0]?.[0]
    const im = s11.evaluations?.[0]?.values?.[0]?.imag?.[0]?.[0]
    const mag = Number.isFinite(re) && Number.isFinite(im) ? Math.hypot(re, im) : null
    const db = mag !== null ? 20 * Math.log10(Math.max(mag, 1e-30)) : null
    console.log(JSON.stringify({ ok: s11.ok, S11: { real: re, imag: im, mag, dB: db } }, null, 2))

    const points = await call('comsol_evaluate_results', {
      modelPath: DEMO_MODEL,
      expressions: ['ewfd.normE'],
      kind: 'point',
      coordinates: [
        [5.0, 10.0],
        [7.0, 10.0],
        [9.0, 10.0],
      ],
    })
    console.log(
      JSON.stringify(
        {
          ok: points.ok,
          pointNormE: points.evaluations?.[0]?.values?.[0]?.real?.[0] ?? null,
          unit: points.evaluations?.[0]?.values?.[0]?.unit ?? null,
        },
        null,
        2,
      ),
    )

    console.log('\n4) Exporting S-parameters, point samples, and integral CSV...')
    const exported = await call('comsol_export_results', {
      modelPath: DEMO_MODEL,
      sParameters: true,
      samples: [
        {
          exprs: ['ewfd.normE'],
          coordinates: [
            [5.0, 10.0],
            [7.0, 10.0],
            [9.0, 10.0],
          ],
          filename: 'demo_points.csv',
        },
      ],
      integrals: [
        {
          exprs: ['ewfd.normE'],
          evalKind: 'volume_integral',
          selection: [1],
          filename: 'demo_integral.csv',
        },
      ],
    })
    console.log(
      JSON.stringify(
        {
          ok: exported.ok,
          outputDir: exported.outputDir,
          files: exported.fileChecks.map((f) => ({ kind: f.kind, path: f.path, sizeBytes: f.sizeBytes, ok: f.ok })),
        },
        null,
        2,
      ),
    )
    if (!exported.ok) process.exitCode = 1
  } finally {
    plugin.dispose()
    if (tempCreated && process.env.COMSOL_AGENT_KEEP_TMP !== '1') {
      fs.rmSync(workspaceRoot, { recursive: true, force: true })
    }
  }
}

await main()
