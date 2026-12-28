# 可复现测试计划（大网格、长扫描、多物理场、跨版本与跨平台）

> 适用版本：`@local/comsol-agent@1.0.0`  
> 编制日期：2026-12-28  
> 相关文档：[TEST_REPORT.md](../TEST_REPORT.md) | [README.md](../README.md) | [README.en.md](../README.en.md) | [USER_GUIDE.en.md](USER_GUIDE.en.md)

本测试计划用于覆盖当前本机环境受限（仅 Windows 10.0.26300 x64、总内存 15.78 GB / 空闲约 3.4–4.1 GB、仅安装 COMSOL Multiphysics 6.2.0.290、单机本地许可）而**尚未实测**的场景。所有测试均要求使用**合法授权的 COMSOL 环境与对应模块许可**，不得绕过授权。

---

## 1. 当前已实测边界 vs. 未覆盖项

| 维度 | 2026-12-28 已实测范围 | 尚未覆盖（需按本计划补测） | 受限原因 |
|---|---|---|---|
| **3D 模型与网格规模** | 3D WR-340 开槽波导 `hauto=5`（79,302 DOFs）、`hauto=4`（139,522 DOFs）、`hauto=3`（273,062 DOFs，`-Xmx4g`）；3D 焦耳热 13,418 DOFs | 50 万–500 万+ DOFs 大网格（如 `hauto=2/1`）、迭代求解器/外存求解、集群分布式运行 | 本机总内存 15.78 GB（可用 3.4–4.1 GB），更大直接求解易触发系统换页或 OOM |
| **参数扫描时长与规模** | 2×2 = 4 组扫描 + 增量续跑（2→4）+ 真实 10 s 超时 | 20–100+ 组多小时/过夜长扫描、浮动许可长时间稳定性、中途进程被杀后断点续跑 | 单机时间与浮动许可环境未具备 |
| **多物理场** | 3D 稳态焦耳热已有模型工作流（`ec` + `ht` + `emh1`，验证校验/改参/求解/双场评估/3D PNG 与 CSV 导出） | 等离子体（Plasma）、CFD/气体流动、传热-流动-电磁强耦合、瞬态多物理场、专用多物理场建模模板 | 缺少对应物理实验输入参数（气体、气压、电子密度等）及/或相应模块许可与模板实现 |
| **COMSOL 版本** | 真实运行仅覆盖 COMSOL `6.2.0.290`；离线兼容单测覆盖 `5.6`–`6.4` 目录布局与版本分级逻辑 | COMSOL `6.0`、`6.1`、`6.3`、`6.4+` 真实 Java API 与批处理运行 | 本机仅安装 6.2.0.290 |
| **操作系统平台** | 真实运行仅覆盖 Windows x64（`win32/x64`）；离线单测覆盖 Linux/macOS 路径布局 | Linux（`glnxa64`，含无头服务器 PNG 渲染）与 macOS（`macarm64`/`maci64`）真实运行 | 当前无 Linux/macOS 合法 COMSOL 环境 |
| **MATLAB / LiveLink** | 仅检测安装文件存在性 | LiveLink 许可验证与 MATLAB 脚本联动 | 当前插件未实现 MATLAB/LiveLink 接口 |

---

## 2. 场景 A：大网格与高内存压力测试（50 万–500 万+ DOFs）

### 前置条件
- 建议主机：32–128 GB RAM，SSD 剩余空间 >= 50 GB，合法 COMSOL 许可。
- 将插件 `javaHeap`（或环境变量 `COMSOL_AGENT_LARGE_HEAP`）调高至 `-Xmx8g`、`-Xmx16g` 或 `-Xmx32g`。

### 复现命令（PowerShell）

```powershell
cd path\to\comsol-agent

# 1. 探测 hauto=2（约 50 万–100 万+ DOFs，需 >= 32 GB RAM）
$env:COMSOL_AGENT_INTEGRATION_EXTENDED = '1'
$env:COMSOL_AGENT_LARGE_MESH_HAUTO = '2'
$env:COMSOL_AGENT_LARGE_HEAP = '-Xmx16g'
node --test --test-name-pattern="extended 2/5" test/integration.extended.test.mjs

# 2. 可选：探测 hauto=1（需 >= 64–128 GB RAM，建议同步调大 test 内 timeoutSec）
$env:COMSOL_AGENT_LARGE_MESH_HAUTO = '1'
$env:COMSOL_AGENT_LARGE_HEAP = '-Xmx32g'
node --test --test-name-pattern="extended 2/5" test/integration.extended.test.mjs

Remove-Item Env:COMSOL_AGENT_INTEGRATION_EXTENDED, Env:COMSOL_AGENT_LARGE_MESH_HAUTO, Env:COMSOL_AGENT_LARGE_HEAP -ErrorAction SilentlyContinue
```

