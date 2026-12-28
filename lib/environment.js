import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from './process.js'
import {
  detectComsolHomes,
  resolveComsolLayout,
  evaluateComsolCompatibility,
  PLUGIN_VERSION,
} from './config.js'
import { testWritableDir } from './paths.js'

function fileInfo(target) {
  try {
    const stat = fs.statSync(target)
    return { path: target, exists: true, isFile: stat.isFile(), sizeBytes: stat.size }
  } catch {
    return { path: target, exists: false }
  }
}

function exists(target) {
  try {
    return fs.existsSync(target)
  } catch {
    return false
  }
}

export async function batchVersion(comsolHome) {
  if (!comsolHome) return { ok: false, error: 'COMSOL home is not resolved' }
  const layout = resolveComsolLayout(comsolHome)
  const exe = layout.executables.batch
  if (!exists(exe)) return { ok: false, error: `comsolbatch executable not found: ${exe}` }
  const result = await runProcess(exe, ['-version'], { timeoutMs: 45_000 })
  const text = `${result.stdout}\n${result.stderr}`.trim()
  const match = text.match(/COMSOL Multiphysics\s+([\d.]+)/i)
  return {
    ok: result.code === 0 && Boolean(match),
    version: match ? match[1] : null,
    output: text.slice(0, 2000),
    exitCode: result.code,
    timedOut: result.timedOut,
  }
}

