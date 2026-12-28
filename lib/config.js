import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureDir } from './paths.js'
import { fail } from './errors.js'

export const PLUGIN_NAME = '@local/comsol-agent'
export const PLUGIN_VERSION = '1.0.0'

export const COMSOL_COMPATIBILITY = {
  testedVersions: ['6.2'],
  supportedMajorVersions: [6],
  verifiedPlatforms: ['win32/x64'],
}

export function resolveComsolLayout(home, platform = process.platform, arch = process.arch) {
  const resolved = path.resolve(home)
  const plugins = path.join(resolved, 'plugins')

  if (platform === 'win32') {
    const binDir = path.join(resolved, 'bin', 'win64')
    const javaHome = path.join(resolved, 'java', 'win64', 'jre')
    const javacCandidates = [
      path.join(javaHome, 'bin', 'javac.exe'),
      path.join(resolved, 'java', 'win64', 'jdk', 'bin', 'javac.exe'),
      ...(process.env.JAVA_HOME ? [path.join(process.env.JAVA_HOME, 'bin', 'javac.exe')] : []),
    ]
    const javac = javacCandidates.find((candidate) => fs.existsSync(candidate)) ?? javacCandidates[0]
    return {
      home: resolved,
      platform,
      archDir: 'win64',
      binDir,
      libraries: binDir,
      plugins,
      classpathSep: ';',
      javaHome,
      java: path.join(javaHome, 'bin', 'java.exe'),
      javac,
      javacCandidates,
      executables: {
        desktop: path.join(binDir, 'comsol.exe'),
        batch: path.join(binDir, 'comsolbatch.exe'),
        compiler: path.join(binDir, 'comsolcompile.exe'),
        server: path.join(binDir, 'comsolmphserver.exe'),
      },
    }
  }

  const archDir =
    platform === 'darwin'
      ? arch === 'arm64' && fs.existsSync(path.join(resolved, 'java', 'macarm64'))
        ? 'macarm64'
        : fs.existsSync(path.join(resolved, 'java', 'maci64'))
          ? 'maci64'
          : arch === 'arm64'
            ? 'macarm64'
            : 'maci64'
      : 'glnxa64'
  const binDir = path.join(resolved, 'bin')
  const javaHome = path.join(resolved, 'java', archDir, 'jre')
  const javacCandidates = [
    path.join(javaHome, 'bin', 'javac'),
    path.join(resolved, 'java', archDir, 'jdk', 'bin', 'javac'),
    ...(process.env.JAVA_HOME ? [path.join(process.env.JAVA_HOME, 'bin', 'javac')] : []),
  ]
  const javac = javacCandidates.find((candidate) => fs.existsSync(candidate)) ?? javacCandidates[0]
  return {
    home: resolved,
    platform,
    archDir,
    binDir,
    libraries: path.join(resolved, 'lib', archDir),
    plugins,
    classpathSep: ':',
    javaHome,
    java: path.join(javaHome, 'bin', 'java'),
    javac,
    javacCandidates,
    executables: {
      desktop: path.join(binDir, 'comsol'),
      batch: path.join(binDir, 'comsolbatch'),
      compiler: path.join(binDir, 'comsolcompile'),
      server: path.join(binDir, 'comsolmphserver'),
    },
  }
}