### 验收标准与记录项
- 记录实测：`elements`、`vertices`、`dofs`、`fileSizeBytes`、`durationMs`、物理内存前后变化、峰值内存（任务管理器 / `/usr/bin/time -v`）。
- 核对网格收敛：`S11(dB)`、`S21(dB)` 与 `slotMeanVm` 相对 `hauto=3` 的漂移幅度。
- **预期失败验证**：在低堆内存（如 `-Xmx1g`）运行 `hauto=3` 时，确认 `comsol_read_log` 将其归类为 `memory` 且任务状态为 `failed`（不伪造成功）。

---

## 3. 场景 B：长时间大批量参数扫描与中断续跑测试（20–100+ 组）

### 前置条件
- 合法本地或浮动许可（确认 `maxConcurrentJobs: 1`，避免抢占共享席位）。
- 磁盘空间预算：每组 2D 模型约 1.1 MB，3D `hauto=5` 模型约 7 MB（50 组 3D 约需 350–500 MB）。

### 复现步骤（Node.js / DeepSeek Harness）

1. **阈值保护确认**：不传 `confirm=true` 调用 `comsol_parameter_sweep`（如 25 组：`5 freq × 5 r_tip_out`），确认返回 `status="confirmation_required"` 且未启动 COMSOL。
2. **启动长扫描**：传入 `confirm=true`、`stopOnError=false`、`wait=false`，记录返回的 `jobId`。
3. **运行中监控**：定期调用 `comsol_get_job_status(jobId)` 观察 `progress` 与 `logTail`。
4. **中断与续跑验证**：
   - 在完成约 3–5 组后调用 `comsol_cancel_job(jobId, reason="resume drill")`，确认状态转为 `cancelled` 且已生成部分 `sweep_summary.csv` 与 `sweep.json`；
   - 用相同 `parameters` 和 `resumeJobId=<原jobId>` 再次调用 `comsol_parameter_sweep`，确认已成功组合被跳过、仅求解剩余组合，且最终 `sweep_summary.csv` 包含全部组合记录。

### 验收标准与记录项
- 记录总组数、成功/失败数、单组平均耗时、总耗时、是否出现浮动许可临时不可用或内存泄漏、续跑复用组数。

---

## 4. 场景 C：更多多物理场模型测试（Plasma / CFD / 传热-结构 / 瞬态）

> 说明：本插件的 `comsol_create_model` 仅提供 3 个冷态电磁模板，不会在缺少气体/等离子体数据时编造模型。本场景验证的是**已有 `.mph` 多物理场模型**通过 `validate → set_parameters → run → evaluate → export` 的通用自动化链路。

### 前置条件
- 用户提供合法建立且非预览版的 `.mph` 模型，且本机许可包含该模型所需模块（如 Plasma Module、CFD Module、Heat Transfer Module、Structural Mechanics Module 等）。

### 复现步骤

```text
1. comsol_validate_model(modelPath="<path-to-multiphysics.mph>", openCheck=true)
   → 核对 modelOpen.model.physics[]、multiphysics[]、studies[]、parameters
2. comsol_set_parameters(modelPath="<...>", params={"<param>":"<value>"})
   → 核对 verification[].ok 全部为 true，原模型未被修改
3. comsol_run_model(modelPath="<modified.mph>", study="<studyTag>", solve=true, wait=true, timeoutSec=1800)
   → 核对 executionEvidence.solveCompleted=true 且 outputSizeBytes > 0
4. comsol_evaluate_results(...)
   → 分别对每个物理场的关键变量（如温度 T、流速 spf.U、电子密度 ne、位移 solid.disp）评估最大值/平均值/积分或点/线插值，核对 COMSOL 返回的 unit
5. comsol_export_results(...)
   → 导出对应场量 PNG、截线 CSV 与积分 CSV；若瞬态研究含多个时间步，核对多解行（solution_index）是否完整输出
```

### 验收标准与记录项
- 记录模型所属 COMSOL 模块、研究类型（稳态/频域/瞬态）、物理场标签与耦合节点、DOFs、求解时间、关键物理量与单位。
- 如本机缺少某模块许可，应明确记录 `LICENSE_ERROR` 与日志证据，不尝试绕过许可。

---

