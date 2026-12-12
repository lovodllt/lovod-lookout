import type { Delegation, Snapshot, Step, Task, TaskStatus, Timeline, Tool, ToolId } from "./types";

// 演示数据：仅 URL 带 ?demo 时使用。严格遵循接口约定。
const T0 = Date.now();
const ago = (s: number) => T0 - s * 1000;

const emptyStats = { commands: 0, commandsFailed: 0, filesChanged: 0, toolCalls: 0, subagents: 0, searches: 0 };

const tasks: Task[] = [
  {
    id: "claude:demo-approve",
    tool: "claude", surface: "CLI", title: "迁移训练配置到 Hydra", project: "perception-demo",
    cwd: "~/projects/perception-demo", status: "needs-you", statusSince: ago(95),
    waiting: { reason: "permission", text: "rm -rf outputs/legacy_configs && git mv configs/train.yaml conf/train.yaml" },
    headline: "等你批准：删除旧配置目录并移动 train.yaml", headlineSource: "rules",
    stage: { task: "迁移训练配置", progress: "Hydra 目录已建好。正在等待批准移动 train.yaml。", at: ago(95), source: "rules" },
    goal: "把 configs/ 下的训练参数迁移到 Hydra 结构，保留旧参数默认值，跑一遍 smoke test 确认能启动。",
    plan: [
      { text: "盘点 configs/ 下所有 yaml", status: "done" },
      { text: "建立 conf/ Hydra 目录结构", status: "done" },
      { text: "迁移并删除旧配置", status: "active" },
      { text: "跑 smoke test", status: "pending" },
    ],
    lastMessage: { text: "conf/ 已经建好，模型、数据、优化器三组拆分完毕。接下来要删除 outputs/legacy_configs 并移动 train.yaml，需要你确认。", at: ago(96) },
    turn: { startedAt: ago(612), index: 3 },
    stats: { commands: 14, commandsFailed: 1, filesChanged: 9, toolCalls: 22, subagents: 0, searches: 0 },
    files: [
      { path: "conf/config.yaml", op: "add" }, { path: "conf/model/pointnet.yaml", op: "add" },
      { path: "conf/data/rgbd.yaml", op: "add" }, { path: "conf/optim/adamw.yaml", op: "add" },
      { path: "train.py", op: "modify" }, { path: "configs/train_old.yaml", op: "delete" },
    ],
    tokens: { input: 182300, output: 9100, contextPct: 41 },
    depth: "full", updatedAt: ago(95),
    approval: {
      id: "claude:demo-approve:perm-3", kind: "command", summary: "删除旧配置目录并移动 train.yaml",
      command: "rm -rf outputs/legacy_configs && git mv configs/train.yaml conf/train.yaml",
      cwd: "~/projects/perception-demo", risk: "high", requestedAt: ago(95), canDecide: true,
    },
  },
  {
    id: "codex:demo-align",
    tool: "codex", surface: "桌面端", title: "修复深度数据对齐", project: "rgbd-pipeline",
    cwd: "~/projects/rgbd-pipeline", status: "working", statusSince: ago(420),
    headline: "正在跑测试：pytest tests/test_align.py -k extrinsic", headlineSource: "rules",
    stage: { task: "验证外参修复的回归结果", progress: "正在跑 extrinsic 对齐用例。复现和坐标变换修复已完成。", at: ago(38), source: "rules" },
    goal: "深度图和彩色图对不齐，边缘偏移大概 6 个像素。查一下外参变换，修好后回归测试。",
    plan: [
      { text: "复现偏移并定位到变换代码", status: "done" },
      { text: "修正外参矩阵的转置", status: "done" },
      { text: "回归测试", status: "active" },
      { text: "写修复说明", status: "pending" },
    ],
    current: {
      id: "s-run", kind: "command", title: "跑测试 pytest tests/test_align.py -k extrinsic",
      state: "running", at: ago(38), command: "pytest tests/test_align.py -k extrinsic -q", cwd: "~/projects/rgbd-pipeline",
    },
    lastMessage: { text: "找到原因：extrinsic 读进来是列主序，乘之前没有转置。已改 align.py 第 88 行，现在跑回归。", at: ago(52) },
    turn: { startedAt: ago(420), index: 5 },
    stats: { commands: 23, commandsFailed: 2, filesChanged: 2, toolCalls: 31, subagents: 1, searches: 0 },
    files: [{ path: "src/rgbd/align.py", op: "modify" }, { path: "tests/test_align.py", op: "modify" }],
    tokens: { input: 1204000, output: 22800, contextPct: 63 },
    depth: "full", updatedAt: ago(4),
  },
  {
    id: "gemini:demo-survey",
    tool: "gemini", surface: "Antigravity 桌面端", title: "调研多 Agent 看板开源项目", project: "agent-board-research",
    cwd: "~/projects/agent-board-research", status: "working", statusSince: ago(200),
    headline: "第 2/3 步 · 对比 Agent Lookout 与 AgentMonitor 的采集方式", headlineSource: "llm",
    stage: { task: "对比开源看板的采集方式", progress: "第 2/3 步。正在核对 AgentMonitor 的外部会话发现。", at: ago(6), source: "llm" },
    goal: "找 GitHub 上能读取本机正在运行的 AI 任务的项目，对比优缺点。",
    plan: [
      { text: "检索候选项目", status: "done" },
      { text: "对比采集方式与覆盖的工具", status: "active" },
      { text: "给出推荐", status: "pending" },
    ],
    current: { id: "g-s", kind: "search", title: "检索：\"agentmonitor codex external session discovery\"", state: "running", at: ago(6) },
    turn: { startedAt: ago(200) },
    stats: { commands: 3, commandsFailed: 0, filesChanged: 0, toolCalls: 12, subagents: 0, searches: 7 },
    depth: "full", updatedAt: ago(6),
  },
  {
    id: "codex:demo-fail",
    tool: "codex", surface: "CLI", title: "打包视觉工具发布版", project: "vision-demo",
    cwd: "~/vision-demo", status: "failed", statusSince: ago(1300),
    headline: "失败：cmake 找不到 OpenCV 4.8（退出码 1）", headlineSource: "rules",
    goal: "用 release 配置编译并打包成 deb。",
    lastMessage: { text: "CMake 配置阶段失败：找不到 OpenCVConfig.cmake。需要设置 OpenCV_DIR 或安装 libopencv-dev。", at: ago(1300) },
    turn: { startedAt: ago(1500), endedAt: ago(1300) },
    stats: { commands: 6, commandsFailed: 2, filesChanged: 0, toolCalls: 6, subagents: 0, searches: 0 },
    depth: "full", updatedAt: ago(1300),
  },
  {
    id: "codex:demo-idle",
    tool: "codex", surface: "编辑器", title: "给 labelme 导出脚本加批量模式", project: "annotation-demo",
    cwd: "~/projects/annotation-demo", status: "idle", statusSince: ago(3000), statusBasis: "会话锁仍在，当前没有运行中的回合。",
    headline: "已完成：批量导出支持 --glob，并补了 4 个测试", headlineSource: "rules",
    lastMessage: { text: "批量导出支持 --glob，并补了 4 个测试。全部通过。", at: ago(3000) },
    turn: { startedAt: ago(3600), endedAt: ago(3000) },
    stats: { commands: 11, commandsFailed: 0, filesChanged: 3, toolCalls: 15, subagents: 0, searches: 0 },
    files: [{ path: "export.py", op: "modify" }, { path: "tests/test_export.py", op: "add" }, { path: "README.md", op: "modify" }],
    depth: "full", updatedAt: ago(3000),
  },
  {
    id: "codex:demo-stale-idle",
    tool: "codex", surface: "CLI", title: "过期空闲会话验证样例", status: "idle",
    statusSince: ago(21600), updatedAt: ago(2), headline: "本轮已完成", headlineSource: "rules",
    stats: emptyStats, depth: "session-only",
  },
  {
    id: "dsh:demo-q",
    tool: "dsh", surface: "桌面端", title: "整理传感器标定流程文档", project: "sensor-calibration",
    status: "needs-you", statusSince: ago(400),
    waiting: { reason: "question", text: "标定板是 9×6 还是 11×8 的棋盘格？" },
    headline: "等你回答：标定板是 9×6 还是 11×8 棋盘格", headlineSource: "rules",
    stage: { task: "确认标定板规格", progress: "等待确认棋盘格尺寸，随后补齐标定步骤。", at: ago(400), source: "rules" },
    stats: { ...emptyStats, toolCalls: 4 },
    depth: "partial", updatedAt: ago(400),
  },
  {
    id: "gemini:demo-closed",
    tool: "gemini", surface: "Gemini CLI", title: "解释 ROS2 launch 文件", project: "Dworld",
    status: "finished", statusSince: ago(86400),
    headline: "已关闭（该工具暂无执行细节）", headlineSource: "rules",
    stats: emptyStats, depth: "session-only", updatedAt: ago(86400),
  },
];

