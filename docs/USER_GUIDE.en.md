# comsol-agent User Guide (English)

> Plugin: `@local/comsol-agent@1.0.0`  
> Verified baseline: Windows 10/11 x64 + COMSOL Multiphysics 6.2 (`6.2.0.290`) + Node.js >= 18  
> Related docs: [README (English)](../README.en.md) | [README (中文)](../README.md) | [Chinese Full Manual](使用手册.md) | [Test Report](../TEST_REPORT.md) | [Reproducible Test Plan](TEST_PLAN.md)

---

## 1. Architecture and Scope

`comsol-agent` runs inside the DeepSeek Harness Node.js host process (or standalone via `createPlugin` in Node.js) and drives a local COMSOL Multiphysics installation through the official COMSOL Java API (`java/ComsolBridge.java`).

- **No daemon, no open port, no GUI clicking**: every action runs in an isolated COMSOL JVM process so failures, timeouts, and cancellations are cleanly isolated.
- **License safety**: `maxConcurrentJobs` defaults to `1`, sweeps execute serially, and sweeps above `maxSweepCombinations` require explicit `confirm: true`.
- **Non-destructive outputs**: input `.mph` files are never overwritten; outputs must stay inside `workspaceRoot` or configured `allowedRoots`, and existing output files fail with `OUTPUT_EXISTS` unless `overwrite: true`.
- **Honest scope**: built-in templates are cold-EM models only (air / assumed lossless fused silica + PEC boundaries). Plasma, gas flow, and heat transfer are **not** fabricated.

---

## 2. Environment Configuration & Version Compatibility

### COMSOL Home Resolution Priority

1. Explicit plugin config: `config.comsolHome` (if invalid, `comsolHome` stays `null` and `comsol_check_environment` reports a warning instead of silently falling back).
2. Environment variables (in order): `COMSOL_AGENT_COMSOL_HOME`, `COMSOL_HOME`, `COMSOL_ROOT`.
3. Filesystem auto-detection:
   - Windows: drive roots (`C:`–`H:` + `SystemDrive`) and `Program Files` / `Program Files (x86)` for `COMSOL*` (and nested `Multiphysics`).
   - Linux/macOS (experimental, unverified): `/usr/local`, `/opt`, `/Applications`.
   - Auto-detected installations are ranked by parsed COMSOL version (e.g. `COMSOL63` > `COMSOL62` > `COMSOL61`).

A candidate directory is accepted only when both the platform's `comsolbatch` executable and the `plugins/` directory exist.

### Compatibility Matrix

| Component | Verified | Notes |
|---|---|---|
| OS / Arch | Windows 10/11 x64 (`win32/x64`) | Linux (`glnxa64`) and macOS (`macarm64`/`maci64`) layouts are resolved in code but **not** verified on hardware |
| COMSOL | `6.2` (`6.2.0.290`) | COMSOL `6.0`/`6.1`/`6.3`+ are reported as `compatible-unverified`; `< 6.0` as `unsupported-or-legacy` |
| Java | COMSOL bundled JRE/JDK (Java 11) | Uses `java` and `javac` under COMSOL's `java/<arch>/jre` (with fallback to `jdk` / `JAVA_HOME` for `javac`) |
| Node.js | `>= 18.0.0` (verified on v24.16.0) | Zero external npm runtime dependencies |
| MATLAB / LiveLink | Detection only | Checks file presence only; never verifies MATLAB license or calls LiveLink |

### Plugin Configuration Keys

| Key | Default | Validation / Notes |
|---|---|---|
| `workspaceRoot` | `%USERPROFILE%\comsol-agent-workspace` (or `COMSOL_AGENT_WORKSPACE`) | Output root; auto-created |
| `comsolHome` | auto-detected | Path to `...\Multiphysics` (parent `COMSOL62` also normalized) |
| `allowedRoots` | `[workspaceRoot]` | Additional write-permitted directories |
| `javaHeap` | `-Xmx2g` | Must match `/^-Xmx\d+[mMgG]$/` (e.g. `-Xmx4g`) |
| `maxConcurrentJobs` | `1` | Positive integer; keep `1` to avoid consuming multiple license seats |
| `maxSweepCombinations` | `12` | Positive integer safety limit before requiring `confirm: true` |
| `defaultTimeoutSec` | `600` | Minimum `10` seconds |
| `sweepTimeoutSec` | `900` | Minimum `10` seconds |
| `killGraceMs` | `5000` | Process termination grace period in ms (minimum `1000`) |

