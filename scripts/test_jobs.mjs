import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlugin } from '../lib/plugin.js'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const createdTempWorkspace = !process.env.COMSOL_AGENT_TEST_WORKSPACE
const workspaceRoot =
  process.env.COMSOL_AGENT_TEST_WORKSPACE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-agent-jobs-'))
const comsolHome = process.env.COMSOL_HOME || undefined

const plugin = createPlugin(null, {
  workspaceRoot,
  comsolHome,
  maxConcurrentJobs: 1,
})
const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
const call = (name, args) => tools.get(name).execute(args, {})
const modelPath =
  process.env.COMSOL_AGENT_TEST_MODEL ??
  path.join(REPO_ROOT, 'examples', 'coaxial_conical_gap_demo.mph')

let failed = false
try {
  console.log(`workspace=${workspaceRoot}`)
  console.log(`comsolHome=${plugin.config.comsolHome ?? 'not detected'}`)
  console.log(`modelPath=${modelPath}`)

  const started = await call('comsol_run_model', { modelPath, solve: true, wait: false, timeoutSec: 300 })
  console.log('ASYNC_START', JSON.stringify(started, null, 2).slice(0, 800))
  const cancelled = await call('comsol_cancel_job', { jobId: started.jobId, reason: 'self-test cancellation' })
  console.log('CANCEL', JSON.stringify(cancelled, null, 2).slice(0, 800))
  const finalCancelled = await plugin.jobs.waitFor(started.jobId, 15_000)
  const afterCancel = await call('comsol_get_job_status', { jobId: started.jobId })
  console.log('AFTER_CANCEL_STATUS', afterCancel.job.status, afterCancel.job.error?.code, finalCancelled?.status)
  if (afterCancel.job.status !== 'cancelled') failed = true

  const badStudy = await call('comsol_run_model', { modelPath, study: 'does_not_exist', wait: true, timeoutSec: 120 })
  console.log('BAD_STUDY', JSON.stringify({ ok: badStudy.ok, status: badStudy.status, error: badStudy.error }, null, 2).slice(0, 1200))
  if (badStudy.ok !== false || badStudy.error?.code !== 'STUDY_NOT_FOUND') failed = true
  if (badStudy.jobId) {
    const log = await call('comsol_read_log', { jobId: badStudy.jobId })
    console.log('BAD_STUDY_LOG', JSON.stringify({
      status: log.analysis.status,
      categories: log.analysis.categories.map((c) => ({ id: c.id, count: c.count, confidence: c.confidence })),
      conclusion: log.analysis.conclusion,
    }, null, 2))
  }

  const timeoutRun = await call('comsol_create_model', {
    template: 'rf_coax_air',
    name: 'timeout_probe',
    solve: true,
    timeoutSec: 10,
    overwrite: true,
  })
  console.log('TIMEOUT_PROBE', JSON.stringify({ ok: timeoutRun.ok, status: timeoutRun.status, error: timeoutRun.error }, null, 2).slice(0, 1200))
} finally {
  plugin.dispose()
  if (createdTempWorkspace && process.env.COMSOL_AGENT_KEEP_TMP !== '1') {
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  }
}
process.exit(failed ? 1 : 0)