function countBy(tool: ToolId): Record<TaskStatus, number> {
  const c: Record<TaskStatus, number> = { working: 0, "needs-you": 0, idle: 0, finished: 0, failed: 0, unknown: 0 };
  for (const t of tasks) if (t.tool === tool) c[t.status]++;
  return c;
}

const tools: Tool[] = [
  { id: "codex", name: "GPT", surfaces: ["桌面端", "CLI", "编辑器"], counts: countBy("codex") },
  { id: "claude", name: "Claude", surfaces: ["CLI"], counts: countBy("claude") },
  { id: "gemini", name: "Gemini", surfaces: ["Antigravity 桌面端", "Gemini CLI"], counts: countBy("gemini") },
  { id: "dsh", name: "DSH", surfaces: ["桌面端"], counts: countBy("dsh") },
];

export function demoSnapshot(): Snapshot {
  return {
    generatedAt: Date.now(), summarizer: { mode: "rules" }, tools,
    devices: [
      { id: "linux", name: "Linux 工作站", local: true, online: true, lastSeen: Date.now() },
      { id: "win", name: "Windows 笔记本", local: false, online: true, lastSeen: Date.now() - 2000 },
    ],
    tasks: tasks.map(task => {
      const local = task.tool === "codex" || task.tool === "claude";
      return { ...task, deviceId: local ? "linux" : "win", deviceName: local ? "Linux 工作站" : "Windows 笔记本",
        deviceOnline: true, turnOutcome: task.id === "codex:demo-idle" ? "done" : task.turnOutcome,
        project: task.id === "dsh:demo-q" ? "rgbd-pipeline" : task.project };
    }),
    quotas: {
      codex: { weekly: { remainingPct: 64 }, fiveHour: { remainingPct: 38 }, updatedAt: Date.now() },
      claude: { weekly: { remainingPct: 81 }, fiveHour: { remainingPct: 92 }, updatedAt: Date.now() },
    },
  };
}

