import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlugin } from '../lib/plugin.js'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const createdTempWorkspace = !process.env.COMSOL_AGENT_TEST_WORKSPACE
const workspaceRoot =
  process.env.COMSOL_AGENT_TEST_WORKSPACE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-sweep-'))
const comsolHome = process.env.COMSOL_HOME || undefined

const plugin = createPlugin(null, {
  workspaceRoot,
  comsolHome,
  maxConcurrentJobs: 1,
})
const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
const modelPath =
  process.env.COMSOL_AGENT_TEST_MODEL ??
  path.join(REPO_ROOT, 'examples', 'coaxial_conical_gap_demo.mph')

let failed = false
try {
  console.log(`workspace=${workspaceRoot}`)
  console.log(`comsolHome=${plugin.config.comsolHome ?? 'not detected'}`)
  console.log(`modelPath=${modelPath}`)

  const sweep = await tools.get('comsol_parameter_sweep').execute(
    {
      modelPath,
      parameters: { freq: ['2.35[GHz]', '2.45[GHz]'] },
      study: 'std1',
      wait: true,
      confirm: true,
      timeoutSec: 300,
    },
    {},
  )
  console.log('SWEEP', JSON.stringify({
    ok: sweep.ok,
    status: sweep.status,
    jobId: sweep.jobId,
    summaryCsv: sweep.summaryCsv,
    result: sweep.result ? {
      combinations: sweep.result.combinations,
      succeeded: sweep.result.succeeded,
      failed: sweep.result.failed,
    } : null,
  }, null, 2))
  if (!sweep.ok || sweep.result?.succeeded !== 2) failed = true

  const log = await tools.get('comsol_read_log').execute({ jobId: sweep.jobId }, {})
  console.log('READ_LOG', JSON.stringify({
    ok: log.ok,
    status: log.analysis.status,
    lineCount: log.analysis.lineCount,
    categories: log.analysis.categories.map((c) => c.id),
    conclusion: log.analysis.conclusion,
  }, null, 2))
  if (!log.ok || log.analysis.lineCount <= 0) failed = true
} finally {
  plugin.dispose()
  if (createdTempWorkspace && process.env.COMSOL_AGENT_KEEP_TMP !== '1') {
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  }
}
process.exit(failed ? 1 : 0)