## 5. 场景 D：其他 COMSOL 版本兼容性测试（6.0 / 6.1 / 6.3 / 6.4+）

### 前置条件
- 安装有目标版本 COMSOL Multiphysics 且具备合法许可。

### 复现命令（PowerShell）

```powershell
cd path\to\comsol-agent

# 指向目标版本安装目录（例如 COMSOL 6.1 或 6.3）
$env:COMSOL_HOME = 'C:\Program Files\COMSOL\COMSOL63\Multiphysics'

# 1. 离线布局与兼容分级测试
node --test test/unit.test.mjs test/compatibility.test.mjs

# 2. 环境检测与版本兼容报告（检查 compatibility.status 与 javac 自动编译）
node examples/run_demo.mjs --env-only

# 3. 核心真实集成测试
$env:COMSOL_AGENT_INTEGRATION = '1'
node --test test/integration.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION

# 4. 3D、批处理、扫描与多物理场扩展集成测试
$env:COMSOL_AGENT_INTEGRATION_EXTENDED = '1'
node --test --test-concurrency=1 test/integration.extended.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION_EXTENDED
```

### 版本差异重点核查清单
- `comsolbatch -version` 输出格式是否仍匹配 `/COMSOL Multiphysics\s+([\d.]+)/i`。
- `java/<arch>/jre/bin/javac` 或 `jdk/bin/javac` 与 `plugins/com.comsol.api_*.jar` 是否能正常编译 `java/ComsolBridge.java`（查看 `<workspace>/.driver/compile.log`）。
- COMSOL API 属性名是否发生变动（重点关注：`Port` 的 `PortType`/`PortModeType`/`PortModeNumber`/`PortExcitation`、`Frequency` 的 `plist`、`IntSurface` 的 `intvolume`、`Image` 的 `pngfilename`/`title2d`/`title3d`、`m.multiphysics()`）。
- 打开 6.2 保存的 `examples/coaxial_conical_gap_demo.mph` 时，注意低版本（6.0/6.1）通常**无法向下兼容打开** 6.2 `.mph`（属 COMSOL 官方格式限制，应在报告中如实记录，测试时改用 `comsol_create_model` 新建模型）。

---

## 6. 场景 E：Linux (`glnxa64`) 与 macOS (`macarm64`/`maci64`) 跨平台验证

### 前置条件
- Linux x64 或 macOS 主机，安装合法 COMSOL 及 Node.js >= 18。

### 复现命令（bash / zsh）

```bash
cd /path/to/comsol-agent

# 显式指定 COMSOL 安装目录（示例）
export COMSOL_HOME="/usr/local/comsol62/multiphysics"   # Linux
# export COMSOL_HOME="/Applications/COMSOL62/Multiphysics" # macOS

# 1. 离线单测 + 兼容单测
node --test test/unit.test.mjs test/compatibility.test.mjs

# 2. 环境与路径布局检查（确认 archDir、classpathSep=":" 与 java/javac 路径）
node examples/run_demo.mjs --env-only

# 3. 核心集成测试与扩展集成测试
COMSOL_AGENT_INTEGRATION=1 node --test test/integration.test.mjs
COMSOL_AGENT_INTEGRATION_EXTENDED=1 node --test --test-concurrency=1 test/integration.extended.test.mjs
```

### 跨平台重点风险核查
1. **无头 Linux PNG 导出**：无 X11 / OpenGL 环境的服务器执行 `exportImage` 可能因图形上下文缺失而失败；需记录是否需要 `xvfb-run` 或 COMSOL 软件渲染配置。
2. **进程树终止**：验证 `lib/process.js` 的 `SIGTERM` → `SIGKILL` 在取消与超时场景下是否完整回收 COMSOL JVM 子进程（无僵尸/残留许可占用）。
3. **动态库路径**：核对 `-Djava.library.path=<home>/lib/<arch>` 在目标平台上是否需要额外的 `LD_LIBRARY_PATH`（Linux）或 `DYLD_LIBRARY_PATH`（macOS）。

---

## 7. 结果记录规范

每次按本计划补测后，请在 [TEST_REPORT.md](../TEST_REPORT.md) 顶部新增独立日期小节，并必须包含：
1. 实测日期、OS/架构、CPU/总内存/可用内存、Node 版本、COMSOL 精确版本号；
2. 实际执行的命令与退出码；
3. 网格单元数、DOFs、求解时间、关键物理量数值及输出文件大小；
4. 明确标注哪些项目通过、哪些因许可/资源限制跳过或失败，严禁把历史数据或离线模拟结果写成新环境实测通过。
