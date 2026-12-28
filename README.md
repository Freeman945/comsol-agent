# comsol-agent

[English](README.en.md) | 简体中文

COMSOL Multiphysics 自动化插件，运行在 DeepSeek Harness 的主机进程中。通过 COMSOL 官方 Java API 完成模型校验、参数修改、求解、参数扫描、结果导出和日志诊断。

详细中文指南见 [使用手册](docs/使用手册.md)，英文参考见 [USER_GUIDE.en.md](docs/USER_GUIDE.en.md)，历史与最新实测记录见 [TEST_REPORT.md](TEST_REPORT.md)，大网格/长扫描/跨版本/跨平台补测方案见 [可复现测试计划](docs/TEST_PLAN.md)。

## 状态

实测基线环境：Windows 10.0.26300 x64（15.78 GB 内存，测试时可用约 3.4–4.1 GB），COMSOL Multiphysics `6.2.0.290`（COMSOL 自带 Java 11），Node.js `>= 18`（本次实测 `v24.16.0`，零外部 npm 运行依赖）。已完成并实测通过：

- 环境检测、版本兼容性评估与真实许可检出
- 2D 轴对称同轴圆锥模型建模、网格和频域求解
- 3D 矩形波导开槽模型（实测 `hauto=5/4/3`，79k–273k DOFs）、TE10 双端口 S11/S21、槽口场评估与 3D PNG 导出
- 3D 稳态焦耳热多物理场已有模型工作流（`ec` + `ht` + `emh1` 校验、改参、求解、双场评估与导出）
- S11、场量积分、最大值/平均值、2D/3D 点/截线插值与均匀度评估
- 参数修改（含 `allowNewParams=true`）、`comsolbatch` 批处理引擎、2×2 参数扫描与增量续跑、汇总 CSV
- CSV（S 参数、表格、点/线、含单位列的积分）与 2D/3D PNG 导出
- 异步任务队列、取消、超时和日志诊断

### 实测记录（区分本次与历史）

| 测试项 | 批次 | 结果 | 说明 |
|---|---|---|---|
| 单元测试 + 离线兼容测试（`node --test test/unit.test.mjs test/compatibility.test.mjs`） | **本次实测（2026-12-28）** | **23/23 通过**（18 单元 + 5 兼容，约 2.1 s） | 不需要 COMSOL 许可；兼容单测仅验证离线目录布局与版本分级逻辑，不代表其他 COMSOL 版本/系统已实测 |
| 核心真实 COMSOL 集成测试（`test/integration.test.mjs`） | **本次实测（2026-12-28）** | **1/1 通过**（约 444 s） | 自动探测 COMSOL 6.2.0.290；涵盖深度许可探针、示例模型校验、2D 同轴建模求解、点/线/体积分与均匀度、`allowNewParams`、全类型导出、扫描续跑及异步取消 |
| 扩展真实 COMSOL 集成测试（`test/integration.extended.test.mjs`） | **本次实测（2026-12-28）** | **5/5 通过**（约 531 s）+ `hauto=3` 探测通过（75 s） | 覆盖 3D 开槽 `hauto=5/4/3`（79k/140k/273k DOFs）与 3D PNG、`comsolbatch`、2×2 增量续跑与真实超时、3D 焦耳热多物理场已有模型流程 |
| 独立示例脚本（`node examples/run_demo.mjs`） | **本次实测（2026-12-28）** | **通过**（约 125 s） | 只读使用 `examples/coaxial_conical_gap_demo.mph` 完成环境检测、校验、评估与 CSV 导出 |
| 13 步全链路自测 / 3D 开槽 5 算例 / 失败路径专项 | 历史记录（2026-10-19） | 13/13 通过等 | 见 [TEST_REPORT.md](TEST_REPORT.md) 与 [test-logs/](test-logs/)，本次未重复全量重跑 |

> 未覆盖项（50 万–500 万+ DOFs 大网格、20–100+ 组长扫描、Plasma/CFD/瞬态多物理场、COMSOL 6.0/6.1/6.3/6.4+ 及 Linux/macOS 真实运行）及对应复现步骤见 [docs/TEST_PLAN.md](docs/TEST_PLAN.md)。