---

## 3. Tool Reference (All 11 Tools)

### 3.1 `comsol_check_environment`
- **Arguments**: `deep?: boolean` (default `false`; `true` builds a minimal 3D block via Java API to verify real license checkout).
- **Key return fields**: `ok`, `comsol` (`found`, `home`, `source`, `version`, `executables`, `java`, `license`), `compatibility` (`status`, `platformSupport`, `testedVersions`, `note`), `matlab`, `livelink`, `deepProbe`, `warnings`, `unknowns`.

### 3.2 `comsol_validate_model`
- **Arguments**: `modelPath` (required), `workingDir?` (must be inside `allowedRoots`), `openCheck?: boolean` (default `true`), `timeoutSec?: number` (10–3600, default `180`).
- **Key return fields**: `ok`, `fileChecks`, `outputDirectory`, `modelOpen` (`attempted`, `ok`, `model` with `parameters/geometries/materials/meshes/physics/studies/solutions`), `previewDetected`, `warnings`.

### 3.3 `comsol_create_model`
- **Arguments**:
  - `template`: `"coaxial_conical_gap"` (default) | `"rf_coax_air"` | `"rectangular_slot_launcher"`
  - `name?`, `outputPath?` (must end with `.mph`), `overwrite?: boolean` (default `false`)
  - `templateParams?`: map of parameter names to strings or finite numbers
  - `meshSize?`: integer `1`–`9` (`hauto`; defaults to `4` for 2D templates, `5` for 3D)
  - `solve?: boolean` (default `false`), `timeoutSec?` (10–7200, default `900`)
- **Key return fields**: `ok`, `outputPath`, `fileCheck`, `solved`, `s11`, `s21` (3D slot), `slotField` (3D slot), `model`, `modelingAssumptions`, `warnings`.

### 3.4 `comsol_set_parameters`
- **Arguments**: `modelPath` (required), `params` (required non-empty map), `outputPath?` (must end with `.mph`, cannot equal `modelPath`), `overwrite?: boolean`, `allowNewParams?: boolean` (default `false`), `timeoutSec?` (10–3600, default `300`).
- **Key return fields**: `ok`, `outputPath`, `paramsApplied`, `verification[]` (reloaded read-back check), `allVerified`.

### 3.5 `comsol_run_model`
- **Arguments**: `modelPath` (required), `outputPath?`, `overwrite?: boolean`, `study?`, `params?`, `solve?: boolean` (default `true`), `engine?: "java" | "batch"` (default `"java"`), `timeoutSec?` (10–86400, default `900`), `wait?: boolean` (default `false`).
- **Key return fields**: `ok`, `jobId`, `status`, `engine`, `outputPath`, `result` (including `executionEvidence`, `studiesRun`, `solutions`, and `actualOutputPath` for batch).

### 3.6 `comsol_parameter_sweep`
- **Arguments**: `modelPath` (required), `parameters` (required map of name → non-empty value array), `study?`, `outputDir?`, `overwrite?: boolean`, `confirm?: boolean`, `stopOnError?: boolean` (default `true`), `timeoutSec?`, `maxCombinations?`, `resumeJobId?`, `wait?: boolean`.
- **Behavior**:
  - Returns `status: "confirmation_required"` with wall-clock estimate when combinations exceed the threshold without `confirm: true`.
  - Runs each combination serially and writes `sweep.json` + `sweep_summary.csv`.
  - `resumeJobId` validates the prior job's `sweep.json` and skips combinations whose parameter signature already succeeded with an existing output file.

### 3.7 `comsol_get_job_status`
- **Arguments**: `jobId?` (omit to list recent jobs), `limit?` (1–100, default `20`).
- **Statuses**: `queued`, `running`, `succeeded`, `failed`, `timeout`, `cancelled`, `interrupted`.

### 3.8 `comsol_read_log`
- **Arguments**: `jobId` (required), `maxBytes?` (1024–20971520, default 2 MiB).
- **Key return fields**: `ok`, `logPath`, `readBytes`, `totalBytes`, `truncated`, `analysis` (`markers`, `categories`, `conclusion`, `uncertainty`, `tail`).