export async function findOnPath(executable) {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which'
  const result = await runProcess(finder, [executable], { timeoutMs: 10_000 })
  if (result.code !== 0) return []
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function detectMatlab() {
  const paths = []
  for (const root of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]) {
    if (!root) continue
    const matlabRoot = path.join(root, 'MATLAB')
    if (!exists(matlabRoot)) continue
    try {
      for (const entry of fs.readdirSync(matlabRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const exe = path.join(matlabRoot, entry.name, 'bin', 'matlab.exe')
        if (exists(exe)) paths.push(exe)
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return paths
}

function readLicenseHints(comsolHome) {
  const licenseFile = path.join(comsolHome, 'license', 'license.dat')
  const infoFile = path.join(comsolHome, 'licenseinfo.ini')
  const envVars = ['LMCOMSOL_LICENSE_FILE', 'COMSOL_LICENSE_FILE', 'LM_LICENSE_FILE']
    .filter((name) => Boolean(process.env[name]))
    .map((name) => ({ name, present: true }))
  const hints = {
    envVars,
    licenseFile: { path: licenseFile, exists: exists(licenseFile) },
    licenseInfoFile: { path: infoFile, exists: exists(infoFile) },
    licenseNumberPresent: false,
    companyFieldEmpty: null,
    status: 'unknown',
    evidence: [],
  }
  if (exists(infoFile)) {
    try {
      const text = fs.readFileSync(infoFile, 'utf8')
      const licenseMatch = text.match(/^LicenseNumber=(.*)$/m)
      const companyMatch = text.match(/^Company=(.*)$/m)
      hints.licenseNumberPresent = Boolean(licenseMatch && licenseMatch[1].trim())
      hints.companyFieldEmpty = companyMatch ? companyMatch[1].trim() === '' : null
      hints.evidence.push('licenseinfo.ini exists and was parsed')
    } catch (error) {
      hints.evidence.push(`licenseinfo.ini could not be parsed: ${String(error?.message ?? error)}`)
    }
  }
  if (envVars.length > 0) hints.evidence.push('license-related environment variables are set')
  if (exists(licenseFile)) hints.evidence.push('a license.dat file exists')
  hints.status = hints.evidence.length > 0 ? 'configured-but-unverified' : 'unknown'
  return hints
}

function detectLiveLink(comsolHome) {
  const mliDir = path.join(comsolHome, 'mli')
  const pluginsDir = path.join(comsolHome, 'plugins')
  let mliJar = null
  try {
    mliJar = fs.readdirSync(pluginsDir).find((name) => /^com\.comsol\.mli_.*\.jar$/i.test(name)) ?? null
  } catch {
    // ignore
  }
  return {
    matlabInterfaceDirectory: fileInfo(mliDir),
    matlabInterfaceJar: mliJar ? fileInfo(path.join(pluginsDir, mliJar)) : null,
    status: exists(mliDir) ? 'installed-unverified' : 'not-found',
  }
}

// Filesystem checks, process probes and explicit unknowns for the environment report.
export async function checkEnvironment({ config, driver, deep = false, logger }) {
  const warnings = [...(config.comsolEnvWarnings ?? [])]
  const unknowns = []
  const detection = config.comsolHome
    ? {
        home: config.comsolHome,
        candidates: config.comsolCandidates ?? [],
        source: config.comsolHomeSource ?? 'config',
      }
    : config.comsolHomeInvalid
      ? { home: null, candidates: [], source: 'config-invalid' }
      : detectComsolHomes()
  const comsolHome = detection.home
  if (config.comsolHomeInvalid) {
    warnings.push(
      `Configured comsolHome is not a valid COMSOL Multiphysics directory: ${config.configuredComsolHome}. Ensure it contains the batch executable and plugins directory.`,
    )
  }

  const platform = {
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    hostname: os.hostname(),
    node: process.version,
    pluginVersion: PLUGIN_VERSION,
    workspaceRoot: config.workspaceRoot,
    workspaceWritable: testWritableDir(config.workspaceRoot),
  }

  const comsol = {
    found: Boolean(comsolHome),
    home: comsolHome,
    source: detection.source ?? 'unknown',
    candidates: detection.candidates,
    executables: {},
    java: {},
    license: null,
    version: null,
    versionSource: null,
  }

  if (comsolHome) {
    const layout = resolveComsolLayout(comsolHome)
    for (const [key, exePath] of Object.entries(layout.executables)) {
      comsol.executables[key] = fileInfo(exePath)
    }
    comsol.java = {
      home: layout.javaHome,
      java: fileInfo(layout.java),
      javac: fileInfo(layout.javac),
      release: null,
    }
    try {
      comsol.java.release = fs.readFileSync(path.join(layout.javaHome, 'release'), 'utf8').split(/\r?\n/)[0] ?? null
    } catch {
      // ignore
    }
    const plugins = layout.plugins
    comsol.pluginsDirectory = fileInfo(plugins)
    const apiJar = fs.existsSync(plugins)
      ? fs.readdirSync(plugins).find((name) => /^com\.comsol\.api_.*\.jar$/i.test(name)) ?? null
      : null
    comsol.apiJar = apiJar ? fileInfo(path.join(plugins, apiJar)) : null
    comsol.license = readLicenseHints(comsolHome)

    const version = await batchVersion(comsolHome)
    comsol.version = version.version
    comsol.versionSource = version.ok ? 'comsolbatch -version' : 'unavailable'
    comsol.versionProbe = version
    if (!version.ok) {
      warnings.push('comsolbatch -version did not return a parseable version; check the installation.')
    }
    if (!comsol.executables.batch.exists) {
      warnings.push('comsolbatch executable is missing; batch-mode execution is unavailable.')
    }
    if (!comsol.java.java.exists || !comsol.java.javac.exists) {
      warnings.push('COMSOL bundled Java runtime/compiler is missing; the Java API bridge cannot run.')
    }
    if (!comsol.apiJar) {
      warnings.push('The COMSOL API jar was not found in the plugins directory.')
    }
  } else {
    warnings.push(
      'No COMSOL installation was detected. Set config.comsolHome (for example D:\\COMSOL62\\Multiphysics) or the COMSOL_HOME environment variable.',
    )
    unknowns.push('COMSOL installation path, version, license and available modules are unknown.')
  }

  const compatibility = evaluateComsolCompatibility(comsol.version)
  if (comsolHome && compatibility.status !== 'verified') {
    warnings.push(compatibility.note)
  }
  if (compatibility.platformSupport !== 'verified') {
    warnings.push(
      `Platform ${compatibility.platform} is not directly verified (verified baseline: win32/x64); verify COMSOL Java paths with deep=true.`,
    )
  }

  const matlabPaths = detectMatlab()
  const matlabOnPath = await findOnPath(process.platform === 'win32' ? 'matlab.exe' : 'matlab')
  const matlab = {
    found: matlabPaths.length > 0 || matlabOnPath.length > 0,
    candidateExecutables: [...new Set([...matlabPaths, ...matlabOnPath])],
    note: 'Presence does not verify the MATLAB license or LiveLink entitlement.',
  }
  const livelink = comsolHome ? detectLiveLink(comsolHome) : { status: 'unknown' }
  if (!matlab.found) unknowns.push('MATLAB was not found; LiveLink for MATLAB is not asserted to be available.')
  unknowns.push(
    'License and module availability are not verified by file checks; use deep=true for a checkout probe.',
  )

  let deepProbe = null
  if (deep && driver) {
    if (!comsolHome) {
      deepProbe = { attempted: false, error: 'COMSOL home is not resolved' }
    } else {
      try {
        deepProbe = await driver.probe({ timeoutMs: 180_000, jobKind: 'environment-probe' })
      } catch (error) {
        deepProbe = { attempted: true, ok: false, error: String(error?.message ?? error) }
      }
    }
  }

  if (deepProbe?.result?.licenseCheckout === 'ok') {
    const note = 'License and module availability are not verified by file checks; use deep=true for a checkout probe.'
    const index = unknowns.indexOf(note)
    if (index >= 0) unknowns.splice(index, 1)
    if (comsol.license) {
      comsol.license.status = 'checkout-verified-in-probe'
      comsol.license.evidence.push('Java API model creation and 3D geometry build succeeded in the deep probe')
    }
  }

  return {
    ok: Boolean(comsolHome),
    checkedAt: new Date().toISOString(),
    platform,
    comsol,
    compatibility,
    matlab,
    livelink,
    deepProbe,
    warnings,
    unknowns,
    interpretation: {
      installation: comsolHome ? 'detected from filesystem and version probe' : 'not detected',
      license: deepProbe?.result?.licenseCheckout === 'ok'
        ? 'Java API license checkout succeeded during this check'
        : 'unknown or unverified; no license claim is made',
      modules: 'not enumerated; module availability follows the local license and is only proven by actually building the physics interface',
    },
  }
}
