import { spawn } from 'node:child_process'
import { decodeBuffer } from './decode.js'

const IS_WINDOWS = process.platform === 'win32'

export function killProcessTree(pid) {
  if (!pid) return
  if (IS_WINDOWS) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {})
    } catch {
      // fall through to the direct kill below
    }
    try {
      process.kill(pid)
    } catch {
      // already gone
    }
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already gone
  }
  const escalate = setTimeout(() => {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }, 500)
  escalate.unref?.()
}

function createLineStreamDecoder(callback) {
  const MAX_PENDING_BYTES = 64 * 1024
  let pending = Buffer.alloc(0)
  const emit = (buf) => {
    if (!buf || buf.length === 0) return
    const text = decodeBuffer(buf)
    if (text) callback(text)
  }
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return
      const combined = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
      const lastNewline = combined.lastIndexOf(0x0a)
      if (lastNewline >= 0) {
        emit(combined.subarray(0, lastNewline + 1))
        pending = Buffer.from(combined.subarray(lastNewline + 1))
      } else if (combined.length >= MAX_PENDING_BYTES) {
        emit(combined)
        pending = Buffer.alloc(0)
      } else {
        pending = Buffer.from(combined)
      }
    },
    flush() {
      if (pending.length > 0) {
        emit(pending)
        pending = Buffer.alloc(0)
      }
    },
  }
}

// Spawn with a hard timeout and cancellation. Arguments stay an array.
export function startProcess(file, args, options = {}) {
  const {
    cwd,
    env,
    timeoutMs = 60_000,
    killGraceMs = 2500,
    onStdout = () => {},
    onStderr = () => {},
    maxCaptureBytes = 8 * 1024 * 1024,
  } = options

  const startedAt = Date.now()
  const stdout = []
  const stderr = []
  let stdoutBytes = 0
  let stderrBytes = 0
  let timedOut = false
  let cancelled = false
  let cancelReason = null
  let settled = false
  let timer = null
  let graceTimer = null
  let child

  const stdoutDecoder = createLineStreamDecoder(onStdout)
  const stderrDecoder = createLineStreamDecoder(onStderr)

  try {
    child = spawn(file, args, {
      cwd,
      env: { ...process.env, ...(env ?? {}) },
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return {
      pid: null,
      kill: () => {},
      promise: Promise.resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: String(error?.message ?? error),
        timedOut: false,
        cancelled: false,
        durationMs: 0,
        spawnError: true,
      }),
      get settled() {
        return true
      },
    }
  }

  const append = (collection, chunk, kind) => {
    if (kind === 'stdout') {
      stdoutDecoder.push(chunk)
      if (stdoutBytes >= maxCaptureBytes) return
      const slice = chunk.length > maxCaptureBytes - stdoutBytes
        ? chunk.subarray(0, maxCaptureBytes - stdoutBytes)
        : chunk
      stdoutBytes += slice.length
      collection.push(slice)
    } else {
      stderrDecoder.push(chunk)
      if (stderrBytes >= maxCaptureBytes) return
      const slice = chunk.length > maxCaptureBytes - stderrBytes
        ? chunk.subarray(0, maxCaptureBytes - stderrBytes)
        : chunk
      stderrBytes += slice.length
      collection.push(slice)
    }
  }

  child.stdout?.on('data', (chunk) => append(stdout, chunk, 'stdout'))
  child.stderr?.on('data', (chunk) => append(stderr, chunk, 'stderr'))

  const finish = (extra = {}) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearTimeout(graceTimer)
    stdoutDecoder.flush()
    stderrDecoder.flush()
    resolve({
      code: extra.code ?? null,
      signal: extra.signal ?? null,
      stdout: decodeBuffer(Buffer.concat(stdout)),
      stderr: decodeBuffer(Buffer.concat(stderr)),
      timedOut,
      cancelled,
      durationMs: Date.now() - startedAt,
      spawnError: false,
      ...extra,
    })
  }

  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })

  const effectiveGrace = Math.max(500, Math.min(10_000, Number(killGraceMs ?? 2500)))

  timer = setTimeout(() => {
    if (settled) return
    timedOut = true
    killProcessTree(child.pid)
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    // Wait briefly for process termination and stream flush, then settle.
    graceTimer = setTimeout(() => finish({ code: null, signal: 'TIMEOUT' }), effectiveGrace)
    graceTimer.unref?.()
  }, Math.max(1000, timeoutMs))
  timer.unref?.()

  child.on('error', (error) => {
    finish({ code: null, signal: 'SPAWN_ERROR', error: String(error?.message ?? error), spawnError: true })
  })
  child.on('close', (code, signal) => {
    if (cancelled) {
      finish({ code, signal: signal ?? cancelReason ?? 'cancelled', cancelled: true })
    } else if (timedOut) {
      finish({ code, signal: signal ?? 'TIMEOUT', timedOut: true })
    } else {
      finish({ code, signal })
    }
  })

  return {
    pid: child.pid,
    promise,
    kill: (reason = 'cancelled') => {
      if (settled) return
      cancelled = true
      cancelReason = reason
      clearTimeout(timer)
      killProcessTree(child.pid)
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      if (!graceTimer) {
        graceTimer = setTimeout(
          () => finish({ code: null, signal: reason, cancelled: true }),
          effectiveGrace,
        )
        graceTimer.unref?.()
      }
    },
    get settled() {
      return settled
    },
  }
}

export async function runProcess(file, args, options = {}) {
  const handle = startProcess(file, args, options)
  return handle.promise
}
