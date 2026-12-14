# Browser Pilot（浏览器扩展 + 本地 MCP Server）

让本地 AI 助手（Antigravity、`dsh`、Cursor、Claude Code 等）直接接管你正在使用的 Edge / Chrome 浏览器，提供平滑虚拟鼠标、点击波纹、专属标签组与省 Token 无障碍快照。

## 2 步极速上手（约 2 分钟）

1. **安装依赖并一键配置 MCP + Skill**：
   ```bash
   npm install
   npm run setup
   ```
   脚本会自动使用本机 `node` 路径生成独立随机 Token 并配对 `extension/config.local.json`，安装 `skills/browser-copilot/`，并自动写入已检测到的客户端（Antigravity、`dsh`、Cursor、Claude Code）。完成后重启一次 AI 客户端。
2. **浏览器加载扩展**（仅首次需要）：
   - 打开 `edge://extensions/` -> 开启右上角/左侧「**开发人员模式**」-> 点击「**加载解压缩的扩展**」-> 选择本仓库下的 `extension/` 文件夹。
   - 看到扩展图标变为蓝色指针带绿点（已连接待命）即可直接使用。

后续拉取新版本升级：
```bash
git pull && npm run update
```
遇到连接问题一键自检：
```bash
npm run doctor
```

---

## 拿来即用的 3 个测试指令

1. **新开网页搜索**：`用 browser-copilot 打开 MDN 中文站，搜索 MutationObserver 并总结首段说明`
2. **后台表格筛选**：`用 browser-copilot 打开目标系统列表页，按时间范围筛选并导出前 5 条结果`
3. **指定已有标签页**：`用 browser-copilot 列出我当前打开的标签页，切换到 Teambition 那一页读取我的待办任务`

---

## 新手必看 Q&A

- **为什么页面顶部会出现「“Browser Pilot”已开始调试此浏览器」横幅？**
  这是 Edge / Chrome 在扩展通过 `chrome.debugger` 自动操作网页时的正常安全提示；任务结束释放控制后横幅会自动消失，无需点击「取消」（点取消会中断当前 AI 操作）。
- **AI 新开的标签页去哪了？会影响我自己的标签页吗？**
  AI 新建的标签页会自动归入窗口底部青色的 **`Pilot`** 专属分组，不会动你原本的标签页；只有当你明确要求操作某个已打开的标签页时，AI 才会临时接管该标签且不改变它原有的分组。
- **其他支持 stdio 的 MCP 客户端如何手动配置？**
  ```json
  {
    "browser-copilot": {
      "command": "node",
      "args": ["/path/to/browser-copilot-mcp/server/mcp-server.mjs"],
      "env": { "BROWSER_COPILOT_PORT": "19222" }
    }
  }
  ```
  （不需要手动填 `BROWSER_COPILOT_TOKEN`，服务端会自动读取本机 `.copilot-token`。）

---

## 功能特性

- **免手动选标签页**：`browser_list_tabs` 列出所有打开的标签页，`browser_open_tab` 新开页自动归入青色 `Pilot` 组，`browser_select_tab` 接管已有标签但不改动其原分组。
- **页面内可视化交互层（`pointer-events: none`）**：平滑贝塞尔/轻跃虚拟鼠标、点击波纹、输入框/元素高亮、右下角轻量状态条（`Browser Pilot 正在操作…`）以及有真实图标站点上的标签页操控角标。
- **高效省 Token 快照**：`browser_snapshot` 输出带 `@e1`/`@e2` 编号的精简无障碍树，支持关键词 `filter` 与增量 `diff` 模式。
- **多客户端进程内 Hub 与并发隔离**：`BridgeClient` 在 `127.0.0.1:19222` 进程内托管 `BridgeHub`（多客户端共享连接），通过独立 `clientId` 与标签互斥租约锁保证 Antigravity 与 `dsh` 同时操作不同网页互不干扰。

## MCP Tools (16)

- `browser_list_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_release`
- `browser_snapshot`, `browser_batch`
- `browser_click`, `browser_hover`, `browser_fill`, `browser_type`, `browser_press_key`
- `browser_scroll`, `browser_wait`, `browser_screenshot`, `browser_eval`

## Tests

```bash
npm test
npm run test:live
npm run doctor
```