export function evaluateComsolCompatibility(versionString, platform = process.platform, arch = process.arch) {
  const platformKey = `${platform}/${arch}`
  const platformSupport = COMSOL_COMPATIBILITY.verifiedPlatforms.includes(platformKey)
    ? 'verified'
    : 'experimental-unverified'
  const match = typeof versionString === 'string' ? versionString.match(/^(\d+)\.(\d+)/) : null
  if (!match) {
    return {
      testedVersions: COMSOL_COMPATIBILITY.testedVersions,
      detectedVersion: versionString ?? null,
      detectedMajorMinor: null,
      status: 'unknown',
      platform: platformKey,
      platformSupport,
      note: 'COMSOL version could not be parsed; API compatibility is unverified.',
    }
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const majorMinor = `${major}.${minor}`
  if (COMSOL_COMPATIBILITY.testedVersions.includes(majorMinor)) {
    return {
      testedVersions: COMSOL_COMPATIBILITY.testedVersions,
      detectedVersion: versionString,
      detectedMajorMinor: majorMinor,
      status: 'verified',
      platform: platformKey,
      platformSupport,
      note: `COMSOL ${majorMinor} matches the tested baseline (${COMSOL_COMPATIBILITY.testedVersions.join(', ')}).`,
    }
  }
  if (COMSOL_COMPATIBILITY.supportedMajorVersions.includes(major)) {
    return {
      testedVersions: COMSOL_COMPATIBILITY.testedVersions,
      detectedVersion: versionString,
      detectedMajorMinor: majorMinor,
      status: 'compatible-unverified',
      platform: platformKey,
      platformSupport,
      note: `COMSOL ${majorMinor} shares major version 6 with tested ${COMSOL_COMPATIBILITY.testedVersions.join(', ')}, but has not been directly verified; some physics/property names may differ.`,
    }
  }
  return {
    testedVersions: COMSOL_COMPATIBILITY.testedVersions,
    detectedVersion: versionString,
    detectedMajorMinor: majorMinor,
    status: 'unsupported-or-legacy',
    platform: platformKey,
    platformSupport,
    note: `COMSOL ${majorMinor} is outside the tested COMSOL 6.x series; Java API property names and bundled JDK versions may be incompatible.`,
  }
}

function isComsolHome(candidate) {
  if (!candidate) return false
  try {
    const layout = resolveComsolLayout(candidate)
    return fs.existsSync(layout.executables.batch) && fs.existsSync(layout.plugins)
  } catch {
    return false
  }
}

function normalizeHome(candidate) {
  if (!candidate || typeof candidate !== 'string' || candidate.trim() === '') return null
  const resolved = path.resolve(candidate.trim())
  const options = [resolved]
  if (!/multiphysics$/i.test(resolved)) options.push(path.join(resolved, 'Multiphysics'))
  for (const option of options) {
    if (isComsolHome(option)) return option
  }
  return null
}

export function versionScore(candidate) {
  if (!candidate) return 0
  const normalized = path.resolve(candidate)
  const leaf = path.basename(normalized)
  const parent = path.basename(path.dirname(normalized))
  const targets = /^multiphysics$/i.test(leaf) ? [parent, normalized] : [leaf, parent, normalized]
  for (const text of targets) {
    let match = text.match(/comsol[\s._-]*(\d+)\.(\d+)/i)
    if (match) return Number(match[1]) * 100 + Number(match[2])
    match = text.match(/comsol[\s._-]*(\d)(\d)(?!\d)/i)
    if (match) return Number(match[1]) * 100 + Number(match[2])
    match = text.match(/(?:^|[^0-9])(\d+)\.(\d+)(?:$|[^0-9])/)
    if (match) return Number(match[1]) * 100 + Number(match[2])
  }
  return 0
}

function listDirectories(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

// A path is accepted only when both the batch executable and plugins exist.
export function detectComsolHomes() {
  const envCandidates = []
  const envSources = new Map()
  const envWarnings = []
  const autoCandidates = []

  const addEnv = (envName, candidate) => {
    const home = normalizeHome(candidate)
    if (home) {
      if (!envCandidates.includes(home)) {
        envCandidates.push(home)
        envSources.set(home, `env:${envName}`)
      }
    } else {
      envWarnings.push(
        `Environment variable ${envName}="${candidate}" is not a valid COMSOL Multiphysics directory (missing batch executable or plugins).`,
      )
    }
  }

  const addAuto = (candidate) => {
    const home = normalizeHome(candidate)
    if (home && !envCandidates.includes(home) && !autoCandidates.includes(home)) {
      autoCandidates.push(home)
    }
  }

  for (const envName of ['COMSOL_AGENT_COMSOL_HOME', 'COMSOL_HOME', 'COMSOL_ROOT']) {
    const value = process.env[envName]
    if (value && value.trim() !== '') addEnv(envName, value)
  }

  if (process.platform === 'win32') {
    const driveLetters = new Set(['C', 'D', 'E', 'F', 'G', 'H'])
    const sysDrive = process.env.SystemDrive?.match(/^([A-Za-z]):/)?.[1]?.toUpperCase()
    if (sysDrive) driveLetters.add(sysDrive)
    const drives = []
    for (const letter of driveLetters) {
      const root = `${letter}:\\`
      if (fs.existsSync(root)) drives.push(root)
    }

    for (const root of drives) {
      for (const dir of listDirectories(root)) {
        if (/^COMSOL/i.test(path.basename(dir))) {
          addAuto(dir)
          for (const child of listDirectories(dir)) {
            if (/^COMSOL/i.test(path.basename(child)) || /^Multiphysics$/i.test(path.basename(child))) addAuto(child)
          }
        }
      }
    }

    for (const programFiles of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]) {
      if (!programFiles) continue
      for (const dir of listDirectories(programFiles)) {
        if (/^COMSOL/i.test(path.basename(dir))) {
          addAuto(dir)
          for (const child of listDirectories(dir)) addAuto(child)
        }
      }
    }
  } else {
    const roots = process.platform === 'darwin' ? ['/Applications'] : ['/usr/local', '/opt']
    for (const root of roots) {
      for (const dir of listDirectories(root)) {
        if (/^COMSOL/i.test(path.basename(dir))) {
          addAuto(dir)
          for (const child of listDirectories(dir)) addAuto(child)
        }
      }
    }
  }

  autoCandidates.sort((a, b) => versionScore(b) - versionScore(a))
  const candidates = [...envCandidates, ...autoCandidates]
  const home = candidates[0] ?? null
  const source = home ? envSources.get(home) ?? 'auto-detect' : 'none'
  return { home, candidates, source, envWarnings }
}

function positiveInt(raw, fallback, min = 1) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const num = Number(raw)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.floor(num))
}

