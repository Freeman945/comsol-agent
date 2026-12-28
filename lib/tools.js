import fs from 'node:fs'
import path from 'node:path'
import { fail } from './errors.js'
import { resolveComsolLayout } from './config.js'
import {
  assertMphPath,
  assertInsideRoots,
  assertNotSamePath,
  assertOutputMphPath,
  assertSafeJobId,
  assertSafeExportFilename,
  prepareOutputPath,
  ensureDir,
  timestampCompact,
  safeFilename,
  testWritableDir,
} from './paths.js'
import { checkEnvironment } from './environment.js'
import { analyzeLog } from './logs.js'
import { startProcess } from './process.js'
import { decodeBuffer } from './decode.js'
import {
  outputSchema,
  renderValue,
  stringSchema,
  booleanSchema,
  numberSchema,
  stringArraySchema,
  selectionSchema,
  paramsSchema,
  coordinatesSchema,
} from './schema.js'

const ALLOWED_TEMPLATES = ['coaxial_conical_gap', 'rf_coax_air', 'rectangular_slot_launcher']
const ALLOWED_INTEGRAL_KINDS = [
  'volume_integral',
  'surface_integral',
  'average',
  'maximum',
  'minimum',
  'surface_average',
  'surface_maximum',
  'surface_minimum',
]
const ALLOWED_EVAL_KINDS = ['global', ...ALLOWED_INTEGRAL_KINDS, 'point', 'line']

function makeTool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: outputSchema,
      render: (_args, value) => renderValue(value),
    },
    execute,
  }
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

function writeCsvFile(file, header, rows) {
  ensureDir(path.dirname(file))
  const lines = [header.map(csvCell).join(',')]
  for (const row of rows) lines.push(row.map(csvCell).join(','))
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

function combosOf(parameters) {
  const names = Object.keys(parameters)
  if (names.length === 0) return []
  let combos = [{}]
  for (const name of names) {
    const values = parameters[name]
    const next = []
    for (const base of combos) {
      for (const value of values) {
        next.push({ ...base, [name]: value })
      }
    }
    combos = next
  }
  return combos
}

function comboLabel(combo) {
  return Object.entries(combo)
    .map(([key, value]) => `${safeFilename(key)}-${safeFilename(value, 'v')}`)
    .join('__')
}

function comboSignature(combo) {
  if (!combo || typeof combo !== 'object') return ''
  const entries = Object.keys(combo)
    .sort()
    .map((key) => [key, String(combo[key])])
  return JSON.stringify(entries)
}

function ensureFiniteNumber(value, name, { min = -Infinity, max = Infinity, fallback } = {}) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    fail('INVALID_NUMBER', `${name} must be a finite number between ${min} and ${max}`, { value })
  }
  return number
}

function ensureInteger(value, name, { min = -Infinity, max = Infinity, fallback } = {}) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    fail('INVALID_NUMBER', `${name} must be an integer between ${min} and ${max}`, { value })
  }
  return number
}

function ensureStringArray(value, name, code = 'INVALID_EXPRESSIONS') {
  if (!Array.isArray(value) || value.length === 0) {
    fail(code, `${name} must be a non-empty string array`)
  }
  const out = []
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string' || value[i].trim() === '') {
      fail(code, `${name}[${i}] must be a non-empty string`)
    }
    out.push(value[i].trim())
  }
  return out
}

function ensureStrictParams(value, { required = false, label = 'params' } = {}) {
  if (value === undefined || value === null) {
    if (required) fail('MISSING_PARAMS', `${label} must contain at least one parameter name/value pair`)
    return undefined
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_PARAMS', `${label} must be an object mapping parameter names to string or finite number values`)
  }
  const entries = Object.entries(value)
  if (entries.length === 0) {
    if (required) fail('MISSING_PARAMS', `${label} must contain at least one parameter name/value pair`)
    return {}
  }
  const out = {}
  for (const [rawKey, rawVal] of entries) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!key) fail('INVALID_PARAMS', `${label} contains an empty parameter name`)
    if (typeof rawVal === 'string') {
      if (rawVal.trim() === '') fail('INVALID_PARAMS', `${label}.${key} must not be empty`)
      out[key] = rawVal.trim()
    } else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      out[key] = String(rawVal)
    } else {
      fail('INVALID_PARAMS', `${label}.${key} must be a non-empty string or finite number`, { value: rawVal })
    }
  }
  return out
}

function ensureCoordinatePoint(point, label) {
  if (!Array.isArray(point) || point.length < 2 || point.length > 3) {
    fail('INVALID_COORDINATES', `${label} must be an array of 2 or 3 finite numbers`)
  }
  const out = []
  for (let i = 0; i < point.length; i += 1) {
    if (typeof point[i] !== 'number' || !Number.isFinite(point[i])) {
      fail('INVALID_COORDINATES', `${label}[${i}] must be a finite number`, { value: point[i] })
    }
    out.push(point[i])
  }
  return out
}

function ensureCoordinateList(coords, label = 'coordinates') {
  if (!Array.isArray(coords) || coords.length === 0) {
    fail('MISSING_COORDINATES', `${label} must be a non-empty array of coordinate points`)
  }
  const first = ensureCoordinatePoint(coords[0], `${label}[0]`)
  const out = [first]
  for (let i = 1; i < coords.length; i += 1) {
    const pt = ensureCoordinatePoint(coords[i], `${label}[${i}]`)
    if (pt.length !== first.length) {
      fail(
        'INVALID_COORDINATES',
        `${label}[${i}] has dimension ${pt.length}, expected ${first.length} to match ${label}[0]`,
      )
    }
    out.push(pt)
  }
  return out
}

function ensureLineBounds(start, end, label = 'line') {
  const s = ensureCoordinatePoint(start, `${label}.start`)
  const e = ensureCoordinatePoint(end, `${label}.end`)
  if (s.length !== e.length) {
    fail('INVALID_COORDINATES', `${label}.start (${s.length}D) and ${label}.end (${e.length}D) must have the same dimension`)
  }
  return { start: s, end: e }
}

function trimLeadingUtf8Continuation(buffer) {
  let offset = 0
  while (offset < buffer.length && (buffer[offset] & 0xc0) === 0x80) offset += 1
  return offset > 0 ? buffer.subarray(offset) : buffer
}