export function demoDelegations(): Delegation[] {
  return [
    {
      id: "demo-del-1", title: "为外参修复补充回归用例", local: true, revision: 1,
      instruction: "在 tests/test_align.py 中补充列主序/行主序两种外参输入的用例，确保边缘偏移 < 1px。",
      acceptanceCriteria: "新增用例全部通过；不修改 align.py 以外的生产代码。",
      fromTaskId: "win|gemini:demo-survey", fromTool: "gemini", fromTitle: "调研多 Agent 看板开源项目",
      toTaskId: "linux|codex:demo-align", toTool: "codex", toTitle: "修复深度数据对齐",
      status: "working", createdAt: ago(900), updatedAt: ago(420),
      events: [{ at: ago(900), status: "pending", by: "user" }, { at: ago(860), status: "accepted", by: "agent" }, { at: ago(420), status: "working", by: "system" }],
    },
    {
      id: "demo-del-2", title: "给 labelme 导出脚本写使用文档", local: true, revision: 1,
      instruction: "根据 export.py 的新参数 --glob，在 README 里补一节批量导出说明，附两个示例。",
      acceptanceCriteria: "README 有独立小节；示例可直接复制运行。",
      toTaskId: "linux|codex:demo-idle", toTool: "codex", toTitle: "给 labelme 导出脚本加批量模式",
      status: "delivered", createdAt: ago(5400), updatedAt: ago(3000), deliveredAt: ago(3000),
      deliverable: "README 新增「批量导出」小节，包含 --glob 与 --out-dir 两个示例；同时补了 4 个测试，全部通过。",
      events: [{ at: ago(5400), status: "pending", by: "user" }, { at: ago(3600), status: "working", by: "system" }, { at: ago(3000), status: "delivered", by: "system" }],
    },
    {
      id: "demo-del-3", title: "确认 OpenCV 4.8 的安装路径", local: true,
      instruction: "查一下本机 OpenCV 4.8 的 cmake 配置位置，给出 OpenCV_DIR。",
      fromTaskId: "linux|codex:demo-fail", fromTool: "codex", fromTitle: "打包视觉工具发布版",
      toTool: "claude", toTaskId: "linux|claude:demo-approve", revision: 1, status: "verified", createdAt: ago(7200), updatedAt: ago(6000),
      deliverable: "OpenCV_DIR=/usr/lib/x86_64-linux-gnu/cmake/opencv4", reviewNote: "路径正确。",
      events: [{ at: ago(7200), status: "pending", by: "user" }, { at: ago(6400), status: "delivered", by: "agent" }, { at: ago(6000), status: "verified", by: "user" }],
    },
  ];
}