示例模型 `examples/coaxial_conical_gap_demo.mph` 的 S11 为 `-0.002612 + 0.253224j`，即 `0.2532`、`-11.93 dB`。这只是一个空气填充理想几何的数值结果，不代表结构已经优化。

## 工作方式

```
DeepSeek Harness
  └─ comsol-agent（Host 插件，Node.js）
       ├─ 工具与参数校验
       ├─ 任务队列、超时、取消、日志
       └─ java.exe → ComsolBridge.java → COMSOL Java API
```

插件不启动服务，也不监听端口。每次求解是一个独立的 COMSOL JVM 进程，默认串行执行，避免占用多个许可席位。COMSOL 安装目录自带的 `java.exe`、`javac.exe` 和 `plugins\*` 就够用，不需要额外 JDK。

工作区默认在 `%USERPROFILE%\comsol-agent-workspace`：

```
comsol-agent-workspace/
  jobs/       任务记录、日志、结果
  models/     新建模型
  runs/       运行输出、参数修改输出
  sweeps/     扫描结果
  exports/    CSV、PNG
  .driver/    Java 桥接编译产物
```

## 环境要求与版本兼容性

| 组件 | 要求 / 状态 | 说明 |
|---|---|---|
| Node.js | `>= 18.0.0`（本次在 `v24.16.0` 验证） | 纯 ESM，零外部 npm 运行依赖 |
| 操作系统 | Windows 10/11 x64（已实测） | Linux（`glnxa64`）与 macOS（`macarm64`/`maci64`）具备路径布局解析代码，但尚未在对应系统实测 |
| COMSOL Multiphysics | `6.2`（已实测 `6.2.0.290`） | `6.0`/`6.1`/`6.3`+ 在环境检测中标记为 `compatible-unverified`；`< 6.0` 标记为 `unsupported-or-legacy` |
| Java / API | COMSOL 自带 `java`、`javac` 与 `plugins\com.comsol.api_*.jar` | 如 `jre\bin\javac` 缺失，会按序回退检查 `jdk\bin\javac` 与 `JAVA_HOME` |
| 许可 | 合法可用的本地或浮动 COMSOL 许可 | 插件不修改、不绕过许可；`comsol_check_environment(deep=true)` 通过真实创建极小模型验证检出 |

MATLAB 和 LiveLink 只做安装文件存在性检测，不验证许可，也不调用接口。

## 安装

插件目录放在本机任意位置，然后通过 Harness 的插件管理器安装：

```text
plugin_manager(
  action="install_bundle",
  target="D:\\path\\to\\comsol-agent"
)
```

成功时返回 `application: "applied"`，工具列表里会出现 11 个 `comsol_*` 工具。

修改 JS 代码后，关闭再启用插件即可重新加载：

```text
plugin_manager(action="set_plugin", target="include:comsol-agent", enabled=false)
plugin_manager(action="set_plugin", target="include:comsol-agent", enabled=true)
```

只改 `java/ComsolBridge.java` 时不用重载插件，下次调用会根据源文件时间戳重新编译。

## 配置

配置写在 bundle 行的 `config` 中，全部可选。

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

| 字段 | 默认值 | 说明 |
|---|---|---|
| `workspaceRoot` | `%USERPROFILE%\comsol-agent-workspace`（或 `COMSOL_AGENT_WORKSPACE`） | 输出根目录 |
| `comsolHome` | 自动探测 | 指向 `...\Multiphysics`（传入上层 `COMSOL62` 也会自动补全） |
| `allowedRoots` | `[workspaceRoot]` | 允许写出的额外目录 |
| `maxConcurrentJobs` | `1` | 同时运行的 COMSOL 进程数（正整数；建议保持 `1` 避免占用多席位） |
| `maxSweepCombinations` | `12` | 未确认时允许的最大扫描组数 |
| `defaultTimeoutSec` | `600` | 默认超时（秒，最小 `10`） |
| `sweepTimeoutSec` | `900` | 参数扫描默认单组超时参考值（秒，最小 `10`） |
| `killGraceMs` | `5000` | 取消/超时后等待进程树退出的宽限时间（毫秒，最小 `1000`） |
| `javaHeap` | `-Xmx2g` | COMSOL JVM 堆参数，必须满足 `-Xmx<数字><m|g>` 格式 |

COMSOL 安装路径按以下优先级解析：