export function createTools({ config, driver, jobs, logger }) {
  async function runDriverSync({ kind, title, input, action, payload, timeoutMs }) {
    const record = jobs.create({ kind, title, input })
    return jobs.runSync(record, async ({ setProgress, signal }) => {
      setProgress('running', `Running COMSOL bridge action: ${action}`)
      const run = await driver.runAction({
        action,
        payload,
        jobDir: record.jobDir,
        jobId: record.id,
        timeoutMs,
        signal,
      })
      return {
        ok: run.ok,
        status: run.status,
        result: run.result
          ? { ...run.result, _job: { jobId: record.id, logPath: run.logPath, resultPath: run.resultPath, durationMs: run.durationMs } }
          : { _job: { jobId: record.id, logPath: run.logPath, resultPath: run.resultPath, durationMs: run.durationMs } },
        error: run.error,
      }
    })
  }

  function startAsyncJob({ kind, title, input, runner }) {
    const record = jobs.create({ kind, title, input })
    jobs.enqueue(record, runner(record))
    return record
  }

  async function maybeWait(record, wait, timeoutMs) {
    if (!wait) return jobs.summarize(record)
    const settled = await jobs.waitFor(record.id, Math.max(30_000, timeoutMs + 30_000))
    return jobs.summarize(settled ?? record)
  }

  const tools = []

  // ---------------------------------------------------------------- environment
  tools.push(
    makeTool(
      'comsol_check_environment',
      '检测 COMSOL 安装、版本、Java API、许可线索以及 MATLAB/LiveLink。deep=true 会创建一个小模型，实际检出一次许可。',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          deep: booleanSchema(
            'If true, create a small model to verify a real COMSOL Java API license checkout. This briefly consumes a license seat.',
            false,
          ),
        },
      },
      async (args = {}) => {
        const report = await checkEnvironment({
          config,
          driver,
          deep: Boolean(args.deep),
          logger,
        })
        return {
          ...report,
          workspace: {
            root: config.workspaceRoot,
            writable: testWritableDir(config.workspaceRoot),
            allowedRoots: config.allowedRoots,
          },
          nextSteps: report.comsol.found
            ? [
                'Use comsol_validate_model to check a specific .mph file before running it.',
                'Use deep=true for a license checkout probe.',
              ]
            : [
                'Set plugin config comsolHome to the COMSOL Multiphysics directory, for example D:\\\\COMSOL62\\\\Multiphysics, or set COMSOL_HOME.',
              ],
        }
      },
    ),
  )

  // ----------------------------------------------------------------- validate
  tools.push(
    makeTool(
      'comsol_validate_model',
      '检查 .mph 文件并让 COMSOL 实际加载；文件检查和模型加载分别返回。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath'],
        properties: {
          modelPath: stringSchema('Absolute path to the .mph model to validate.'),
          workingDir: stringSchema('Optional directory used for the write test. Defaults to the agent workspace.'),
          openCheck: booleanSchema('If true, load the model through COMSOL and return its structure.', true),
          timeoutSec: numberSchema('Timeout for the COMSOL load check, in seconds.', { default: 180, minimum: 10, maximum: 3600 }),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        const workingDir = args.workingDir
          ? assertInsideRoots(path.resolve(args.workingDir), config.allowedRoots, 'workingDir')
          : config.workspaceRoot
        const writable = testWritableDir(workingDir)
        const warnings = []
        let modelOpen = { attempted: false }
        let previewDetected = false
        let record = null

        if (args.openCheck !== false) {
          const timeoutMs = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 3600, fallback: 180 }) * 1000
          try {
            record = await runDriverSync({
              kind: 'validate_model',
              title: `Validate ${path.basename(info.path)}`,
              input: { modelPath: info.path },
              action: 'inspect',
              payload: { modelPath: info.path },
              timeoutMs,
            })
            const summary = record.result?.model ?? null
            modelOpen = {
              attempted: true,
              ok: record.status === 'succeeded',
              status: record.status,
              jobId: record.id,
              logPath: record.logPath,
              model: summary,
              error: record.error,
            }
            previewDetected = record.error?.code === 'MODEL_IS_APPLICATION_LIBRARY_PREVIEW'
            if (previewDetected) {
              warnings.push('This .mph is an Application Library preview placeholder, not a complete model.')
            }
            if (record.status === 'succeeded' && summary) {
              if (!summary.physics || summary.physics.length === 0) warnings.push('The model opened but contains no physics interface.')
              if (!summary.meshes || summary.meshes.every((mesh) => !mesh.numElements)) warnings.push('The model has no built mesh elements.')
              if (!summary.solutions || summary.solutions.length === 0) warnings.push('The model has no solution data. It can be opened but results are not available yet.')
            }
          } catch (error) {
            modelOpen = {
              attempted: true,
              ok: false,
              status: 'failed',
              error: { code: error?.code ?? 'MODEL_OPEN_FAILED', message: String(error?.message ?? error) },
            }
            warnings.push('The COMSOL load check could not be executed; the file was only checked at the filesystem level.')
          }
        }

        const fileOk = info.sizeBytes > 0
        const ok = fileOk && writable.writable && (args.openCheck === false || modelOpen.ok === true)
        return {
          ok,
          checkedAt: new Date().toISOString(),
          fileChecks: {
            path: info.path,
            exists: true,
            readable: true,
            extension: path.extname(info.path).toLowerCase(),
            sizeBytes: info.sizeBytes,
            modifiedAt: new Date(info.mtimeMs).toISOString(),
            fileLevelVerdict: fileOk ? 'file looks readable and non-empty' : 'file is empty',
          },
          outputDirectory: writable,
          modelOpen,
          previewDetected,
          jobId: record?.id ?? null,
          logPath: record?.logPath ?? null,
          warnings,
          interpretation:
            'File checks and model-open checks are separate. Only modelOpen.ok=true means COMSOL actually loaded this model in this run.',
        }
      },
    ),
  )

  // ---------------------------------------------------------------- create model
  tools.push(
    makeTool(
      'comsol_create_model',
      '创建参数化 COMSOL 模型并保存。支持 2D 轴对称同轴模板（coaxial_conical_gap、rf_coax_air）和 3D 矩形波导开槽模板（rectangular_slot_launcher）；均为冷态电磁模型，不含等离子体、气流或传热。',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          template: {
            type: 'string',
            description: 'Model template to build.',
            enum: ['coaxial_conical_gap', 'rf_coax_air', 'rectangular_slot_launcher'],
            default: 'coaxial_conical_gap',
          },
          name: stringSchema('Base name for the output model file (without extension).'),
          outputPath: stringSchema('Absolute output .mph path inside the agent workspace. Overrides name-based path generation.'),
          templateParams: {
            type: 'object',
            description:
              'Template parameters in mm. Coaxial keys: r_in, r_out, z_feed, z_tip, r_tip_in, r_tip_out. Rectangular slot keys: a, b, L, slot_l, slot_w, slot_offset, t_m, t_q, quartz_w, quartz_l, quartz_er, outer_h, outer_x, margin, ridge_h, ridge_w, ridge_l. Common: freq, P_in.',
            additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }] },
          },
          meshSize: numberSchema('COMSOL mesh size parameter hauto (1=extremely fine, 9=extremely coarse). Default 4 for 2D, 5 for 3D.', {
            minimum: 1,
            maximum: 9,
            default: 4,
          }),
          solve: booleanSchema('If true, build the mesh and solve the frequency-domain study immediately.', false),
          overwrite: booleanSchema('Allow replacing an existing output file.', false),
          timeoutSec: numberSchema('Timeout for model creation (and solve when requested) in seconds.', {
            minimum: 10,
            maximum: 7200,
            default: 900,
          }),
        },
      },
      async (args = {}) => {
        const template = args.template ?? 'coaxial_conical_gap'
        if (!ALLOWED_TEMPLATES.includes(template)) {
          fail('UNKNOWN_TEMPLATE', `Unknown template: ${template}; supported: ${ALLOWED_TEMPLATES.join(', ')}`)
        }
        const defaultMeshSize = template === 'rectangular_slot_launcher' ? 5 : 4
        const meshSize = ensureInteger(args.meshSize, 'meshSize', { min: 1, max: 9, fallback: defaultMeshSize })
        const stamp = timestampCompact()
        const baseName = args.name ? safeFilename(args.name, 'model') : `${template}_${stamp}`
        const outputPath = assertOutputMphPath(
          prepareOutputPath(
            args.outputPath,
            config.allowedRoots,
            path.join(config.modelsDir, `${baseName}.mph`),
          ),
        )
        if (fs.existsSync(outputPath) && !args.overwrite) {
          fail('OUTPUT_EXISTS', `Output model already exists: ${outputPath}. Pass overwrite=true to replace it.`)
        }
        const templateParams = ensureStrictParams(args.templateParams, { required: false, label: 'templateParams' }) ?? {}
        const timeoutMs = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 7200, fallback: 900 }) * 1000
        const record = await runDriverSync({
          kind: 'create_model',
          title: `Create ${template}`,
          input: { template, outputPath, templateParams, meshSize, solve: Boolean(args.solve) },
          action: 'create_model',
          payload: {
            template,
            outputPath,
            overwrite: Boolean(args.overwrite),
            solve: Boolean(args.solve),
            meshSize,
            templateParams,
          },
          timeoutMs,
        })
        const result = record.result ?? {}
        const fileCheck = fs.existsSync(outputPath)
          ? { exists: true, sizeBytes: fs.statSync(outputPath).size }
          : { exists: false }
        return {
          ok: record.status === 'succeeded' && fileCheck.exists && fileCheck.sizeBytes > 0,
          status: record.status,
          jobId: record.id,
          logPath: record.logPath,
          template,
          outputPath,
          fileCheck,
          solved: Boolean(result.solved),
          s11: result.s11 ?? null,
          s21: result.s21 ?? null,
          slotField: result.slotField ?? null,
          model: result.model ?? null,
          modelingAssumptions: result.modelingAssumptions ?? [],
          warnings: result.geometryWarning ? [result.geometryWarning] : [],
          error: record.error,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- set params
  tools.push(
    makeTool(
      'comsol_set_parameters',
      '修改模型全局参数并另存，随后重新加载核对。支持 40[mm]、2.45[GHz] 等表达式。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath', 'params'],
        properties: {
          modelPath: stringSchema('Absolute path to the source .mph model. It is never modified.'),
          params: paramsSchema,
          outputPath: stringSchema('Absolute output .mph path inside the workspace. Defaults to runs/<name>__params_<timestamp>.mph.'),
          overwrite: booleanSchema('Allow replacing an existing output file. Default false.', false),
          allowNewParams: booleanSchema('If true, allow creating parameters that do not already exist.', false),
          timeoutSec: numberSchema('Timeout in seconds.', { minimum: 10, maximum: 3600, default: 300 }),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        const params = ensureStrictParams(args.params, { required: true, label: 'params' })
        const outputPath = assertOutputMphPath(
          prepareOutputPath(
            args.outputPath,
            config.allowedRoots,
            path.join(config.runsDir, `${safeFilename(info.path)}__params_${timestampCompact()}.mph`),
          ),
        )
        assertNotSamePath(info.path, outputPath)
        if (fs.existsSync(outputPath) && !args.overwrite) {
          fail('OUTPUT_EXISTS', `Output model already exists: ${outputPath}. Pass overwrite=true to replace it.`)
        }
        const timeoutMs = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 3600, fallback: 300 }) * 1000
        const record = await runDriverSync({
          kind: 'set_parameters',
          title: `Set parameters on ${path.basename(info.path)}`,
          input: { modelPath: info.path, outputPath, params, allowNewParams: Boolean(args.allowNewParams) },
          action: 'set_params',
          payload: { modelPath: info.path, outputPath, params, allowNewParams: Boolean(args.allowNewParams) },
          timeoutMs,
        })
        const result = record.result ?? {}
        const verification = Array.isArray(result.verification) ? result.verification : []
        const allVerified = verification.length > 0 && verification.every((item) => item.ok === true)
        return {
          ok: record.status === 'succeeded' && allVerified && fs.existsSync(outputPath),
          status: allVerified ? record.status : record.status === 'succeeded' ? 'verification_failed' : record.status,
          jobId: record.id,
          logPath: record.logPath,
          sourceModel: info.path,
          outputPath,
          paramsApplied: result.paramsApplied ?? null,
          verification,
          allVerified,
          error: record.error,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- run model
  tools.push(
    makeTool(
      'comsol_run_model',
      '运行已有 .mph：可改参数、选择研究、求解并另存。默认异步；engine="batch" 使用 comsolbatch。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath'],
        properties: {
          modelPath: stringSchema('Absolute path to the source .mph model.'),
          outputPath: stringSchema('Absolute output .mph path inside the workspace. Defaults to runs/<name>__run_<timestamp>.mph.'),
          overwrite: booleanSchema('Allow replacing an existing output file. Default false.', false),
          study: stringSchema('Optional study tag (for example std1). When omitted, all study steps are run in order.'),
          params: paramsSchema,
          solve: booleanSchema('If false, only load/apply parameters/save without running a study.', true),
          engine: {
            type: 'string',
            description: 'Execution engine. "java" uses the standalone COMSOL Java API; "batch" uses comsolbatch.exe.',
            enum: ['java', 'batch'],
            default: 'java',
          },
          timeoutSec: numberSchema('Per-run timeout in seconds.', { minimum: 10, maximum: 86400, default: 900 }),
          wait: booleanSchema('Wait for completion and return the final job summary instead of only a job id.', false),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        const outputPath = assertOutputMphPath(
          prepareOutputPath(
            args.outputPath,
            config.allowedRoots,
            path.join(config.runsDir, `${safeFilename(info.path)}__run_${timestampCompact()}.mph`),
          ),
        )
        assertNotSamePath(info.path, outputPath)
        if (fs.existsSync(outputPath) && !args.overwrite) {
          fail('OUTPUT_EXISTS', `Output model already exists: ${outputPath}. Pass overwrite=true to replace it.`)
        }
        const params = ensureStrictParams(args.params, { required: false, label: 'params' })
        const solve = args.solve !== false
        const engine = args.engine ?? 'java'
        if (engine !== 'java' && engine !== 'batch') {
          fail('INVALID_ENGINE', `engine must be "java" or "batch", got: ${engine}`)
        }
        const timeoutSec = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 86400, fallback: 900 })
        const timeoutMs = timeoutSec * 1000

        if (engine === 'batch') {
          const record = startAsyncJob({
            kind: 'run_model_batch',
            title: `Run (batch) ${path.basename(info.path)}`,
            input: { modelPath: info.path, outputPath, study: args.study, params, solve },
            runner: (jobRecord) => async ({ setProgress, signal }) => {
              const result = await runComsolBatch({
                jobRecord,
                modelPath: info.path,
                outputPath,
                study: args.study,
                params,
                solve,
                timeoutMs,
                signal,
                setProgress,
              })
              return result
            },
          })
          const batchSummary = args.wait ? await maybeWait(record, true, timeoutMs + 90_000) : jobs.summarize(record)
          return {
            ok: args.wait ? batchSummary.status === 'succeeded' : true,
            accepted: true,
            jobId: record.id,
            status: batchSummary.status ?? record.status,
            engine,
            outputPath,
            ...batchSummary,
          }
        }

        const record = startAsyncJob({
          kind: 'run_model',
          title: `Run ${path.basename(info.path)}`,
          input: { modelPath: info.path, outputPath, study: args.study, params, solve },
          runner: (jobRecord) => async ({ setProgress, signal }) => {
            setProgress('running', 'Loading model in COMSOL')
            const run = await driver.runAction({
              action: 'run',
              payload: { modelPath: info.path, outputPath, study: args.study, params, solve },
              jobDir: jobRecord.jobDir,
              jobId: jobRecord.id,
              timeoutMs,
              signal,
            })
            const outputExists = fs.existsSync(outputPath)
            const outputSize = outputExists ? fs.statSync(outputPath).size : 0
            const ok = run.ok && outputExists && outputSize > 0
            let logText = ''
            try {
              logText = fs.existsSync(run.logPath) ? fs.readFileSync(run.logPath, 'utf8') : ''
            } catch {
              logText = ''
            }
            const studiesRun = run.result?.studiesRun ?? []
            const solutions = run.result?.solutions ?? []
            const executionEvidence = {
              processStarted: run.exitCode !== null || Boolean(run.result),
              modelLoaded: /MODEL_LOADED=/.test(logText),
              solveRequested: solve,
              studiesRun,
              solutionsFound: solutions.length,
              solveCompleted: ok && solve && studiesRun.length > 0 && solutions.length > 0,
              outputWritten: outputExists && outputSize > 0,
              bridgeExitCode: run.exitCode,
              timedOut: run.timedOut,
              cancelled: run.cancelled,
            }
            return {
              ok,
              status: ok ? 'succeeded' : run.status,
              result: {
                ...(run.result ?? {}),
                outputPath,
                outputExists,
                outputSizeBytes: outputSize,
                jobId: jobRecord.id,
                logPath: run.logPath,
                executionEvidence,
              },
              error: ok
                ? null
                : run.error ?? {
                    code: 'OUTPUT_MISSING',
                    message: 'COMSOL reported success but the expected output .mph was not produced.',
                  },
            }
          },
        })
        const summary = args.wait ? await maybeWait(record, true, timeoutMs) : jobs.summarize(record)
        return {
          ok: args.wait ? summary.status === 'succeeded' : true,
          accepted: true,
          jobId: record.id,
          status: summary.status ?? record.status,
          engine,
          outputPath,
          ...summary,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- sweep
  tools.push(
    makeTool(
      'comsol_parameter_sweep',
      '对参数做笛卡尔积扫描，每组独立加载、求解和保存。串行执行，记录每组状态、耗时、日志和输出；超过阈值需 confirm=true。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath', 'parameters'],
        properties: {
          modelPath: stringSchema('Absolute path to the source .mph model.'),
          parameters: {
            type: 'object',
            description: 'Map of parameter name to an array of values, for example {"r_tip_out": ["5.5", "6"], "freq": ["2.4[GHz]", "2.45[GHz]"]}.',
            additionalProperties: {
              type: 'array',
              items: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            },
          },
          study: stringSchema('Optional study tag to solve for each combination.'),
          outputDir: stringSchema('Absolute output directory inside the workspace. Defaults to sweeps/<name>__<timestamp>.'),
          overwrite: booleanSchema('Allow replacing existing per-combination output models. Default false.', false),
          confirm: booleanSchema('Explicitly confirm runs whose combination count exceeds maxSweepCombinations.', false),
          stopOnError: booleanSchema('Stop the sweep at the first failed combination.', true),
          timeoutSec: numberSchema('Timeout per combination in seconds.', { minimum: 10, maximum: 86400, default: 900 }),
          maxCombinations: numberSchema('Safety threshold for the number of combinations.', {
            minimum: 1,
            maximum: 100000,
          }),
          resumeJobId: stringSchema('Optional earlier sweep job id whose completed combinations should be skipped.'),
          wait: booleanSchema('Wait for completion and return the final sweep summary.', false),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        if (!args.parameters || typeof args.parameters !== 'object' || Array.isArray(args.parameters)) {
          fail('MISSING_PARAMETERS', 'parameters must be an object mapping names to value arrays')
        }
        const normalized = {}
        for (const [rawName, values] of Object.entries(args.parameters)) {
          const name = typeof rawName === 'string' ? rawName.trim() : ''
          if (!name) fail('INVALID_SWEEP_VALUES', 'Sweep parameter name must be a non-empty string')
          if (!Array.isArray(values) || values.length === 0) {
            fail('INVALID_SWEEP_VALUES', `Parameter ${name} must have a non-empty array of values`)
          }
          normalized[name] = values.map((value, idx) => {
            if (typeof value === 'string') {
              if (value.trim() === '') fail('INVALID_SWEEP_VALUES', `Parameter ${name}[${idx}] must not be empty`)
              return value.trim()
            }
            if (typeof value === 'number' && Number.isFinite(value)) return String(value)
            fail('INVALID_SWEEP_VALUES', `Parameter ${name}[${idx}] must be a non-empty string or finite number`, { value })
          })
        }
        if (Object.keys(normalized).length === 0) {
          fail('MISSING_PARAMETERS', 'parameters must contain at least one parameter with values to sweep')
        }
        const combos = combosOf(normalized)
        const limit = ensureInteger(args.maxCombinations, 'maxCombinations', {
          min: 1,
          max: 100000,
          fallback: config.maxSweepCombinations,
        })
        const timeoutSec = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 86400, fallback: 900 })
        if (combos.length > limit && !args.confirm) {
          return {
            ok: false,
            status: 'confirmation_required',
            combinations: combos.length,
            threshold: limit,
            estimate: {
              runs: combos.length,
              timeoutSecPerRun: timeoutSec,
              worstCaseWallClockSec: combos.length * timeoutSec,
              note: 'Each combination runs as a separate COMSOL process and can occupy a license seat for its duration.',
            },
            message:
              'The sweep exceeds the configured safety threshold. Re-run with confirm=true after checking the estimated cost.',
          }
        }

        const outputDir = assertInsideRoots(
          args.outputDir ? path.resolve(args.outputDir) : path.join(config.sweepsDir, `${safeFilename(info.path)}__${timestampCompact()}`),
          config.allowedRoots,
          'sweep outputDir',
        )
        ensureDir(outputDir)
        const timeoutMs = timeoutSec * 1000

        let previous = null
        if (args.resumeJobId) {
          const safeResumeId = assertSafeJobId(args.resumeJobId, 'resumeJobId')
          const stateFile = path.join(config.jobsDir, safeResumeId, 'sweep.json')
          if (!fs.existsSync(stateFile)) {
            fail('RESUME_JOB_NOT_FOUND', `Sweep state file not found for resumeJobId: ${safeResumeId}`)
          }
          try {
            previous = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
          } catch (error) {
            fail('RESUME_STATE_INVALID', `Could not parse sweep.json for ${safeResumeId}: ${String(error?.message ?? error)}`)
          }
        }
        const previousBySig = new Map()
        for (const item of previous?.results ?? []) {
          if (item?.status === 'succeeded' && item.params) {
            const sig = comboSignature(item.params)
            if (sig && (!item.outputPath || fs.existsSync(item.outputPath))) {
              previousBySig.set(sig, item)
            }
          }
        }
        const resumedResults = []
        const previousCompleted = new Set()
        for (let index = 0; index < combos.length; index += 1) {
          const matched = previousBySig.get(comboSignature(combos[index]))
          if (matched) {
            previousCompleted.add(index)
            resumedResults.push({ ...matched, index })
          }
        }

        const record = startAsyncJob({
          kind: 'parameter_sweep',
          title: `Sweep ${path.basename(info.path)} (${combos.length} combinations)`,
          input: { modelPath: info.path, parameters: normalized, study: args.study, outputDir },
          runner: (jobRecord) => async ({ setProgress, signal }) => {
            const state = {
              jobId: jobRecord.id,
              modelPath: info.path,
              parameters: normalized,
              study: args.study ?? null,
              outputDir,
              combos,
              results: resumedResults.slice(),
              startedAt: new Date().toISOString(),
            }
            const stateFile = path.join(jobRecord.jobDir, 'sweep.json')
            const persist = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8')
            fs.writeFileSync(
              jobRecord.logPath,
              `# COMSOL parameter sweep ${jobRecord.id}\n# model ${info.path}\n# combinations ${combos.length}\n# started ${new Date().toISOString()}\n\n`,
              'utf8',
            )
            const logLine = (line) => fs.appendFileSync(jobRecord.logPath, `${new Date().toISOString()} ${line}\n`, 'utf8')
            persist()

            const paramNames = Object.keys(normalized)
            const writeSummary = () => {
              const header = [
                'index',
                ...paramNames,
                'status',
                'outputPath',
                'outputExists',
                'outputSizeBytes',
                'durationMs',
                'errorCode',
                'errorMessage',
                'logPath',
              ]
              const rows = state.results
                .slice()
                .sort((a, b) => a.index - b.index)
                .map((item) => [
                  item.index,
                  ...paramNames.map((name) => item.params?.[name] ?? ''),
                  item.status,
                  item.outputPath ?? '',
                  item.outputExists ?? false,
                  item.outputSizeBytes ?? '',
                  item.durationMs ?? '',
                  item.error?.code ?? '',
                  item.error?.message ?? '',
                  item.logPath ?? '',
                ])
              writeCsvFile(path.join(jobRecord.jobDir, 'sweep_summary.csv'), header, rows)
              writeCsvFile(path.join(outputDir, `sweep_summary_${jobRecord.id}.csv`), header, rows)
              const stable = path.join(outputDir, 'sweep_summary.csv')
              if (args.overwrite || !fs.existsSync(stable)) {
                writeCsvFile(stable, header, rows)
                return stable
              }
              return path.join(jobRecord.jobDir, 'sweep_summary.csv')
            }

            const base = safeFilename(info.path)
            const usedOutputKeys = new Set()
            const comboOutputs = combos.map((combo, index) => {
              let label = comboLabel(combo)
              if (label.length > 100) label = `${label.slice(0, 88)}__c${String(index + 1).padStart(4, '0')}`
              let filename = `${base}__${label}.mph`
              const keyOf = (name) => (process.platform === 'win32' ? name.toLowerCase() : name)
              if (usedOutputKeys.has(keyOf(filename))) {
                filename = `${base}__${label}__c${String(index + 1).padStart(4, '0')}.mph`
              }
              usedOutputKeys.add(keyOf(filename))
              const full = path.join(outputDir, filename)
              assertNotSamePath(info.path, full)
              return full
            })

            for (let index = 0; index < combos.length; index += 1) {
              if (signal.aborted) break
              if (previousCompleted.has(index)) continue
              const combo = combos[index]
              const comboOutput = comboOutputs[index]
              if (!args.overwrite && fs.existsSync(comboOutput)) {
                const existsEntry = {
                  index,
                  params: combo,
                  status: 'failed',
                  outputPath: comboOutput,
                  outputExists: true,
                  outputSizeBytes: fs.statSync(comboOutput).size,
                  durationMs: 0,
                  logPath: null,
                  error: {
                    code: 'OUTPUT_EXISTS',
                    message: `Combination output already exists: ${comboOutput}. Pass overwrite=true to replace it.`,
                  },
                }
                state.results = state.results.filter((item) => item.index !== index).concat(existsEntry).sort((a, b) => a.index - b.index)
                persist()
                logLine(`combination ${index + 1}/${combos.length} OUTPUT_EXISTS ${JSON.stringify(combo)} ${comboOutput}`)
                if (args.stopOnError !== false) {
                  const summaryCsv = writeSummary()
                  return {
                    ok: false,
                    status: 'failed',
                    result: {
                      modelPath: info.path,
                      outputDir,
                      combinations: combos.length,
                      completed: state.results.filter((item) => item.status === 'succeeded').length,
                      failed: state.results.filter((item) => item.status !== 'succeeded').length,
                      stoppedAt: index,
                      results: state.results,
                      stateFile,
                      summaryCsv,
                    },
                    error: existsEntry.error,
                  }
                }
                continue
              }
              setProgress('sweep', `Combination ${index + 1}/${combos.length}: ${JSON.stringify(combo)}`)
              const run = await driver.runAction({
                action: 'run',
                payload: {
                  modelPath: info.path,
                  outputPath: comboOutput,
                  study: args.study,
                  params: combo,
                  solve: true,
                },
                jobDir: path.join(jobRecord.jobDir, 'runs', String(index + 1).padStart(4, '0')),
                jobId: `${jobRecord.id}-${index + 1}`,
                timeoutMs,
                signal,
              })
              const entry = {
                index,
                params: combo,
                status: run.ok ? 'succeeded' : run.status,
                outputPath: comboOutput,
                outputExists: fs.existsSync(comboOutput),
                outputSizeBytes: fs.existsSync(comboOutput) ? fs.statSync(comboOutput).size : 0,
                durationMs: run.durationMs,
                logPath: run.logPath,
                error: run.ok ? null : run.error,
              }
              state.results = state.results.filter((item) => item.index !== index).concat(entry).sort((a, b) => a.index - b.index)
              persist()
              logLine(`combination ${index + 1}/${combos.length} ${entry.status} ${JSON.stringify(combo)} ${entry.durationMs}ms output=${entry.outputPath}`)
              if (signal.aborted || run.cancelled) {
                logLine('sweep cancelled')
                const summaryCsv = writeSummary()
                return {
                  ok: false,
                  status: 'cancelled',
                  result: {
                    modelPath: info.path,
                    outputDir,
                    combinations: combos.length,
                    succeeded: state.results.filter((item) => item.status === 'succeeded').length,
                    failed: state.results.filter((item) => item.status !== 'succeeded').length,
                    stoppedAt: index,
                    results: state.results,
                    stateFile,
                    summaryCsv,
                  },
                  error: { code: 'JOB_CANCELLED', message: 'The parameter sweep was cancelled.' },
                }
              }
              if (!run.ok && args.stopOnError !== false) {
                const summaryCsv = writeSummary()
                return {
                  ok: false,
                  status: 'failed',
                  result: {
                    modelPath: info.path,
                    outputDir,
                    combinations: combos.length,
                    completed: state.results.filter((item) => item.status === 'succeeded').length,
                    failed: state.results.filter((item) => item.status !== 'succeeded').length,
                    stoppedAt: index,
                    results: state.results,
                    stateFile,
                    summaryCsv,
                  },
                  error: run.error ?? { code: 'SWEEP_COMBINATION_FAILED', message: `Combination ${index + 1} failed` },
                }
              }
            }

            if (signal.aborted) {
              logLine('sweep cancelled')
              const summaryCsv = writeSummary()
              return {
                ok: false,
                status: 'cancelled',
                result: {
                  modelPath: info.path,
                  outputDir,
                  combinations: combos.length,
                  succeeded: state.results.filter((item) => item.status === 'succeeded').length,
                  failed: state.results.filter((item) => item.status !== 'succeeded').length,
                  results: state.results,
                  stateFile,
                  summaryCsv,
                },
                error: { code: 'JOB_CANCELLED', message: 'The parameter sweep was cancelled.' },
              }
            }

            const succeeded = state.results.filter((item) => item.status === 'succeeded').length
            const failed = state.results.filter((item) => item.status !== 'succeeded').length
            logLine(`sweep finished: succeeded=${succeeded} failed=${failed} total=${combos.length}`)
            const summaryCsv = writeSummary()
            return {
              ok: failed === 0 && succeeded === combos.length,
              status: failed === 0 && succeeded === combos.length ? 'succeeded' : 'failed',
              result: {
                modelPath: info.path,
                outputDir,
                combinations: combos.length,
                succeeded,
                failed,
                results: state.results,
                stateFile,
                summaryCsv,
              },
              error:
                failed === 0 && succeeded === combos.length
                  ? null
                  : { code: 'SWEEP_INCOMPLETE', message: `${failed} of ${combos.length} combinations did not succeed` },
            }
          },
        })
        const summary = args.wait ? await maybeWait(record, true, timeoutMs * Math.max(1, combos.length)) : jobs.summarize(record)
        return {
          ok: args.wait ? summary.status === 'succeeded' : true,
          accepted: true,
          jobId: record.id,
          status: summary.status ?? record.status,
          outputDir,
          combinations: combos.length,
          summaryCsv: summary.result?.summaryCsv ?? null,
          ...summary,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- job status
  tools.push(
    makeTool(
      'comsol_get_job_status',
      '查询任务状态、进度、耗时和日志路径；省略 jobId 时列出最近任务。',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: stringSchema('Job id returned by a run/sweep/create tool.'),
          limit: numberSchema('Maximum number of recent jobs when jobId is omitted.', { minimum: 1, maximum: 100, default: 20 }),
        },
      },
      async (args = {}) => {
        if (args.jobId !== undefined && args.jobId !== null && args.jobId !== '') {
          const safeId = assertSafeJobId(args.jobId)
          const record = jobs.get(safeId)
          if (!record) fail('JOB_NOT_FOUND', `Unknown job: ${safeId}`)
          let logTail = null
          try {
            if (fs.existsSync(record.logPath)) {
              const text = fs.readFileSync(record.logPath, 'utf8')
              logTail = text.split(/\r?\n/).slice(-25).join('\n')
            }
          } catch {
            // ignore
          }
          return { ok: true, job: jobs.summarize(record), logTail }
        }
        const limit = ensureInteger(args.limit, 'limit', { min: 1, max: 100, fallback: 20 })
        return {
          ok: true,
          jobs: jobs.list(limit).map((record) => jobs.summarize(record)),
        }
      },
    ),
  )

  // ---------------------------------------------------------------- read log
  tools.push(
    makeTool(
      'comsol_read_log',
      '读取任务日志，按许可、网格、收敛、几何、材料、文件等类别给出诊断和置信度。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['jobId'],
        properties: {
          jobId: stringSchema('Job id whose log should be analysed.'),
          maxBytes: numberSchema('Maximum log bytes to read from the end of the file.', {
            minimum: 1024,
            maximum: 20 * 1024 * 1024,
            default: 2 * 1024 * 1024,
          }),
        },
      },
      async (args = {}) => {
        const safeId = assertSafeJobId(args.jobId)
        const record = jobs.get(safeId)
        if (!record) fail('JOB_NOT_FOUND', `Unknown job: ${safeId}`)
        if (!fs.existsSync(record.logPath)) fail('LOG_NOT_FOUND', `No log file for job ${safeId}: ${record.logPath}`)
        const maxBytes = ensureFiniteNumber(args.maxBytes, 'maxBytes', { min: 1024, max: 20 * 1024 * 1024, fallback: 2 * 1024 * 1024 })
        const stat = fs.statSync(record.logPath)
        const start = Math.max(0, stat.size - maxBytes)
        const buffer = Buffer.alloc(stat.size - start)
        const fd = fs.openSync(record.logPath, 'r')
        try {
          fs.readSync(fd, buffer, 0, buffer.length, start)
        } finally {
          fs.closeSync(fd)
        }
        const safeBuffer = start > 0 ? trimLeadingUtf8Continuation(buffer) : buffer
        const analysis = analyzeLog(decodeBuffer(safeBuffer), record)
        return {
          ok: true,
          job: jobs.summarize(record),
          logPath: record.logPath,
          readBytes: buffer.length,
          totalBytes: stat.size,
          truncated: start > 0,
          analysis,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- export
  tools.push(
    makeTool(
      'comsol_export_results',
      '从已求解模型导出 S 参数、表格、点/线数据、积分和 PNG。变量或端口不存在时会报错，不会假设它们存在。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath'],
        properties: {
          modelPath: stringSchema('Absolute path to a solved .mph model.'),
          outputDir: stringSchema('Absolute output directory inside the workspace. Defaults to exports/<name>__<timestamp>.'),
          overwrite: booleanSchema('Allow replacing existing export files. Default false.', false),
          dataset: stringSchema('Optional default dataset tag applied to export items that do not specify one.'),
          sParameters: booleanSchema('Export all port S-parameters found in the model to CSV.', false),
          tableExpressions: stringArraySchema('Global expressions to export as a numeric CSV table, for example ["ewfd.S11", "ewfd.S21"].'),
          fieldImages: {
            type: 'array',
            description: 'Field images to render as PNG.',
            items: {
              type: 'object',
              required: ['expr'],
              additionalProperties: false,
              properties: {
                expr: stringSchema('Field expression, for example ewfd.normE.'),
                filename: stringSchema('Output PNG filename.'),
                title: stringSchema('Optional plot title.'),
                dataset: stringSchema('Optional dataset tag.'),
              },
            },
          },
          lines: {
            type: 'array',
            description: 'Sample field values along a straight line.',
            items: {
              type: 'object',
              required: ['exprs', 'start', 'end'],
              additionalProperties: false,
              properties: {
                exprs: stringArraySchema('Expressions to sample.'),
                start: { type: 'array', items: { type: 'number' }, description: 'Start coordinates, e.g. [r,z] or [x,y,z].' },
                end: { type: 'array', items: { type: 'number' }, description: 'End coordinates.' },
                points: numberSchema('Number of sample points.', { minimum: 2, maximum: 10000, default: 100 }),
                dataset: stringSchema('Optional dataset tag.'),
                filename: stringSchema('Output CSV filename.'),
              },
            },
          },
          samples: {
            type: 'array',
            description: 'Sample field values at explicit coordinates.',
            items: {
              type: 'object',
              required: ['exprs', 'coordinates'],
              additionalProperties: false,
              properties: {
                exprs: stringArraySchema('Expressions to sample.'),
                coordinates: coordinatesSchema,
                dataset: stringSchema('Optional dataset tag.'),
                filename: stringSchema('Output CSV filename.'),
              },
            },
          },
          integrals: {
            type: 'array',
            description: 'Integral/max/min/average evaluations exported as CSV.',
            items: {
              type: 'object',
              required: ['exprs'],
              additionalProperties: false,
              properties: {
                exprs: stringArraySchema('Expressions to evaluate.'),
                evalKind: {
                  type: 'string',
                  enum: ALLOWED_INTEGRAL_KINDS,
                  default: 'volume_integral',
                },
                selection: selectionSchema,
                dataset: stringSchema('Optional dataset tag.'),
                filename: stringSchema('Output CSV filename.'),
              },
            },
          },
          timeoutSec: numberSchema('Timeout in seconds.', { minimum: 10, maximum: 3600, default: 600 }),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        const outputDir = assertInsideRoots(
          args.outputDir ? path.resolve(args.outputDir) : path.join(config.exportsDir, `${safeFilename(info.path)}__${timestampCompact()}`),
          config.allowedRoots,
          'export outputDir',
        )
        const defaultDataset = typeof args.dataset === 'string' && args.dataset.trim() ? args.dataset.trim() : undefined
        const items = []
        if (args.sParameters) {
          items.push({ kind: 'sparameters', outputDir, filename: 's_parameters.csv', dataset: defaultDataset })
        }
        if (args.tableExpressions !== undefined) {
          if (!Array.isArray(args.tableExpressions)) {
            fail('INVALID_EXPORT_ITEM', 'tableExpressions must be an array of non-empty strings')
          }
          if (args.tableExpressions.length > 0) {
            const exprs = ensureStringArray(args.tableExpressions, 'tableExpressions', 'INVALID_EXPORT_ITEM')
            items.push({ kind: 'table', outputDir, filename: 'table.csv', exprs, dataset: defaultDataset })
          }
        }
        for (const [index, image] of (args.fieldImages ?? []).entries()) {
          if (!image || typeof image.expr !== 'string' || image.expr.trim() === '') {
            fail('INVALID_EXPORT_ITEM', `fieldImages[${index}] needs a non-empty expr string`)
          }
          items.push({
            kind: 'image',
            outputDir,
            expr: image.expr.trim(),
            filename: assertSafeExportFilename(image.filename, `field_${index + 1}.png`),
            title: image.title,
            dataset: image.dataset ?? defaultDataset,
          })
        }
        for (const [index, line] of (args.lines ?? []).entries()) {
          const exprs = ensureStringArray(line?.exprs, `lines[${index}].exprs`, 'INVALID_EXPORT_ITEM')
          const bounds = ensureLineBounds(line?.start, line?.end, `lines[${index}]`)
          const points = ensureInteger(line?.points, `lines[${index}].points`, { min: 2, max: 10000, fallback: 100 })
          items.push({
            kind: 'line',
            outputDir,
            exprs,
            start: bounds.start,
            end: bounds.end,
            points,
            dataset: line?.dataset ?? defaultDataset,
            filename: assertSafeExportFilename(line?.filename, `line_${index + 1}.csv`),
          })
        }
        for (const [index, sample] of (args.samples ?? []).entries()) {
          const exprs = ensureStringArray(sample?.exprs, `samples[${index}].exprs`, 'INVALID_EXPORT_ITEM')
          const coordinates = ensureCoordinateList(sample?.coordinates, `samples[${index}].coordinates`)
          items.push({
            kind: 'samples',
            outputDir,
            exprs,
            coordinates,
            dataset: sample?.dataset ?? defaultDataset,
            filename: assertSafeExportFilename(sample?.filename, `samples_${index + 1}.csv`),
          })
        }
        for (const [index, integral] of (args.integrals ?? []).entries()) {
          const exprs = ensureStringArray(integral?.exprs, `integrals[${index}].exprs`, 'INVALID_EXPORT_ITEM')
          const evalKind = integral?.evalKind ?? 'volume_integral'
          if (!ALLOWED_INTEGRAL_KINDS.includes(evalKind)) {
            fail(
              'INVALID_EXPORT_ITEM',
              `integrals[${index}].evalKind must be one of ${ALLOWED_INTEGRAL_KINDS.join(', ')}, got: ${evalKind}`,
            )
          }
          items.push({
            kind: 'integral',
            outputDir,
            exprs,
            evalKind,
            selection: integral?.selection,
            dataset: integral?.dataset ?? defaultDataset,
            filename: assertSafeExportFilename(integral?.filename, `integral_${index + 1}.csv`),
          })
        }
        if (items.length === 0) fail('NO_EXPORT_ITEMS', 'At least one export item is required.')
        const seenNames = new Set()
        const duplicates = []
        for (const item of items) {
          const key = process.platform === 'win32' ? item.filename.toLowerCase() : item.filename
          if (seenNames.has(key)) duplicates.push(item.filename)
          else seenNames.add(key)
        }
        if (duplicates.length > 0) {
          fail('DUPLICATE_FILENAME', `Duplicate export filenames: ${[...new Set(duplicates)].join(', ')}`)
        }
        ensureDir(outputDir)
        if (!args.overwrite) {
          const collisions = items
            .map((item) => path.join(outputDir, item.filename))
            .filter((target) => fs.existsSync(target))
          if (collisions.length > 0) {
            fail('OUTPUT_EXISTS', `Export target(s) already exist: ${collisions.join(', ')}. Pass overwrite=true to replace them.`, {
              collisions,
            })
          }
        }

        const timeoutMs = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 3600, fallback: 600 }) * 1000
        const record = await runDriverSync({
          kind: 'export_results',
          title: `Export results from ${path.basename(info.path)}`,
          input: { modelPath: info.path, outputDir, items },
          action: 'export',
          payload: { modelPath: info.path, items },
          timeoutMs,
        })
        const result = record.result ?? {}
        const exported = Array.isArray(result.items) ? result.items : []
        const fileChecks = exported.map((item) => {
          const exists = item.path ? fs.existsSync(item.path) : false
          return {
            index: item.index,
            kind: item.kind,
            path: item.path ?? null,
            exists,
            sizeBytes: exists ? fs.statSync(item.path).size : 0,
            rows: item.rows ?? null,
            ok: Boolean(item.ok && exists),
            error: item.error ?? null,
          }
        })
        const ok = record.status === 'succeeded' && fileChecks.every((item) => item.ok)
        return {
          ok,
          status: record.status,
          jobId: record.id,
          logPath: record.logPath,
          modelPath: info.path,
          outputDir,
          items: exported,
          fileChecks,
          error: record.error,
        }
      },
    ),
  )

  // ---------------------------------------------------------------- evaluate
  tools.push(
    makeTool(
      'comsol_evaluate_results',
      '评估全局量、体积/面积分、最大/最小/平均、点/线插值，返回数值和单位。uniformity=true 时按 U=1-(max-min)/(max+min) 计算并标注公式。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['modelPath', 'expressions'],
        properties: {
          modelPath: stringSchema('Absolute path to a solved .mph model.'),
          expressions: stringArraySchema('Expressions to evaluate, for example ["ewfd.normE", "ewfd.S11"].'),
          kind: {
            type: 'string',
            description:
              'Evaluation kind: global (no selection), volume_integral / average / maximum / minimum on domains, surface_integral / surface_average / surface_maximum / surface_minimum on boundaries, point or line via interpolation.',
            enum: ALLOWED_EVAL_KINDS,
            default: 'global',
          },
          selection: selectionSchema,
          dataset: stringSchema('Optional dataset tag. Defaults to the first solution dataset.'),
          coordinates: coordinatesSchema,
          start: { type: 'array', items: { type: 'number' }, description: 'Line start coordinates.' },
          end: { type: 'array', items: { type: 'number' }, description: 'Line end coordinates.' },
          points: numberSchema('Number of points for line evaluation.', { minimum: 2, maximum: 10000, default: 100 }),
          uniformity: booleanSchema(
            'If true, also evaluate max/min/average (matching domain, surface, or line scope) and compute U = 1 - (max-min)/(max+min). The formula is returned explicitly.',
            false,
          ),
          timeoutSec: numberSchema('Timeout in seconds.', { minimum: 10, maximum: 3600, default: 600 }),
        },
      },
      async (args = {}) => {
        const info = assertMphPath(args.modelPath)
        const expressions = ensureStringArray(args.expressions, 'expressions', 'MISSING_EXPRESSIONS')
        const kind = args.kind ?? 'global'
        if (!ALLOWED_EVAL_KINDS.includes(kind)) {
          fail('UNKNOWN_KIND', `Unknown evaluation kind: ${kind}; supported: ${ALLOWED_EVAL_KINDS.join(', ')}`)
        }
        const base = { exprs: expressions, dataset: args.dataset }
        let validatedCoords
        let validatedLine
        let validatedPoints
        if (kind === 'point') {
          validatedCoords = ensureCoordinateList(args.coordinates, 'coordinates')
        }
        if (kind === 'line') {
          validatedLine = ensureLineBounds(args.start, args.end, 'line')
          validatedPoints = ensureInteger(args.points, 'points', { min: 2, max: 10000, fallback: 100 })
        }
        const requests = []
        if (args.uniformity) {
          if (kind === 'global' || kind === 'point') {
            fail(
              'INVALID_UNIFORMITY_KIND',
              `uniformity=true is not supported for kind="${kind}". Use a domain kind (volume_integral/average/maximum/minimum), surface kind (surface_*), or line.`,
            )
          }
          if (kind === 'line') {
            requests.push({
              ...base,
              kind: 'line',
              start: validatedLine.start,
              end: validatedLine.end,
              points: validatedPoints,
            })
          } else if (kind.startsWith('surface_')) {
            const selection = args.selection
            if (kind === 'surface_integral') requests.push({ ...base, kind: 'surface_integral', selection })
            requests.push(
              { ...base, kind: 'surface_maximum', selection },
              { ...base, kind: 'surface_minimum', selection },
              { ...base, kind: 'surface_average', selection },
            )
          } else {
            const selection = args.selection
            if (kind === 'volume_integral') requests.push({ ...base, kind: 'volume_integral', selection })
            requests.push(
              { ...base, kind: 'maximum', selection },
              { ...base, kind: 'minimum', selection },
              { ...base, kind: 'average', selection },
            )
          }
        } else {
          requests.push({
            ...base,
            kind,
            selection: args.selection,
            coordinates: kind === 'point' ? validatedCoords : undefined,
            start: kind === 'line' ? validatedLine.start : undefined,
            end: kind === 'line' ? validatedLine.end : undefined,
            points: kind === 'line' ? validatedPoints : undefined,
          })
        }
        const timeoutMs = ensureFiniteNumber(args.timeoutSec, 'timeoutSec', { min: 10, max: 3600, fallback: 600 }) * 1000
        const record = await runDriverSync({
          kind: 'evaluate_results',
          title: `Evaluate ${expressions.join(', ')}`,
          input: { modelPath: info.path, kind, expressions },
          action: 'evaluate',
          payload: { modelPath: info.path, requests },
          timeoutMs,
        })
        const result = record.result ?? {}
        const evaluations = Array.isArray(result.results) ? result.results : []
        let uniformity = null
        if (args.uniformity) {
          const byKind = Object.fromEntries(evaluations.map((item) => [item.kind, item]))
          uniformity = expressions.map((expr, index) => {
            let max
            let min
            let avg
            if (kind === 'line') {
              const samples = (byKind.line?.values?.[index]?.real?.[0] ?? []).filter((n) => Number.isFinite(n))
              if (samples.length > 0) {
                max = Math.max(...samples)
                min = Math.min(...samples)
                avg = samples.reduce((acc, v) => acc + v, 0) / samples.length
              }
            } else if (kind.startsWith('surface_')) {
              max = byKind.surface_maximum?.values?.[index]?.real?.[0]?.[0]
              min = byKind.surface_minimum?.values?.[index]?.real?.[0]?.[0]
              avg = byKind.surface_average?.values?.[index]?.real?.[0]?.[0]
            } else {
              max = byKind.maximum?.values?.[index]?.real?.[0]?.[0]
              min = byKind.minimum?.values?.[index]?.real?.[0]?.[0]
              avg = byKind.average?.values?.[index]?.real?.[0]?.[0]
            }
            let value = null
            if (Number.isFinite(max) && Number.isFinite(min) && Math.abs(max + min) > 0) {
              value = 1 - (max - min) / (max + min)
            }
            return {
              expr,
              scope: kind === 'line' ? 'line' : kind.startsWith('surface_') ? 'surface' : 'domain',
              maximum: max ?? null,
              minimum: min ?? null,
              average: avg ?? null,
              uniformity: value,
              formula: 'U = 1 - (max - min) / (max + min)',
              applicability:
                'Only meaningful for a non-negative field on the selected domain/boundary/line and when max+min is non-zero. The formula is user-requested, not a COMSOL standard quantity.',
            }
          })
        }
        const ok = record.status === 'succeeded' && evaluations.every((item) => item.ok !== false)
        return {
          ok,
          status: record.status,
          jobId: record.id,
          logPath: record.logPath,
          modelPath: info.path,
          dataset: args.dataset ?? null,
          dataSource: 'COMSOL numerical evaluation on the model solution dataset',
          evaluations,
          uniformity,
          error: record.error,
          uncertainty:
            'Expressions must exist in the model. Units come from COMSOL; a successful evaluation does not validate the physics.',
        }
      },
    ),
  )

  // ---------------------------------------------------------------- cancel
  tools.push(
    makeTool(
      'comsol_cancel_job',
      '取消排队或运行中的任务，运行中的 COMSOL 进程会被终止。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['jobId'],
        properties: {
          jobId: stringSchema('Job id to cancel.'),
          reason: stringSchema('Optional cancellation reason recorded in the job record.'),
        },
      },
      async (args = {}) => {
        const result = jobs.cancel(args.jobId)
        if (result.ok && args.reason) {
          const record = jobs.get(args.jobId)
          if (record) {
            record.cancelReason = args.reason
            jobs._persist(record)
          }
        }
        return result
      },
    ),
  )

  // ---------------------------------------------------------------- batch helper
  async function runComsolBatch({
    jobRecord,
    modelPath,
    outputPath,
    study,
    params,
    solve,
    timeoutMs,
    signal,
    setProgress,
  }) {
    if (!config.comsolHome) fail('COMSOL_NOT_FOUND', 'COMSOL home is not resolved.')
    const layout = resolveComsolLayout(config.comsolHome)
    const exe = layout.executables.batch
    if (!fs.existsSync(exe)) fail('COMSOL_BATCH_MISSING', `comsolbatch executable not found: ${exe}`)
    ensureDir(path.dirname(outputPath))
    const batchLog = path.join(jobRecord.jobDir, 'comsolbatch.log')
    const args = ['-inputfile', modelPath, '-outputfile', outputPath, '-batchlog', batchLog, '-batchlogout']
    if (study) args.push('-study', study)
    if (solve === false) args.push('-norun')
    if (params && Object.keys(params).length > 0) {
      const names = Object.keys(params)
      const values = names.map((name) => params[name])
      if (values.some((value) => String(value).includes(','))) {
        fail('INVALID_BATCH_PARAMETER', 'comsolbatch -plist cannot represent values containing commas; use engine="java".')
      }
      args.push('-pname', names.join(','), '-plist', values.join(','))
    }
    const seconds = Math.max(10, Math.ceil(timeoutMs / 1000))
    args.push('-stoptime', String(seconds))
    fs.writeFileSync(
      jobRecord.logPath,
      [
        `# comsol-agent batch job ${jobRecord.id}`,
        `# started ${new Date().toISOString()}`,
        `# executable ${exe}`,
        `# args ${args.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`,
        '',
      ].join('\n'),
      'utf8',
    )
    setProgress('running', 'Running comsolbatch')
    const startedAt = Date.now()
    const handle = startProcess(exe, args, {
      cwd: jobRecord.jobDir,
      timeoutMs: timeoutMs + 60_000,
      killGraceMs: config.killGraceMs,
      onStdout: (text) => fs.appendFileSync(jobRecord.logPath, text, 'utf8'),
      onStderr: (text) => fs.appendFileSync(jobRecord.logPath, text, 'utf8'),
    })
    const onAbort = () => handle.kill('cancelled')
    if (signal) {
      if (signal.aborted) handle.kill('cancelled')
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let processResult
    try {
      processResult = await handle.promise
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    fs.appendFileSync(
      jobRecord.logPath,
      `\n# finished ${new Date().toISOString()} exit=${processResult.code} timedOut=${processResult.timedOut} cancelled=${processResult.cancelled} durationMs=${processResult.durationMs}\n`,
      'utf8',
    )
    if (fs.existsSync(batchLog)) {
      try {
        const decodedBatchLog = decodeBuffer(fs.readFileSync(batchLog))
        fs.appendFileSync(jobRecord.logPath, `\n# comsolbatch log\n${decodedBatchLog}\n`, 'utf8')
      } catch {
        // ignore
      }
    }
    let actualOutput = null
    if (fs.existsSync(outputPath)) {
      const stat = fs.statSync(outputPath)
      if (stat.mtimeMs >= startedAt - 5000 && stat.size > 0) actualOutput = outputPath
    }
    if (!actualOutput) {
      const candidates = []
      try {
        const dir = path.dirname(outputPath)
        const stem = path.basename(outputPath).replace(/\.mph$/i, '')
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !/\.mph$/i.test(entry.name)) continue
          if (entry.name !== `${stem}.mph` && !entry.name.startsWith(`${stem}_`)) continue
          const full = path.join(dir, entry.name)
          const stat = fs.statSync(full)
          if (stat.mtimeMs >= startedAt - 5000 && stat.size > 0) candidates.push(full)
        }
      } catch {
        // ignore
      }
      const unique = [...new Set(candidates)]
      actualOutput = unique.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null
    }
    const logText = fs.existsSync(jobRecord.logPath) ? fs.readFileSync(jobRecord.logPath, 'utf8') : ''
    const analysis = analyzeLog(logText, jobRecord)
    const fatal = analysis.categories.find((category) => ['preview_model', 'license', 'memory', 'file_access'].includes(category.id))
    const exitOk = !processResult.spawnError && processResult.code === 0
    const outputSize = actualOutput && fs.existsSync(actualOutput) ? fs.statSync(actualOutput).size : 0
    const ok =
      Boolean(actualOutput) &&
      outputSize > 0 &&
      exitOk &&
      !fatal &&
      !processResult.timedOut &&
      !processResult.cancelled
    const status = processResult.cancelled
      ? 'cancelled'
      : processResult.timedOut
        ? 'timeout'
        : ok
          ? 'succeeded'
          : 'failed'
    const error = ok
      ? null
      : processResult.cancelled
        ? { code: 'JOB_CANCELLED', message: 'The comsolbatch process was cancelled.' }
        : processResult.timedOut
          ? { code: 'COMSOL_TIMEOUT', message: `comsolbatch exceeded the ${seconds} s timeout.` }
          : processResult.spawnError
            ? { code: 'BATCH_SPAWN_ERROR', message: processResult.error ?? 'Failed to start comsolbatch.' }
            : fatal
              ? { code: 'BATCH_FATAL_LOG', message: `comsolbatch log contains a likely fatal issue: ${fatal.label}` }
              : !exitOk
                ? { code: 'BATCH_EXIT_NONZERO', message: `comsolbatch exited with code ${processResult.code}.` }
                : { code: 'BATCH_INCOMPLETE', message: 'comsolbatch did not produce a verifiable output .mph file.' }
    return {
      ok,
      status,
      result: {
        engine: 'batch',
        outputPath,
        actualOutputPath: actualOutput,
        outputExists: Boolean(actualOutput),
        outputSizeBytes: outputSize,
        exitCode: processResult.code,
        durationMs: processResult.durationMs,
        command: { executable: exe, args },
        logAnalysis: analysis,
        executionEvidence: {
          processStarted: processResult.code !== null || processResult.timedOut || processResult.cancelled,
          modelLoaded: null,
          solveRequested: solve !== false,
          solveCompleted: ok && solve !== false,
          outputWritten: Boolean(actualOutput) && outputSize > 0,
          exitCode: processResult.code,
          timedOut: processResult.timedOut,
          cancelled: processResult.cancelled,
          note: 'comsolbatch writes model loading and solving into a combined log; modelLoaded is not separately observable for this engine.',
        },
      },
      error,
    }
  }

  return {
    tools,
    dispose: () => jobs.dispose(),
  }
}
