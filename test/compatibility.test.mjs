import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  loadConfig,
  detectComsolHomes,
  resolveComsolLayout,
  evaluateComsolCompatibility,
  versionScore,
} from '../lib/config.js'
import { ComsolDriver } from '../lib/driver.js'
import { checkEnvironment } from '../lib/environment.js'

function touch(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function createMockComsolInstall(rootDir, { platform = process.platform, withJava = true, withJavac = true, javacInJdk = false, withPlugins = true } = {}) {
  const home = path.join(rootDir, 'Multiphysics')
  if (platform === 'win32') {
    touch(path.join(home, 'bin', 'win64', 'comsolbatch.exe'), 'mock')
    touch(path.join(home, 'bin', 'win64', 'comsol.exe'), 'mock')
    if (withJava) touch(path.join(home, 'java', 'win64', 'jre', 'bin', 'java.exe'), 'mock')
    if (withJavac) {
      const javacPath = javacInJdk
        ? path.join(home, 'java', 'win64', 'jdk', 'bin', 'javac.exe')
        : path.join(home, 'java', 'win64', 'jre', 'bin', 'javac.exe')
      touch(javacPath, 'mock')
    }
  } else {
    const archDir = platform === 'darwin' ? 'macarm64' : 'glnxa64'
    touch(path.join(home, 'bin', 'comsolbatch'), 'mock')
    if (withJava) touch(path.join(home, 'java', archDir, 'jre', 'bin', 'java'), 'mock')
    if (withJavac) {
      const javacPath = javacInJdk
        ? path.join(home, 'java', archDir, 'jdk', 'bin', 'javac')
        : path.join(home, 'java', archDir, 'jre', 'bin', 'javac')
      touch(javacPath, 'mock')
    }
  }
  if (withPlugins) {
    touch(path.join(home, 'plugins', 'com.comsol.api_1.0.0.jar'), 'mock')
  }
  return home
}

test('versionScore orders COMSOL 5.6 through 6.4 consistently across naming styles', () => {
  const ordered = [
    'C:/COMSOL56/Multiphysics',
    'D:/COMSOL60/Multiphysics',
    'D:/COMSOL61/Multiphysics',
    'D:/COMSOL62/Multiphysics',
    'C:/Program Files/COMSOL/COMSOL63/Multiphysics',
    'C:/Program Files/COMSOL/COMSOL 6.4/Multiphysics',
  ]
  const scores = ordered.map((p) => versionScore(p))
  for (let i = 1; i < scores.length; i += 1) {
    assert.ok(scores[i] > scores[i - 1], `Expected ${ordered[i]} (${scores[i]}) > ${ordered[i - 1]} (${scores[i - 1]})`)
  }
  assert.equal(versionScore('/usr/local/comsol62/multiphysics'), 602)
  assert.equal(versionScore('/Applications/COMSOL63/Multiphysics'), 603)
})

test('evaluateComsolCompatibility classifies 5.x, 6.0-6.4, and OS/arch combinations accurately', () => {
  assert.equal(evaluateComsolCompatibility('6.2.0.290', 'win32', 'x64').status, 'verified')
  assert.equal(evaluateComsolCompatibility('6.2.0.415', 'win32', 'x64').status, 'verified')
  assert.equal(evaluateComsolCompatibility('6.0.0.318', 'win32', 'x64').status, 'compatible-unverified')
  assert.equal(evaluateComsolCompatibility('6.1.0.252', 'win32', 'x64').status, 'compatible-unverified')
  assert.equal(evaluateComsolCompatibility('6.3.0.293', 'win32', 'x64').status, 'compatible-unverified')
  assert.equal(evaluateComsolCompatibility('6.4.0.100', 'win32', 'x64').status, 'compatible-unverified')
  assert.equal(evaluateComsolCompatibility('5.6.0.401', 'win32', 'x64').status, 'unsupported-or-legacy')

  assert.equal(evaluateComsolCompatibility('6.2.0.290', 'win32', 'x64').platformSupport, 'verified')
  assert.equal(evaluateComsolCompatibility('6.2.0.290', 'linux', 'x64').platformSupport, 'experimental-unverified')
  assert.equal(evaluateComsolCompatibility('6.2.0.290', 'darwin', 'arm64').platformSupport, 'experimental-unverified')
})

test('resolveComsolLayout resolves jdk javac fallback and cross-platform separators', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-compat-layout-'))
  try {
    const winJdkHome = createMockComsolInstall(path.join(tmp, 'COMSOL63'), {
      platform: 'win32',
      javacInJdk: true,
    })
    const winLayout = resolveComsolLayout(winJdkHome, 'win32', 'x64')
    assert.equal(winLayout.classpathSep, ';')
    assert.ok(winLayout.javac.endsWith(path.join('jdk', 'bin', 'javac.exe')))

    const macHome = createMockComsolInstall(path.join(tmp, 'COMSOL62_mac'), {
      platform: 'darwin',
      javacInJdk: false,
    })
    const macLayout = resolveComsolLayout(macHome, 'darwin', 'arm64')
    assert.equal(macLayout.archDir, 'macarm64')
    assert.equal(macLayout.classpathSep, ':')
    assert.ok(macLayout.libraries.endsWith(path.join('lib', 'macarm64')))
    assert.ok(macLayout.javac.endsWith(path.join('jre', 'bin', 'javac')))

    const linHome = createMockComsolInstall(path.join(tmp, 'COMSOL62_lin'), {
      platform: 'linux',
      javacInJdk: true,
    })
    const linLayout = resolveComsolLayout(linHome, 'linux', 'x64')
    assert.equal(linLayout.archDir, 'glnxa64')
    assert.equal(linLayout.classpathSep, ':')
    assert.ok(linLayout.javac.endsWith(path.join('jdk', 'bin', 'javac')))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('detectComsolHomes honours explicit env var priority and warns on invalid env path', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-compat-env-'))
  const saved = {
    COMSOL_AGENT_COMSOL_HOME: process.env.COMSOL_AGENT_COMSOL_HOME,
    COMSOL_HOME: process.env.COMSOL_HOME,
    COMSOL_ROOT: process.env.COMSOL_ROOT,
  }
  try {
    const install61Parent = path.join(tmp, 'COMSOL61')
    const install61 = createMockComsolInstall(install61Parent)
    process.env.COMSOL_AGENT_COMSOL_HOME = install61Parent
    process.env.COMSOL_HOME = path.join(tmp, 'does-not-exist')
    delete process.env.COMSOL_ROOT

    const detected = detectComsolHomes()
    assert.equal(detected.home, install61, 'valid COMSOL_AGENT_COMSOL_HOME must take precedence over auto-detected newer installs')
    assert.equal(detected.source, 'env:COMSOL_AGENT_COMSOL_HOME')
    assert.ok(detected.envWarnings.some((w) => w.includes('COMSOL_HOME')))
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ComsolDriver.resolve reports exact missing component error codes and checkEnvironment flags invalid config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'comsol-compat-driver-'))
  const savedJavaHome = process.env.JAVA_HOME
  try {
    delete process.env.JAVA_HOME
    const ws = path.join(tmp, 'ws')

    // Missing java
    const noJavaHome = createMockComsolInstall(path.join(tmp, 'no-java'), { withJava: false, withJavac: true })
    const cfgNoJava = loadConfig({ workspaceRoot: ws, comsolHome: noJavaHome })
    assert.throws(() => new ComsolDriver(cfgNoJava).resolve(), /COMSOL_JAVA_MISSING/)

    // Missing javac
    const noJavacHome = createMockComsolInstall(path.join(tmp, 'no-javac'), { withJava: true, withJavac: false })
    const cfgNoJavac = loadConfig({ workspaceRoot: ws, comsolHome: noJavacHome })
    assert.throws(() => new ComsolDriver(cfgNoJavac).resolve(), /COMSOL_JAVAC_MISSING/)

    // Explicit invalid config.comsolHome surfaces explicit warning in checkEnvironment
    const badCfg = loadConfig({ workspaceRoot: ws, comsolHome: path.join(tmp, 'invalid-comsol') })
    const envReport = await checkEnvironment({ config: badCfg, deep: false })
    assert.equal(envReport.ok, false)
    assert.equal(envReport.comsol.source, 'config-invalid')
    assert.ok(envReport.warnings.some((w) => w.includes('Configured comsolHome is not a valid')))
    assert.equal(envReport.compatibility.status, 'unknown')
  } finally {
    if (savedJavaHome !== undefined) process.env.JAVA_HOME = savedJavaHome
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
