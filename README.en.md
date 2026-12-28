# comsol-agent

English | [简体中文](README.md)

COMSOL Multiphysics automation for DeepSeek Harness. The plugin runs inside the Harness host process and drives a local COMSOL installation through the official Java API. It covers environment checks, model validation, parameter edits, solves, parameter sweeps, result export and log diagnosis.

The English user & tool guide is in [docs/USER_GUIDE.en.md](docs/USER_GUIDE.en.md), and the full Chinese manual is in [docs/使用手册.md](docs/使用手册.md). Historical and current test records are in [TEST_REPORT.md](TEST_REPORT.md), and the reproducible test plan for uncovered environments/workloads is in [docs/TEST_PLAN.md](docs/TEST_PLAN.md).

## Status

Verified baseline: Windows 10.0.26300 x64 (15.78 GB RAM, ~3.4–4.1 GB free during tests), COMSOL Multiphysics `6.2.0.290` (COMSOL-bundled Java 11), Node.js `>= 18` (tested on `v24.16.0`, zero external npm runtime dependencies). End-to-end verified capabilities:

- environment detection, version compatibility reporting, and real license checkout
- 2D axisymmetric coaxial-conical model creation, meshing, and frequency-domain solve
- 3D rectangular-waveguide slot model (`hauto=5/4/3`, 79k–273k DOFs), TE10 two-port S11/S21, slot-field evaluation, and 3D PNG export
- 3D steady-state coupled multiphysics existing-model workflow (Joule Heating `ec` + `ht` + `emh1`: validate, edit, solve, dual-field evaluate, export)
- S11, field integrals, max/min/average, 2D/3D point/line interpolation, and uniformity metrics
- parameter editing (including `allowNewParams=true`), `comsolbatch` engine, 2×2 parameter sweeps, incremental resume, and summary CSV
- CSV (S-parameters, tables, points/lines, integrals with units) and 2D/3D PNG export
- asynchronous job queue, cancellation, timeouts, and heuristic log diagnosis

### Test Results (Current vs. Historical)

| Test | Run | Result | Notes |
|---|---|---|---|
| Unit + offline compatibility tests (`test/unit.test.mjs`, `test/compatibility.test.mjs`) | **Current run (2026-12-28)** | **23/23 passed** (18 unit + 5 compat, ~2.1 s) | No COMSOL license required; offline compatibility fixtures test layout/version logic only and do **not** verify non-6.2 COMSOL or Linux/macOS runtimes |
| Core real COMSOL integration test (`test/integration.test.mjs`) | **Current run (2026-12-28)** | **1/1 passed** (~444 s) | Auto-detected COMSOL 6.2.0.290; deep license probe, bundled demo validation, 2D create/solve, point/line/volume eval + uniformity, `allowNewParams`, all export types, sweep + resume, and live async cancel |
| Extended real COMSOL integration suite (`test/integration.extended.test.mjs`) | **Current run (2026-12-28)** | **5/5 passed** (~531 s) + `hauto=3` probe passed (75 s) | 3D slot `hauto=5/4/3` (79k/140k/273k DOFs) & 3D PNG, `comsolbatch`, 2×2 incremental resume & real timeout, and 3D Joule Heating multiphysics existing-model workflow |
| Standalone demo (`node examples/run_demo.mjs`) | **Current run (2026-12-28)** | **Passed** (~125 s) | Read-only check, evaluation, and CSV export on `examples/coaxial_conical_gap_demo.mph` |
| 13-step self-test / 3D slot 5-case run / failure-path suite | Historical (2026-10-19) | 13/13 passed, etc. | Recorded in [TEST_REPORT.md](TEST_REPORT.md) and [test-logs/](test-logs/); not re-run in full in this cycle |

> Uncovered scenarios (500k–5M+ DOF large meshes, 20–100+ combo multi-hour sweeps, Plasma/CFD/transient multiphysics, COMSOL 6.0/6.1/6.3/6.4+ real runs, and Linux/macOS real runs) and reproducible instructions are documented in [docs/TEST_PLAN.md](docs/TEST_PLAN.md).

The bundled example model `examples/coaxial_conical_gap_demo.mph` gives `S11 = -0.002612 + 0.253224j`, or `0.2532` and `-11.93 dB`. That is a numerical result for an ideal air-filled geometry, not evidence that the structure has been optimized.