const alignSteps: Step[] = [
  { id: "a14", kind: "command", title: "跑测试 pytest tests/test_align.py -k extrinsic", state: "running", at: ago(38), command: "pytest tests/test_align.py -k extrinsic -q", cwd: "~/projects/rgbd-pipeline", turnId: "t5" },
  { id: "a13", kind: "message", title: "说明修复原因", state: "done", at: ago(52), text: "找到原因：extrinsic 读进来是列主序，乘之前没有转置。已改 align.py 第 88 行，现在跑回归。", turnId: "t5" },
  { id: "a12", kind: "edit", title: "修改 align.py", detail: "+3 −1", state: "done", at: ago(70), durationMs: 120, paths: ["src/rgbd/align.py"], diff: { added: 3, removed: 1 }, turnId: "t5" },
  { id: "a11", kind: "wait", title: "等待后台命令", detail: "共 1分12秒", state: "done", at: ago(150), count: 6, durationMs: 72000, turnId: "t5" },
  { id: "a10", kind: "command", title: "运行复现脚本 scripts/repro_offset.py", detail: "退出码 0 · 平均偏移 6.2px", state: "done", at: ago(170), durationMs: 18400, exitCode: 0, command: "python scripts/repro_offset.py --frames 30", cwd: "~/projects/rgbd-pipeline", output: "frame 28: offset=(6.1, 0.4)\nframe 29: offset=(6.3, 0.2)\nmean offset: 6.2 px\nmax  offset: 7.0 px", turnId: "t5" },
  { id: "a9", kind: "agent", title: "启动子 Agent：核对相机内参文件格式", detail: "已返回 · 确认是列主序", state: "done", at: ago(230), durationMs: 41000, turnId: "t5" },
  { id: "a8", kind: "read", title: "查看 src/rgbd/align.py", detail: "第 60–120 行", state: "done", at: ago(250), durationMs: 30, paths: ["src/rgbd/align.py"], turnId: "t5" },
  { id: "a7", kind: "command", title: "搜索代码 \"extrinsic\"", detail: "命中 14 处 · 5 个文件", state: "done", at: ago(262), durationMs: 210, exitCode: 0, command: "rg -n \"extrinsic\" src tests", output: "src/rgbd/align.py:88:    pts = extrinsic @ pts\nsrc/rgbd/calib.py:41:def load_extrinsic(path):\n…", turnId: "t5" },
  { id: "a7c", kind: "read", title: "读取标定文件", detail: "退出码 0 · 0 毫秒", state: "done", at: ago(270), durationMs: 0, paths: ["calib/cam0.yaml"], turnId: "t5" },
  { id: "a7b", kind: "read", title: "读取标定文件", detail: "退出码 0 · 0 毫秒", state: "done", at: ago(272), durationMs: 0, paths: ["calib/cam1.yaml"], turnId: "t5" },
  { id: "a7a", kind: "read", title: "读取标定文件", detail: "退出码 0 · 0 毫秒", state: "done", at: ago(275), durationMs: 0, paths: ["calib/depth.yaml"], turnId: "t5" },
  { id: "a6", kind: "command", title: "跑测试 pytest tests/test_align.py", detail: "退出码 1 · 2 个测试失败", state: "failed", at: ago(320), durationMs: 9100, exitCode: 1, command: "pytest tests/test_align.py -q", output: "FAILED tests/test_align.py::test_edge_offset - AssertionError: 6.21 > 1.0\nFAILED tests/test_align.py::test_roundtrip - AssertionError\n2 failed, 7 passed in 8.93s", turnId: "t5" },
  { id: "a5", kind: "plan", title: "更新计划 · 4 步", state: "done", at: ago(380), text: "1. 复现偏移并定位到变换代码\n2. 修正外参矩阵\n3. 回归测试\n4. 写修复说明", turnId: "t5" },
  { id: "a4", kind: "user", title: "你的请求", state: "done", at: ago(420), text: "深度图和彩色图对不齐，边缘偏移大概 6 个像素。查一下外参变换，修好后回归测试。", turnId: "t5" },
  { id: "a3", kind: "turn", title: "第 5 轮开始", state: "done", at: ago(421), turnId: "t5" },
  { id: "a2", kind: "turn", title: "第 4 轮结束", detail: "用时 3分20秒", state: "done", at: ago(2000), turnId: "t4" },
  { id: "a1", kind: "message", title: "AI 回复", state: "done", at: ago(2001), text: "已经把采集脚本的帧率改成 30fps，并验证了时间戳同步。", turnId: "t4" },
];

export function demoTimeline(id: string): Timeline {
  if (id === "codex:demo-align") return { id, steps: alignSteps, truncated: false };
  const t = tasks.find((x) => x.id === id);
  const steps: Step[] = [];
  if (t?.waiting) steps.push({ id: id + "-w", kind: "approval", title: t.waiting.reason === "permission" ? "等待批准" : "等待回答", detail: t.waiting.text, state: "pending", at: t.statusSince ?? T0 });
  if (t?.waiting?.reason === "question" && t.waiting.text && !t.lastMessage) {
    steps.push({ id: id + "-question", kind: "message", title: "AI 提问", text: t.waiting.text, state: "done", at: t.statusSince ?? T0 });
  }
  if (t?.current) steps.push(t.current);
  if (t?.lastMessage) steps.push({ id: id + "-m", kind: "message", title: "AI 回复", state: "done", at: t.lastMessage.at, text: t.lastMessage.text });
  if (t?.goal) steps.push({ id: id + "-u", kind: "user", title: "你的请求", state: "done", at: t.turn?.startedAt ?? T0, text: t.goal });
  return { id, steps, truncated: false };
}