1. 插件显式配置的 `config.comsolHome`（若路径无效，不会静默回退，而是在 `comsol_check_environment` 中明确告警）；
2. 环境变量：`COMSOL_AGENT_COMSOL_HOME` → `COMSOL_HOME` → `COMSOL_ROOT`；
3. 自动扫描各盘根目录（`C:`–`H:` 及系统盘）与 `Program Files` 下的 `COMSOL*` 目录，并按解析出的 COMSOL 版本号从高到低排序。

候选目录只有同时存在对应平台的 `comsolbatch` 与 `plugins` 目录才会被采用。

## 工具

| 工具 | 用途 |
|---|---|
| `comsol_check_environment` | 检测安装、版本、Java、许可线索、MATLAB/LiveLink |
| `comsol_validate_model` | 文件检查 + COMSOL 实际加载 |
| `comsol_create_model` | 创建 2D 同轴或 3D 矩形波导开槽模型 |
| `comsol_set_parameters` | 改全局参数，保存并回读核对 |
| `comsol_run_model` | 运行已有模型，支持 Java API 和 comsolbatch |
| `comsol_parameter_sweep` | 多参数笛卡尔积扫描，支持取消和续跑 |
| `comsol_get_job_status` | 查询任务状态、进度和日志路径 |
| `comsol_read_log` | 读取日志并分类诊断 |
| `comsol_export_results` | 导出 S 参数、表格、截线、积分和 PNG |
| `comsol_evaluate_results` | 全局量、积分、最大/最小/平均、点/线插值 |
| `comsol_cancel_job` | 取消排队或运行中的任务 |

参数和返回值见 [使用手册第 8 节](docs/使用手册.md) 与英文参考 [USER_GUIDE.en.md](docs/USER_GUIDE.en.md)。

## 快速示例

创建一个同轴馈电圆锥模型并求解：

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

读取 S11：

```text
comsol_evaluate_results(
  modelPath="...conical_demo.mph",
  expressions=["ewfd.S11"],
  kind="global"
)
```

导出 S 参数和场图：

```text
comsol_export_results(
  modelPath="...conical_demo.mph",
  sParameters=true,
  fieldImages=[{"expr":"ewfd.normE","filename":"field.png"}],
  lines=[{"exprs":["ewfd.normE"],"start":[4.5,10],"end":[9,10],"points":40}]
)
```

已有模型的标准顺序是：`validate_model` → 看 `physics/studies/parameters` → `run_model`（如果没有解）→ `evaluate_results` → `export_results`。

## 建模模板

`coaxial_conical_gap` 是一个 2D 轴对称空气域，顶点按逆时针排列（mm）：

```
(r_in, 0) → (r_out, 0) → (r_out, z_feed) → (r_tip_out, z_tip)
         → (r_tip_in, z_tip) → (r_in, z_feed)
```

- 底边是同轴 TEM 端口，`PortName=1`，默认参考阻抗 50 Ω，激励功率 `P_in`
- 顶边是散射边界
- 其余边界默认 PEC
- 材料是空气（`epsr=1, mur=1, sigma=0`）
- 研究类型是频域，`plist=freq`

模板只对空气区域建模，金属壁用 PEC 边界表示，没有实体金属域；不包含等离子体、气体流动和传热。这些限制会在工具返回的 `modelingAssumptions` 里列出。

`rf_coax_air` 是同样的设置，几何换成一段均匀同轴空气段，适合做最小连通性测试。

`rectangular_slot_launcher` 是 3D 冷态电磁模板：WR-340 矩形波导、顶壁纵向开槽、石英窗和外部空气盒。默认波导 200 mm 长，槽 150 × 12 mm，槽中心距宽壁中线 20 mm，石英窗 4 mm 厚、`epsr=3.8`。两端是矩形 TE10 端口，外部空气盒用散射边界近似开放半空间；槽下可加金属脊 `ridge_h` 来压缩高度、增强电场。

主要参数：`a`、`b`、`L`、`slot_l`、`slot_w`、`slot_offset`、`t_m`、`t_q`、`quartz_w`、`quartz_l`、`quartz_er`、`outer_h`、`outer_x`、`margin`、`ridge_h`、`ridge_w`、`ridge_l`。槽必须偏离宽壁中心线，居中纵槽与 TE10 表面电流耦合很弱；这一点在冷态仿真里会直接表现为 S21 接近 0 dB、槽口场很弱。