## How it works

```
DeepSeek Harness
  └─ comsol-agent (host plugin, Node.js)
       ├─ tool registration and argument validation
       ├─ job queue, timeouts, cancellation, logs
       └─ java.exe → ComsolBridge.java → COMSOL Java API
```

There is no server and no listening port. Each solve runs in a separate COMSOL JVM process. Jobs run one at a time by default so a sweep does not consume several license seats. The `java.exe`, `javac.exe` and `plugins\*` directories shipped with COMSOL are sufficient; no external JDK is required.

The default workspace is `%USERPROFILE%\comsol-agent-workspace`:

```
comsol-agent-workspace/
  jobs/       job records, logs and results
  models/     newly created models
  runs/       run output and parameter-edit output
  sweeps/     sweep output
  exports/    CSV and PNG files
  .driver/    compiled Java bridge classes
```

## Requirements & Version Compatibility

| Component | Requirement / Status | Notes |
|---|---|---|
| Node.js | `>= 18.0.0` (verified on `v24.16.0`) | Pure ESM, zero external npm runtime dependencies |
| OS / Arch | Windows 10/11 x64 (verified) | Linux (`glnxa64`) and macOS (`macarm64`/`maci64`) path layouts are supported in code as experimental/unverified |
| COMSOL Multiphysics | `6.2` (verified on `6.2.0.290`) | Other `6.x` versions are reported as `compatible-unverified`; `< 6.0` as `unsupported-or-legacy` |
| Java / API | Bundled `java`, `javac`, and `plugins\com.comsol.api_*.jar` | Falls back to `jdk\bin\javac` and `JAVA_HOME` if `jre\bin\javac` is absent |
| License | Legitimate local or floating COMSOL license | Never modified or bypassed; verified via `comsol_check_environment(deep=true)` |

MATLAB and LiveLink are only checked for installed files. Their licenses and APIs are not verified or used.

## Install

Place the plugin directory anywhere on the machine and install it through the Harness plugin manager:

```text
plugin_manager(
  action="install_bundle",
  target="D:\\path\\to\\comsol-agent"
)
```

A successful install returns `application: "applied"`, and 11 `comsol_*` tools appear in the tool list.

After editing JavaScript, disable and re-enable the plugin:

```text
plugin_manager(action="set_plugin", target="include:comsol-agent", enabled=false)
plugin_manager(action="set_plugin", target="include:comsol-agent", enabled=true)
```

Editing `java/ComsolBridge.java` does not require a reload. The next tool call recompiles it when the source timestamp is newer.

## Configuration

Configuration lives in the bundle row's `config` field. Every key is optional.

```yaml
- insert:
    - id: comsol-agent
      name: '@local/comsol-agent'
      config:
        comsolHome: 'D:\COMSOL62\Multiphysics'
        workspaceRoot: 'D:\comsol-agent-workspace'
        allowedRoots:
          - 'D:\comsol-data'
        maxConcurrentJobs: 1
        maxSweepCombinations: 12
        defaultTimeoutSec: 600
        javaHeap: '-Xmx4g'
```

| Key | Default | Description |
|---|---|---|
| `workspaceRoot` | `%USERPROFILE%\comsol-agent-workspace` (or `COMSOL_AGENT_WORKSPACE`) | Output root |
| `comsolHome` | auto-detected | Path to the `Multiphysics` directory (parent `COMSOL62` also normalized) |
| `allowedRoots` | `[workspaceRoot]` | Extra directories that outputs may use |
| `maxConcurrentJobs` | `1` | Number of COMSOL processes allowed at once (positive integer) |
| `maxSweepCombinations` | `12` | Maximum sweep size without explicit confirmation |
| `defaultTimeoutSec` | `600` | Default timeout in seconds (minimum `10`) |
| `sweepTimeoutSec` | `900` | Default sweep timeout reference in seconds (minimum `10`) |
| `killGraceMs` | `5000` | Process-tree termination grace period in ms (minimum `1000`) |
| `javaHeap` | `-Xmx2g` | COMSOL JVM heap setting; must match `-Xmx<number><m|g>` |

COMSOL home resolution order:

1. Explicit `config.comsolHome` (if invalid, does not silently fall back; `comsol_check_environment` reports a warning).
2. Environment variables: `COMSOL_AGENT_COMSOL_HOME` → `COMSOL_HOME` → `COMSOL_ROOT`.
3. Filesystem auto-detection across drive roots (`C:`–`H:` + `SystemDrive`) and `Program Files` for `COMSOL*`, ranked by parsed version descending.

A path is accepted only when both the platform's `comsolbatch` executable and `plugins` directory exist.

## Tools

| Tool | Purpose |
|---|---|
| `comsol_check_environment` | COMSOL install, version, Java, license hints, MATLAB/LiveLink |
| `comsol_validate_model` | File checks plus an actual COMSOL load |
| `comsol_create_model` | Create a 2D coaxial or 3D rectangular-slot model |
| `comsol_set_parameters` | Edit global parameters, save and verify by reloading |
| `comsol_run_model` | Run an existing model with the Java API or comsolbatch |
| `comsol_parameter_sweep` | Cartesian sweep with cancellation and resume |
| `comsol_get_job_status` | Job status, progress and log path |
| `comsol_read_log` | Classify log errors and report confidence |
| `comsol_export_results` | Export S-parameters, tables, lines, integrals and PNGs |
| `comsol_evaluate_results` | Global values, integrals, min/max/avg and point/line data |
| `comsol_cancel_job` | Cancel a queued or running job |

Arguments, return fields, and error codes are documented in the [English user guide](docs/USER_GUIDE.en.md) and the [Chinese manual, section 8](docs/使用手册.md).

## Quick example

Create and solve a coaxial-conical model:

```text
comsol_create_model(
  template="coaxial_conical_gap",
  name="conical_demo",
  solve=true,
  meshSize=4,
  templateParams={
    "r_in":"4.35","r_out":"10","z_feed":"20","z_tip":"60",
    "r_tip_in":"0.5","r_tip_out":"6","freq":"2.45[GHz]","P_in":"1[W]"
  }
)
```

Read S11:

```text
comsol_evaluate_results(
  modelPath="...conical_demo.mph",
  expressions=["ewfd.S11"],
  kind="global"
)
```

Export S-parameters and a field image:

```text
comsol_export_results(
  modelPath="...conical_demo.mph",
  sParameters=true,
  fieldImages=[{"expr":"ewfd.normE","filename":"field.png"}],
  lines=[{"exprs":["ewfd.normE"],"start":[4.5,10],"end":[9,10],"points":40}]
)
```

For an existing model, the usual order is `validate_model` → inspect `physics/studies/parameters` → `run_model` if there is no solution → `evaluate_results` → `export_results`.

## Model templates

`coaxial_conical_gap` is a 2D axisymmetric air domain with these vertices in millimetres:

```
(r_in, 0) → (r_out, 0) → (r_out, z_feed) → (r_tip_out, z_tip)
         → (r_tip_in, z_tip) → (r_in, z_feed)
```

- Bottom edge: coaxial TEM port, `PortName=1`, default 50 Ω reference, `P_in` excitation
- Top edge: scattering boundary
- Other boundaries: default PEC
- Material: air (`epsr=1`, `mur=1`, `sigma=0`)
- Study: frequency domain, `plist=freq`

Only the air region is modelled. Metal walls are PEC boundaries, not solid domains. The template contains no plasma, gas flow or heat transfer. These assumptions are returned in `modelingAssumptions`.

`rf_coax_air` uses the same setup with a uniform coaxial air section, which is useful for a minimal connectivity test.

`rectangular_slot_launcher` is a 3D cold-EM template: a WR-340 waveguide, a longitudinal slot in the broad wall, a fused-silica window and an outer air box. The default waveguide is 200 mm long, the slot is 150 × 12 mm, the slot centre is 20 mm from the broad-wall centreline, and the window is 4 mm thick with `epsr=3.8`. Both ends are rectangular TE10 ports; the outer box uses scattering boundaries to approximate open half-space. An optional metal ridge (`ridge_h`) under the slot reduces the gap and concentrates the field.

Main parameters: `a`, `b`, `L`, `slot_l`, `slot_w`, `slot_offset`, `t_m`, `t_q`, `quartz_w`, `quartz_l`, `quartz_er`, `outer_h`, `outer_x`, `margin`, `ridge_h`, `ridge_w`, `ridge_l`. The slot must be offset from the broad-wall centreline; a centred longitudinal slot couples very weakly to the TE10 surface current, which shows up as S21 near 0 dB and a weak slot field.