function resolveJavaHeap(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return '-Xmx2g'
  if (typeof rawValue !== 'string') {
    fail('INVALID_CONFIG', 'config.javaHeap must be a string such as "-Xmx2g" or "-Xmx4096m"')
  }
  const trimmed = rawValue.trim()
  if (!/^-Xmx\d+[mMgG]$/.test(trimmed)) {
    fail('INVALID_CONFIG', `config.javaHeap must match -Xmx<number><m|g> (for example "-Xmx4g"), got: ${rawValue}`)
  }
  return trimmed
}

export function loadConfig(raw = {}) {
  const workspaceRoot = path.resolve(
    raw.workspaceRoot || process.env.COMSOL_AGENT_WORKSPACE || path.join(os.homedir(), 'comsol-agent-workspace'),
  )
  const hasExplicitComsolHome = typeof raw.comsolHome === 'string' && raw.comsolHome.trim() !== ''
  const detection = hasExplicitComsolHome
    ? {
        home: normalizeHome(raw.comsolHome),
        candidates: [],
        source: 'config',
        envWarnings: [],
      }
    : detectComsolHomes()
  const comsolHome = detection.home
  const comsolHomeInvalid = hasExplicitComsolHome && !comsolHome

  const allowedRoots = [
    workspaceRoot,
    ...(Array.isArray(raw.allowedRoots) ? raw.allowedRoots : []),
  ]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => path.resolve(value))
  const uniqueRoots = [...new Set(allowedRoots)]

  const jobsDir = path.join(workspaceRoot, 'jobs')
  const config = {
    workspaceRoot,
    jobsDir,
    exportsDir: path.join(workspaceRoot, 'exports'),
    modelsDir: path.join(workspaceRoot, 'models'),
    runsDir: path.join(workspaceRoot, 'runs'),
    sweepsDir: path.join(workspaceRoot, 'sweeps'),
    driverDir: path.join(workspaceRoot, '.driver'),
    comsolHome,
    comsolHomeSource: comsolHome ? detection.source : hasExplicitComsolHome ? 'config-invalid' : 'none',
    configuredComsolHome: hasExplicitComsolHome ? path.resolve(raw.comsolHome.trim()) : null,
    comsolHomeInvalid,
    comsolCandidates: detection.candidates,
    comsolEnvWarnings: detection.envWarnings ?? [],
    allowedRoots: uniqueRoots,
    javaHeap: resolveJavaHeap(raw.javaHeap),
    maxConcurrentJobs: positiveInt(raw.maxConcurrentJobs, 1, 1),
    defaultTimeoutSec: positiveInt(raw.defaultTimeoutSec, 600, 10),
    sweepTimeoutSec: positiveInt(raw.sweepTimeoutSec, 900, 10),
    maxSweepCombinations: positiveInt(raw.maxSweepCombinations, 12, 1),
    maxOutputBytes: positiveInt(raw.maxOutputBytes, 64 * 1024 * 1024, 1024),
    killGraceMs: positiveInt(raw.killGraceMs, 5000, 1000),
  }

  for (const dir of [
    config.workspaceRoot,
    config.jobsDir,
    config.exportsDir,
    config.modelsDir,
    config.runsDir,
    config.sweepsDir,
    config.driverDir,
  ]) {
    ensureDir(dir)
  }

  return config
}

export function describeConfig(config) {
  return {
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    workspaceRoot: config.workspaceRoot,
    comsolHome: config.comsolHome,
    comsolHomeSource: config.comsolHomeSource ?? 'unknown',
    comsolCandidates: config.comsolCandidates,
    allowedRoots: config.allowedRoots,
    javaHeap: config.javaHeap,
    maxConcurrentJobs: config.maxConcurrentJobs,
    maxSweepCombinations: config.maxSweepCombinations,
    defaultTimeoutSec: config.defaultTimeoutSec,
  }
}
