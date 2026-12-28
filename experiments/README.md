# 离线机制实验

实现入口：[offline-demo.ts](offline-demo.ts)。用脚本化 `Runner` 驱动生产 `Runtime`、工作区/组织能力、`noop` 快照与 `FileTelemetry`（**不调 LLM，不需要 API Key**）。

```powershell
npm run demo                          # 默认写入 .clawminions/experiments/<timestamp>/
npm run demo -- ./tmp/claw-experiment # 可指定输出目录
```

三个确定性夹具：
- **`single`**：初始成员直写 `result.txt` 并经 `send({ to: "user" })` 交付。
- **`dynamic`**：用 `hire` 招募两个平级成员 `alpha`/`omega` 独立写文件并汇报路径。
- **`recursive`**：给 `gamma` 授予不可转授的 `hire`，由 `gamma` 自行招募 `delta` 并汇总上报。

> [!NOTE]
> `npm run demo` 仅验证运行时调度与转授机制闭环（账本 `usage`/`modelMs` 为 `0` 属正常行为），不代表真实模型任务质量。详细测试清单与验证边界见 [TESTING.md](../docs/reference/TESTING.md)。