一条 150 mm 线状等离子体源的设计推导、首轮冷态结果和下一轮改法见 [宽幅微波等离子体源设计](docs/宽幅微波等离子体源设计.md)。

## 结果与单位

- 模板几何长度单位是 mm。
- `S11` 返回实部和虚部，`|S11| = hypot(real, imag)`，`dB = 20 log10(|S11|)`。
- 2D 轴对称的体积分使用 `IntSurface + intvolume=on`，单位可能是 `V*m^2`，不是 `V`。
- 边界面分使用 `IntLine + intsurface=on`。
- 评估结果的单位以 COMSOL 返回的 `unit` 为准。
- `uniformity=true` 时使用 `U = 1 - (max - min) / (max + min)`，这是显式公式，不是 COMSOL 标准量。

## 文件与许可

所有输出默认限制在工作区内。`set_parameters`、`run_model`、`export_results`、`parameter_sweep` 遇到已存在的目标文件会报 `OUTPUT_EXISTS`，需要显式 `overwrite=true` 才会替换。原始模型不会被覆盖。

外部程序使用参数数组启动，不拼接 shell 字符串；可执行文件限定为 COMSOL 目录下的固定程序；插件不上传模型、数据或日志。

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

## 测试与独立示例

```powershell
cd path\to\comsol-agent

# 单元测试与离线兼容测试，不需要 COMSOL 许可
node --test test/unit.test.mjs test/compatibility.test.mjs

# 独立示例：仅检查环境与版本兼容性（不检出许可）
node examples/run_demo.mjs --env-only

# 独立示例：只读使用 examples/coaxial_conical_gap_demo.mph 做校验、评估与导出
node examples/run_demo.mjs

# 核心真实 COMSOL 集成测试（需要合法 COMSOL 环境与可用许可，自动探测 COMSOL_HOME）
$env:COMSOL_AGENT_INTEGRATION = '1'
node --test test/integration.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION

# 扩展真实 COMSOL 集成测试（3D、较细网格、comsolbatch、2×2 增量续跑、3D 焦耳热多物理场）
$env:COMSOL_AGENT_INTEGRATION_EXTENDED = '1'
node --test --test-concurrency=1 test/integration.extended.test.mjs
Remove-Item Env:COMSOL_AGENT_INTEGRATION_EXTENDED

# 其他专项脚本（均支持 COMSOL_HOME 与 COMSOL_AGENT_TEST_WORKSPACE 环境变量）
node scripts/selftest.mjs
node scripts/test_jobs.mjs
node scripts/test_sweep_log.mjs
```

> 注：如果 Windows PowerShell 启用了脚本执行策略限制 `npm.ps1`，可直接运行上述 `node` 命令或使用 `npm.cmd`。

历史日志位于 `test-logs/`，完整历史记录、本次实测证据与未覆盖项见 [TEST_REPORT.md](TEST_REPORT.md) 和 [docs/TEST_PLAN.md](docs/TEST_PLAN.md)。

## 限制

- 等离子体、气体流动、传热没有实现。缺少气体种类、压力、电子密度、碰撞频率等数据时不会自动生成这类模型。
- `create_model` 目前有两个 2D 轴对称模板和一个 3D 矩形波导开槽模板；任意几何和通用 3D 端口还没有接口。
- 参数扫描采用逐组独立运行，不是 COMSOL 原生 Parametric 研究步。这样做可以保留每组日志、失败隔离和断点续跑，代价是每组都要启动一次 COMSOL。
- S 参数 CSV 目前用 `solution_index` 标识解，多频点研究还没有自动频率列。
- MATLAB/LiveLink 只做了存在性检测，没有验证许可或调用。
- 当前实现针对 COMSOL 6.2 验证；其他版本可能需要调整 API 属性名。
- 本地化标签在不同启动上下文中可能乱码，工具会丢弃损坏标签，以 `tag/type/identifier` 为准。

## 许可证

MIT License，见 [LICENSE](LICENSE)。

COMSOL Multiphysics 是 COMSOL AB 的商标。本项目是第三方插件，与 COMSOL AB 无隶属关系，也未获得其背书。