### 3.9 `comsol_export_results`
- **Arguments**: `modelPath` (required), `outputDir?`, `overwrite?: boolean`, `dataset?` (default dataset fallback), `sParameters?: boolean`, `tableExpressions?: string[]`, `fieldImages?: [{ expr, filename?, title?, dataset? }]`, `lines?: [{ exprs, start, end, points?, dataset?, filename? }]`, `samples?: [{ exprs, coordinates, dataset?, filename? }]`, `integrals?: [{ exprs, evalKind?, selection?, dataset?, filename? }]`, `timeoutSec?`.
- **Supported `evalKind` values**: `volume_integral`, `surface_integral`, `average`, `maximum`, `minimum`, `surface_average`, `surface_maximum`, `surface_minimum`.
- **Coordinate format**: `coordinates` is an array of points `[[c0, c1], ...]` (2D/axisymmetric) or `[[c0, c1, c2], ...]` (3D).
- **Partial failure**: If any item fails, top-level status is `failed` (`EXPORT_PARTIAL_FAILURE`), while successful files remain on disk and are reported in `fileChecks[]`.

### 3.10 `comsol_evaluate_results`
- **Arguments**: `modelPath` (required), `expressions` (required non-empty string array), `kind` (`global`, `volume_integral`, `surface_integral`, `average`, `maximum`, `minimum`, `surface_average`, `surface_maximum`, `surface_minimum`, `point`, `line`), `selection?`, `dataset?`, `coordinates?`, `start?`, `end?`, `points?`, `uniformity?: boolean`, `timeoutSec?`.
- **Uniformity**: When `uniformity: true` is used with a domain, surface, or line `kind`, computes `U = 1 - (max - min) / (max + min)` (explicitly marked as a user-requested formula, not a built-in COMSOL quantity). Not permitted with `global` or `point`.

### 3.11 `comsol_cancel_job`
- **Arguments**: `jobId` (required), `reason?`.
- **Behavior**: Removes queued jobs immediately or signals cancellation to terminate the running COMSOL process tree.

---

## 4. Common Error Codes

| Code | Meaning | Action |
|---|---|---|
| `COMSOL_NOT_FOUND` | COMSOL home not found or invalid | Set `config.comsolHome` or `COMSOL_HOME` |
| `COMSOL_JAVA_MISSING` / `COMSOL_JAVAC_MISSING` | Bundled Java runtime/compiler missing | Repair COMSOL install or set `JAVA_HOME` for `javac` |
| `DRIVER_COMPILE_FAILED` | `ComsolBridge.java` failed to compile | Inspect `<workspace>/.driver/compile.log` |
| `MODEL_IS_APPLICATION_LIBRARY_PREVIEW` | File is an Application Library placeholder | Download the full `.mph` from COMSOL Application Libraries |
| `PARAM_NOT_FOUND` | Global parameter not in model | Inspect parameters via `comsol_validate_model` or set `allowNewParams: true` |
| `STUDY_NOT_FOUND` | Study tag does not exist | Check `model.studies[].tag` from `comsol_validate_model` |
| `OUTPUT_OUTSIDE_WORKSPACE` | Target path outside allowed roots | Write inside `workspaceRoot` or add to `allowedRoots` |
| `OUTPUT_EXISTS` | Output file already exists | Choose another path or pass `overwrite: true` |
| `WOULD_OVERWRITE_INPUT` | `outputPath` matches `modelPath` | Save to a new `.mph` path |
| `INVALID_FILENAME` / `INVALID_JOB_ID` | Disallowed path traversal or reserved chars | Use plain filenames / valid job IDs |
| `COMSOL_TIMEOUT` | Process exceeded `timeoutSec` | Increase `timeoutSec` or coarsen mesh |
| `JOB_CANCELLED` | Job was cancelled | Re-run if needed; discard partial output |
| `EVALUATION_PARTIAL_FAILURE` / `EXPORT_PARTIAL_FAILURE` | One or more expressions/items failed | Inspect per-item errors and `hint` fields |
| `RESUME_JOB_NOT_FOUND` | `resumeJobId` has no `sweep.json` | Check the original sweep job ID |