A 150 mm line-source design study and first cold-EM results are in [宽幅微波等离子体源设计](docs/宽幅微波等离子体源设计.md) (Chinese).

## Results and units

- Template geometry uses millimetres.
- `S11` is returned as real and imaginary parts. `|S11| = hypot(real, imag)` and `dB = 20 log10(|S11|)`.
- A 2D axisymmetric volume integral uses `IntSurface` with `intvolume=on`; its unit may be `V*m^2`, not `V`.
- A boundary integral uses `IntLine` with `intsurface=on`.
- Units in evaluation results come from COMSOL's `unit` field.
- `uniformity=true` uses the explicit formula `U = 1 - (max - min) / (max + min)`. It is not a built-in COMSOL quantity.

## Files and output protection

Outputs are restricted to the workspace. `set_parameters`, `run_model`, `export_results` and `parameter_sweep` return `OUTPUT_EXISTS` when a target file already exists; pass `overwrite=true` to replace it. Input models are never overwritten.

External programs are started with argument arrays, not shell strings. Executables are limited to fixed programs under the COMSOL installation. The plugin does not upload models, data or logs.

```text
comsol-agent/
  index.js
  package.json
  cordis.patch.yml
  locale/
  lib/
  java/ComsolBridge.java
  docs/
    使用手册.md
    USER_GUIDE.en.md
    TEST_PLAN.md
    宽幅微波等离子体源设计.md
  test/
  scripts/
  examples/
    run_demo.mjs
    coaxial_conical_gap_demo.mph
    ...
  test-logs/
  README.md
  README.en.md
  TEST_REPORT.md
  LICENSE
```

## Tests & Standalone Demo

```powershell
cd path\to\comsol-agent

# Unit and offline compatibility tests, no COMSOL license needed
node --test test/unit.test.mjs test/compatibility.test.mjs

# Standalone demo: environment & compatibility check only (no license checkout)
node examples/run_demo.mjs --env-only

# Standalone demo: validate, evaluate, and export from examples/coaxial_conical_gap_demo.mph
node examples/run_demo.mjs

# Core real COMSOL integration test (legitimate COMSOL + license required; auto-detects COMSOL_HOME)
$env:COMSOL_AGENT_INTEGRATION = '1'
node --test test/integration.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION

# Extended real COMSOL integration tests (3D, finer mesh, comsolbatch, 2x2 incremental resume, 3D Joule multiphysics)
$env:COMSOL_AGENT_INTEGRATION_EXTENDED = '1'
node --test --test-concurrency=1 test/integration.extended.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION_EXTENDED

# Additional scripts (support COMSOL_HOME and COMSOL_AGENT_TEST_WORKSPACE env vars)
node scripts/selftest.mjs
node scripts/test_jobs.mjs
node scripts/test_sweep_log.mjs
```

> Note: On Windows PowerShell where execution policies block `npm.ps1`, run the `node` commands directly or invoke `npm.cmd`.

Historical logs are in `test-logs/`. Historical and current test records are documented in [TEST_REPORT.md](TEST_REPORT.md), and uncovered workloads/platforms are detailed in [docs/TEST_PLAN.md](docs/TEST_PLAN.md).

## Limitations

- Plasma, gas flow and heat transfer are not implemented. The plugin will not generate such models without gas species, pressure, electron density, collision frequency and similar data.
- `create_model` has two 2D axisymmetric templates and one 3D rectangular-slot template. Arbitrary geometry and generic 3D port setups do not have an interface yet.
- Parameter sweeps run one independent COMSOL process per case instead of a native Parametric study step. This keeps per-case logs, failure isolation and resume support, at the cost of one COMSOL startup per case.
- S-parameter CSV files use `solution_index`; multi-frequency studies do not yet get an automatic frequency column.
- MATLAB/LiveLink are checked for installed files only. Their licenses and APIs are not verified or called.
- The current implementation is verified against COMSOL 6.2. Other versions may need different API property names.
- Localized labels can be garbled depending on the launch context. Damaged labels are dropped; use `tag`, `type` and `identifier` instead.

## License

MIT License. See [LICENSE](LICENSE).

COMSOL Multiphysics is a trademark of COMSOL AB. This project is a third-party plugin, not affiliated with or endorsed by COMSOL AB.
